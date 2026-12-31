import { createHash } from 'node:crypto';
import { availableParallelism } from 'node:os';
import { InvalidArgumentError } from 'commander';
import { analyze, applyMutation, findMutations, type Analysis } from '@domaintrail/analysis';
import { targetCapabilityDiagnostics } from '@domaintrail/generation';
import { formatDiagnostic, type SourceFile } from '@domaintrail/kernel';
import { contextNames, generationGateDiagnostics, hasExternalObligations, type Site } from '@domaintrail/modeling';
import { checkRuleContexts, checkTestsTypes, checkTsContexts, type ResolvedConfig } from '../config/config.js';
import type { MutateConfig } from '../config/mutate.js';
import type { CliIO } from './main.js';
import { selectMutationFunctions } from './mutation-selection.js';
import {
    type CliDeps,
    MutationTestError,
    type MutationTestInvocation,
    type MutationTestOptions,
    type MutationTestResult,
    type MutationTests,
} from './ports.js';
import { tsFiles, tsOutputs } from './typescript-output.js';

export function parseMutationTimeout(value: string): number {
    const ms = Number(value) * 1000;
    if (!Number.isFinite(ms) || ms < 1 || ms > 2 ** 31 - 1) {
        throw new InvalidArgumentError('expected seconds between 0.001 and 2147483.647');
    }
    return ms;
}

export function parseMutationJobs(value: string): number {
    const jobs = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(jobs) || jobs < 1) {
        throw new InvalidArgumentError('expected a positive integer');
    }
    return jobs;
}

function modelErrors(analysis: Analysis) {
    return [
        ...analysis.diagnostics.filter(({ file }) => !analysis.stormings.files.includes(file)),
        ...(analysis.sourceModel ? generationGateDiagnostics(analysis.sourceModel) : []),
        ...(analysis.model ? targetCapabilityDiagnostics(analysis.model, 'ts') : []),
    ].filter(({ severity }) => severity === 'error');
}

type Verdict = 'killed' | 'survived' | 'no coverage' | 'order untested' | 'claimed' | 'stale claim' | 'invalid' | 'timeout' | 'error';

interface ClaimReport {
    functionId: string;
    value: string;
    reason: string;
    before: string;
    after: string;
    verdict: Verdict;
}

const siteLabel = ({ file, start }: Site): string => `${file}:${start.line}:${start.column}`;

function inlineCode(value: string): string {
    const width = Math.max(0, ...Array.from(value.matchAll(/`+/g), ([run]) => run.length));
    const fence = '`'.repeat(width + 1);
    const padding = width ? ' ' : '';
    return `${fence}${padding}${value}${padding}${fence}`;
}

function reportClaims(claims: ClaimReport[], initial: Analysis, io: CliIO): void {
    if (!claims.length) return;
    const callers = new Map(claims.map(({ functionId }) => [functionId, new Set<string>()]));
    for (const { expression, symbol } of initial.expressionFacts.values()) {
        if (expression.k === 'call' && symbol?.kind === 'function' && symbol.id) callers.get(symbol.id)?.add(siteLabel(expression.nameAt));
    }
    io.out('\n### Equivalent mutation claims\n\nCallers in hand-written code are not listed.\n');
    for (const { functionId, value, reason, before, after, verdict } of claims) {
        const sites = [...callers.get(functionId)!].sort().map(inlineCode);
        io.out(`- ${inlineCode(functionId)}, ${inlineCode(value)}`);
        io.out(`  - Change: ${inlineCode(JSON.stringify(before))} → ${inlineCode(JSON.stringify(after))}`);
        io.out(`  - Reason: ${inlineCode(JSON.stringify(reason))}`);
        io.out(`  - Verdict: **${verdict}**${verdict === 'stale claim' ? '. Remove the @equivalentMutation annotation.' : ''}`);
        io.out(`  - Model callers: ${sites.length ? sites.join(', ') : 'none'}`);
    }
}

function testFailure(result: MutationTestResult): string | undefined {
    if (result.kind === 'error') return result.message;
    if (result.kind === 'timeout') return 'the test command timed out';
    return result.code === 0 ? undefined : `the test command exited with code ${result.code}`;
}

interface Baseline {
    invocation: MutationTestInvocation;
    duration: number;
    limit: number;
}

function mutationLimit(timeout: number | undefined, duration: number): number {
    return timeout ?? Math.min(2 ** 31 - 1, Math.max(30_000, Math.ceil(3 * duration)));
}

// Each worker takes more work as soon as it finishes. Keep only completed reports waiting for earlier results.
async function runInOrder<T, R>(
    items: readonly T[],
    jobs: number,
    tests: MutationTests,
    run: (item: T) => Promise<R>,
    report: (result: R, item: T) => void,
): Promise<void> {
    let next = 0;
    let toReport = 0;
    let failed = false;
    const ready = new Map<number, { result: R }>();
    const workers = Array.from({ length: Math.min(jobs, items.length) }, async () => {
        try {
            while (!failed && !tests.interrupted() && next < items.length) {
                const index = next++;
                const result = await run(items[index]);
                if (tests.interrupted()) return;
                ready.set(index, { result });
                for (let entry = ready.get(toReport); entry; entry = ready.get(toReport)) {
                    report(entry.result, items[toReport]);
                    ready.delete(toReport++);
                }
            }
        } catch (error) {
            failed = true;
            throw error;
        }
    });
    for (const result of await Promise.allSettled(workers)) {
        if (result.status === 'rejected') throw result.reason;
    }
}

function testOutput(file: string, output: string): string {
    return `Test output for ${file}:\n${output}`;
}

async function recordCoverage(
    tests: MutationTests,
    runner: MutateConfig['runner'],
    files: MutationTestOptions['generated'],
    timeout: number | undefined,
    jobs: number,
    io: CliIO,
): Promise<ReadonlyMap<string, Baseline[]> | undefined> {
    const start = performance.now();
    const coverage = new Map<string, Baseline[]>();
    let failed = false;
    await runInOrder(
        tests.testFiles,
        jobs,
        tests,
        async (file) => {
            const invocation = { kind: 'file', runner, file } as const;
            const result = await tests.run({ ...invocation, recordCalls: true }, files, timeout);
            return { invocation, result };
        },
        ({ invocation, result }, file) => {
            if (result.failedAlongside || result.kind !== 'exit' || result.code !== 0) {
                io.err(
                    result.failedAlongside
                        ? `Mutation baseline failed for ${file}: it fails next to other test files but passes alone. Use --jobs 1.`
                        : `Mutation baseline failed for ${file}: ${testFailure(result)}.`,
                );
                if (result.output) io.err(testOutput(file, result.output));
                failed = true;
                return;
            }
            const baseline = { invocation, duration: result.duration, limit: mutationLimit(timeout, result.duration) };
            for (const id of result.reached ?? []) {
                const reaching = coverage.get(id);
                if (reaching) reaching.push(baseline);
                else coverage.set(id, [baseline]);
            }
        },
    );
    if (tests.interrupted()) return undefined;
    io.out(
        `Mutation baseline: ${tests.testFiles.length} test file${tests.testFiles.length === 1 ? '' : 's'} in ${((performance.now() - start) / 1000).toFixed(2)} s.`,
    );
    for (const reaching of coverage.values()) reaching.sort((a, b) => a.duration - b.duration);
    return failed ? undefined : coverage;
}

async function runMutation(tests: MutationTests, baselines: readonly Baseline[], files: MutationTestOptions['generated']) {
    for (const { invocation, limit } of baselines) {
        const result = await tests.run(invocation, files, limit);
        if (tests.interrupted() || result.kind !== 'exit' || result.code !== 0) return { result, invocation };
    }
}

export async function mutate(
    cfg: ResolvedConfig,
    sources: readonly SourceFile[],
    selection: { only?: string; changed?: string; timeout?: number; jobs?: number },
    command: readonly string[],
    deps: CliDeps,
    io: CliIO,
): Promise<number> {
    const testSelection = command.length ? undefined : cfg.mutate;
    const { timeout } = selection;
    const jobs = testSelection ? (selection.jobs ?? Math.max(1, Math.floor(availableParallelism() / 2))) : 1;
    if (!command.length && !testSelection) {
        io.err('Configure "mutate": { "runner": "bun", "tests": ["test/**/*.test.ts"] } in domaintrail.jsonc, or pass -- <test command…>.');
        return 3;
    }
    const initial = await analyze(sources, cfg);
    const errors = modelErrors(initial);
    if (errors.length) {
        for (const diagnostic of errors) io.err(formatDiagnostic(diagnostic));
        io.err('Mutation skipped because the model has errors.');
        return 2;
    }
    const { model, sourceModel } = initial;
    const functions = sourceModel?.fragments.flatMap((fragment) => fragment.functions) ?? [];
    const selected = await selectMutationFunctions(cfg, initial, functions, selection, io);
    const ids = new Set(selected.map(({ id }) => id));
    const { mutations, untriedEnumArms } = sourceModel
        ? findMutations(sourceModel, initial.expressionFacts, ids)
        : { mutations: [], untriedEnumArms: new Map<string, number>() };
    if (untriedEnumArms.size) {
        const count = [...untriedEnumArms.values()].reduce((sum, arms) => sum + arms, 0);
        io.out(`Not tried: ${count} enum-valued match arm${count === 1 ? '' : 's'} in ${[...untriedEnumArms.keys()].sort().join(', ')}.`);
    }
    if (selection.changed !== undefined) {
        if (!selected.length) {
            io.out('No functions selected. Nothing was tested.');
            return 0;
        }
        const mutated = new Set(mutations.map(({ functionId }) => functionId));
        const withoutMutations = [...ids].filter((id) => !mutated.has(id)).sort();
        if (withoutMutations.length) io.out(`Functions with no mutations: ${withoutMutations.join(', ')}`);
        if (!mutations.length) {
            io.out('Nothing was tested.');
            return 0;
        }
    }
    if (!model || !mutations.length) {
        io.err(
            `No mutations found in ${selection.only}. Looked for && and || operands, ternary and first conditions, first branch swaps, and Bool-valued enum or union match arms.`,
        );
        return 3;
    }
    const contexts = contextNames(model);
    checkTsContexts(cfg, contexts);
    checkRuleContexts(cfg, contexts);
    checkTestsTypes(
        cfg,
        model.elements.map((element) => element.id),
    );
    const output = tsOutputs(cfg, model);
    if (hasExternalObligations(model) && !output.tests) {
        io.err('Mutation skipped: external checks require generate.ts.tests so contract tests are emitted.');
        return 3;
    }
    const generated = tsFiles(cfg, initial, model, output);
    const mutationContexts = new Set(mutations.map(({ context }) => context));
    const targets = generated.flatMap(({ file, content, module, context }) =>
        module === 'domain' && context !== undefined && mutationContexts.has(context) ? [{ file, content, context }] : [],
    );
    if (targets.length !== mutationContexts.size || !deps.withMutationTests) {
        io.err(`Cannot run mutation tests for ${[...mutationContexts].join(', ')}.`);
        return 3;
    }
    try {
        return await deps.withMutationTests({ root: cfg.root, selection: testSelection, generated }, async (tests) => {
            const original = new Map(generated.map((file) => [file.file, file.content]));
            const baselines = new Map<string, Baseline[]>();
            let coverage: ReadonlyMap<string, Baseline[]> | undefined;
            if (testSelection) {
                const instrumented = tsFiles(cfg, initial, model, output, undefined, ids).filter(
                    (file) => file.module === 'domain' && file.content !== original.get(file.file),
                );
                coverage = await recordCoverage(tests, testSelection.runner, instrumented, timeout, jobs, io);
                if (!coverage) return tests.interrupted() ? 130 : 3;
            } else {
                for (const target of targets) {
                    const invocation = { kind: 'command', command, target: target.file } as const;
                    const baseline = await tests.run(invocation, [target], timeout);
                    if (tests.interrupted()) return 130;
                    if (baseline.kind !== 'exit' || baseline.code !== 0) {
                        io.err(`Mutation baseline failed: ${testFailure(baseline)}.${targets.length > 1 ? ` Context: ${target.context}.` : ''}`);
                        return 3;
                    }
                    baselines.set(target.context, [{ invocation, duration: baseline.duration, limit: mutationLimit(timeout, baseline.duration) }]);
                }
            }
            const targetByContext = new Map(targets.map(({ context, file }) => [context, file]));
            const seen = new Set<string>();
            const counts: Record<Verdict, number> = {
                killed: 0,
                survived: 0,
                'no coverage': 0,
                'order untested': 0,
                claimed: 0,
                'stale claim': 0,
                invalid: 0,
                timeout: 0,
                error: 0,
            };
            const claims: ClaimReport[] = [];
            async function testMutation(mutation: (typeof mutations)[number]) {
                const change = applyMutation(sources, mutation);
                // Keep a digest per edit so completed mutations do not retain whole copies of the source.
                const key = `${change.changed.path}\0${createHash('sha256').update(change.changed.text, 'utf16le').digest('hex')}`;
                if (seen.has(key)) return;
                seen.add(key);
                const claimReason = mutation.kind === 'match arm' ? mutation.claimReason : undefined;
                const reaching = coverage ? coverage.get(mutation.functionId) : baselines.get(mutation.context);
                let verdict: Verdict = 'no coverage';
                let detail = '';
                let messages: string[] = [];
                if (reaching) {
                    const analyzed = await analyze(change.sources, cfg);
                    if (tests.interrupted()) return;
                    const diagnostics = modelErrors(analyzed);
                    if (!analyzed.model || diagnostics.length) {
                        verdict = 'invalid';
                        messages = diagnostics.map(formatDiagnostic);
                    } else {
                        const target = targetByContext.get(mutation.context);
                        const files = tsFiles(cfg, analyzed, analyzed.model, output).filter(
                            (file) => file.module !== 'tests' && (file.file === target || file.content !== original.get(file.file)),
                        );
                        const failed = await runMutation(tests, reaching, files);
                        if (tests.interrupted()) return;
                        if (!failed) verdict = mutation.kind === 'first branch swap' ? 'order untested' : claimReason === undefined ? 'survived' : 'claimed';
                        else if (failed.result.kind === 'exit') verdict = claimReason === undefined ? 'killed' : 'stale claim';
                        else verdict = failed.result.kind;
                        if (failed?.invocation.kind === 'file') {
                            detail = ` (${failed.invocation.file})`;
                            if (failed.result.kind === 'error' && failed.result.output) {
                                messages.push(testOutput(failed.invocation.file, failed.result.output));
                            }
                        }
                        if (failed?.result.kind === 'error') detail += ` (${failed.result.message})`;
                    }
                }
                const kind = mutation.kind === 'match arm' ? `match arm ${mutation.caseName}` : mutation.kind;
                return {
                    line: `${siteLabel(mutation.site)} ${mutation.functionId} ${kind}: ${JSON.stringify(change.before)} → ${JSON.stringify(change.after)}: ${verdict}${detail}`,
                    messages,
                    verdict,
                    claim:
                        mutation.kind === 'match arm' && claimReason !== undefined
                            ? {
                                  functionId: mutation.functionId,
                                  value: mutation.caseName,
                                  reason: claimReason,
                                  before: change.before,
                                  after: change.after,
                                  verdict,
                              }
                            : undefined,
                };
            }
            await runInOrder(mutations, jobs, tests, testMutation, (report) => {
                if (!report) return;
                for (const message of report.messages) io.err(message);
                io.out(report.line);
                counts[report.verdict]++;
                if (report.claim) claims.push(report.claim);
            });
            if (tests.interrupted()) return 130;
            io.out(
                `Mutation summary: ${Object.entries(counts)
                    .filter(([verdict]) => coverage || verdict !== 'no coverage')
                    .map(([verdict, count]) => `${count} ${verdict}`)
                    .join(', ')}.`,
            );
            reportClaims(claims, initial, io);
            if (counts.error) return 3;
            if (counts.invalid === seen.size) {
                io.err('Every mutation was invalid. Nothing was tested.');
                return 3;
            }
            if (counts.survived || counts['stale claim'] || counts['no coverage']) return 1;
            return counts.timeout ? 3 : 0;
        });
    } catch (error) {
        if (!(error instanceof MutationTestError)) throw error;
        io.err(error.message);
        return 3;
    }
}
