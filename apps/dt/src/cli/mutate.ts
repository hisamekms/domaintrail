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

async function recordCoverage(
    tests: MutationTests,
    runner: MutateConfig['runner'],
    files: MutationTestOptions['generated'],
    timeout: number | undefined,
    io: CliIO,
): Promise<ReadonlyMap<string, Baseline[]> | undefined> {
    const start = performance.now();
    const coverage = new Map<string, Baseline[]>();
    let failed = false;
    for (const file of tests.testFiles) {
        const invocation = { kind: 'file', runner, file } as const;
        const result = await tests.run({ ...invocation, recordCalls: true }, files, timeout);
        if (tests.interrupted()) return undefined;
        if (result.kind !== 'exit' || result.code !== 0) {
            io.err(`Mutation baseline failed for ${file}: ${testFailure(result)}.`);
            failed = true;
            continue;
        }
        const baseline = { invocation, duration: result.duration, limit: mutationLimit(timeout, result.duration) };
        for (const id of result.reached ?? []) {
            const reaching = coverage.get(id);
            if (reaching) reaching.push(baseline);
            else coverage.set(id, [baseline]);
        }
    }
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
    selection: { only?: string; changed?: string },
    command: readonly string[],
    timeout: number | undefined,
    deps: CliDeps,
    io: CliIO,
): Promise<number> {
    const testSelection = command.length ? undefined : cfg.mutate;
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
                coverage = await recordCoverage(tests, testSelection.runner, instrumented, timeout, io);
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
            for (const mutation of mutations) {
                const change = applyMutation(sources, mutation);
                const key = `${change.changed.path}\0${change.changed.text}`;
                if (seen.has(key)) continue;
                seen.add(key);
                const claimReason = mutation.kind === 'match arm' ? mutation.claimReason : undefined;
                const reaching = coverage ? coverage.get(mutation.functionId) : baselines.get(mutation.context);
                let verdict: Verdict = 'no coverage';
                let detail = '';
                if (reaching) {
                    const analyzed = await analyze(change.sources, cfg);
                    if (tests.interrupted()) return 130;
                    const diagnostics = modelErrors(analyzed);
                    if (!analyzed.model || diagnostics.length) {
                        verdict = 'invalid';
                        for (const diagnostic of diagnostics) io.err(formatDiagnostic(diagnostic));
                    } else {
                        const target = targetByContext.get(mutation.context);
                        const files = tsFiles(cfg, analyzed, analyzed.model, output).filter(
                            (file) => file.module !== 'tests' && (file.file === target || file.content !== original.get(file.file)),
                        );
                        const failed = await runMutation(tests, reaching, files);
                        if (tests.interrupted()) return 130;
                        if (!failed) verdict = mutation.kind === 'first branch swap' ? 'order untested' : claimReason === undefined ? 'survived' : 'claimed';
                        else if (failed.result.kind === 'exit') verdict = claimReason === undefined ? 'killed' : 'stale claim';
                        else verdict = failed.result.kind;
                        if (failed?.invocation.kind === 'file') detail = ` (${failed.invocation.file})`;
                        if (failed?.result.kind === 'error') detail += ` (${failed.result.message})`;
                    }
                }
                const kind = mutation.kind === 'match arm' ? `match arm ${mutation.caseName}` : mutation.kind;
                io.out(
                    `${siteLabel(mutation.site)} ${mutation.functionId} ${kind}: ${JSON.stringify(change.before)} → ${JSON.stringify(change.after)}: ${verdict}${detail}`,
                );
                counts[verdict]++;
                if (mutation.kind === 'match arm' && claimReason !== undefined) {
                    claims.push({
                        functionId: mutation.functionId,
                        value: mutation.caseName,
                        reason: claimReason,
                        before: change.before,
                        after: change.after,
                        verdict,
                    });
                }
            }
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
