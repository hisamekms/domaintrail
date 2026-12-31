import { availableParallelism } from 'node:os';
import { InvalidArgumentError } from 'commander';
import { analyze, findMutations, type Analysis } from '@domaintrail/analysis';
import { commandCheckRecord, targetCapabilityDiagnostics } from '@domaintrail/generation';
import { formatDiagnostic, type Diagnostic, type SourceFile } from '@domaintrail/kernel';
import { contextNames, generationGateDiagnostics, hasExternalObligations, type Site } from '@domaintrail/modeling';
import { checkRuleContexts, checkTestsTypes, checkTsContexts, type ResolvedConfig } from '../config/config.js';
import type { MutateConfig } from '../config/mutate.js';
import type { CliIO } from './main.js';
import {
    buildMutationOverlay,
    collectMutationEdits,
    collectRequirementMutations,
    singleMutation,
    type MutationEdit,
    type RequirementMutation,
} from './mutation-overlay.js';
import { selectMutations } from './mutation-selection.js';
import { type CliDeps, MutationTestError, type MutationTestInvocation, type MutationTestResult, type MutationTests, type RunMutationTest } from './ports.js';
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
    if (result.kind === 'excluded') return 'the test command was excluded';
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
    run: RunMutationTest,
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
            const result = await run({ ...invocation, recordCalls: true }, timeout);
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

interface MutationRun {
    tested: boolean;
    failed?: { result: Exclude<MutationTestResult, { kind: 'excluded' }>; invocation: MutationTestInvocation };
}

async function runMutation(tests: MutationTests, baselines: readonly Baseline[], run: RunMutationTest, variant?: string): Promise<MutationRun> {
    let tested = false;
    for (const { invocation, limit } of baselines) {
        const result = await run(invocation, limit, variant);
        if (result.kind === 'excluded') continue;
        tested = true;
        if (tests.interrupted() || result.kind !== 'exit' || result.code !== 0) return { failed: { result, invocation }, tested };
    }
    return { tested };
}

function testLocation(files: ReadonlySet<string | undefined>): string {
    const names = [...files].filter((file) => file !== undefined).sort();
    return names.length ? ` in ${names.map((file) => file.replaceAll('\r', '\\r').replaceAll('\n', '\\n')).join(', ')}` : ' in the explicit test command';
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
        io.err('Configure "mutate": { "runner": "bun", "tests": ["test/model/**/*.test.ts"] } in domaintrail.jsonc, or pass -- <test command…>.');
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
    const selected = await selectMutations(cfg, initial, functions, selection, io);
    const ids = new Set(selected.functions.map(({ id }) => id));
    const clauses = collectRequirementMutations(sources, selected.commands);
    const { mutations, untriedEnumArms } = sourceModel
        ? findMutations(sourceModel, initial.expressionFacts, ids)
        : { mutations: [], untriedEnumArms: new Map<string, number>() };
    if (untriedEnumArms.size) {
        const count = [...untriedEnumArms.values()].reduce((sum, arms) => sum + arms, 0);
        io.out(`Not tried: ${count} enum-valued match arm${count === 1 ? '' : 's'} in ${[...untriedEnumArms.keys()].sort().join(', ')}.`);
    }
    if (selection.changed !== undefined) {
        if (!selected.functions.length && !selected.commands.length) {
            io.out('No functions or commands selected. Nothing was tested.');
            return 0;
        }
        const mutated = new Set(mutations.map(({ functionId }) => functionId));
        const withoutMutations = [...ids].filter((id) => !mutated.has(id)).sort();
        if (withoutMutations.length) io.out(`Functions with no mutations: ${withoutMutations.join(', ')}`);
        if (!mutations.length && !clauses.length) {
            io.out('Nothing was tested.');
            return 0;
        }
    }
    if (!model || !sourceModel || (!mutations.length && !clauses.length)) {
        io.err(
            `No mutations found in ${selection.only}. Looked for && and || operands, ternary and first conditions, first branch swaps, comparison boundaries, and Bool-valued enum or union match arms. Also looked for requires clauses with an expression other than true.`,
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
    const functionBodyDependencies = new Set<string>();
    const generated = tsFiles(cfg, initial, model, output, undefined, { functionBodyDependencies });
    const functionContexts = new Set(mutations.map(({ context }) => context));
    const mutationContexts = new Set([...functionContexts, ...clauses.map(({ context }) => context)]);
    const targets = generated.flatMap(({ file, module, context }) =>
        module === 'domain' && context !== undefined && mutationContexts.has(context) ? [{ file, context }] : [],
    );
    if (targets.length !== mutationContexts.size || !deps.withMutationTests) {
        io.err(`Cannot run mutation tests for ${[...mutationContexts].join(', ')}.`);
        return 3;
    }
    try {
        return await deps.withMutationTests({ root: cfg.root, selection: testSelection, generated }, async (tests) => {
            const original = new Map(generated.map((file) => [file.file, file.content]));
            const edits = collectMutationEdits(sources, sourceModel, mutations, functionBodyDependencies);
            const analyzeModel = async (sources: readonly SourceFile[]) => {
                const analysis = await analyze(sources, cfg);
                return { analysis, errors: modelErrors(analysis) };
            };
            const requirements = new Map<string, Map<string, string>>();
            for (const { commandId, record, token } of clauses) {
                const records = requirements.get(commandId) ?? new Map();
                records.set(record, token);
                requirements.set(commandId, records);
            }
            const overlay = await buildMutationOverlay(
                sources,
                { ...initial, model },
                edits,
                ids,
                analyzeModel,
                (analysis, model, mutation) =>
                    tsFiles(cfg, analysis, model, output, undefined, { mutation }).filter(
                        ({ module, context }) => module === 'domain' && context !== undefined && mutationContexts.has(context),
                    ),
                () => tests.interrupted(),
                requirements,
            );
            if (!overlay || tests.interrupted()) return 130;
            const { files: sharedFiles, diagnostics, standalone } = overlay;
            const result = tests.withOverlay(sharedFiles, true, async (run) => {
                const baselines = new Map<string, Baseline[]>();
                const commandRecords = new Map<string, ReadonlySet<string>>();
                let coverage: ReadonlyMap<string, Baseline[]> | undefined;
                if (testSelection) {
                    coverage = await recordCoverage(tests, testSelection.runner, run, timeout, jobs, io);
                    if (!coverage) return tests.interrupted() ? 130 : 3;
                } else {
                    for (const target of targets) {
                        const invocation = { kind: 'command', command, target: target.file } as const;
                        const baseline = await run(
                            {
                                ...invocation,
                                target: functionContexts.has(target.context) ? target.file : undefined,
                                recordCalls: true,
                            },
                            timeout,
                        );
                        if (tests.interrupted()) return 130;
                        if (baseline.kind !== 'exit' || baseline.code !== 0) {
                            io.err(`Mutation baseline failed: ${testFailure(baseline)}.${targets.length > 1 ? ` Context: ${target.context}.` : ''}`);
                            return 3;
                        }
                        baselines.set(target.context, [{ invocation, duration: baseline.duration, limit: mutationLimit(timeout, baseline.duration) }]);
                        if (baseline.reached) commandRecords.set(target.context, new Set(baseline.reached));
                    }
                }
                function reachingClause(context: string, record: string) {
                    if (coverage) return coverage.get(record);
                    return commandRecords.get(context)?.has(record) ? baselines.get(context) : undefined;
                }
                const unusedCommands = new Map<string, number>();
                const candidates: (MutationEdit | RequirementMutation)[] = [...edits];
                for (const clause of clauses) {
                    if (reachingClause(clause.context, commandCheckRecord(clause.commandId))) {
                        candidates.push(clause);
                    } else {
                        unusedCommands.set(clause.command, (unusedCommands.get(clause.command) ?? 0) + 1);
                    }
                }
                for (const [id, count] of unusedCommands) {
                    io.out(
                        `Not tried: ${count} requires clause${count === 1 ? '' : 's'} in ${id}. No selected test called its generated check. A hand-written implementation may enforce the rules itself.`,
                    );
                }
                if (!candidates.length) {
                    io.out('No mutation was tried.');
                    return 0;
                }
                const targetByContext = new Map(targets.map(({ context, file }) => [context, file]));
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
                async function execute(item: MutationEdit, reaching: Baseline[]): Promise<MutationRun & { errors?: readonly Diagnostic[] }> {
                    const errors = diagnostics.get(item);
                    if (errors) return { tested: false, errors };
                    if (!standalone.has(item)) return runMutation(tests, reaching, run, item.token);

                    const change = singleMutation(sources, item);
                    const { analysis, errors: singleErrors } = await analyzeModel(change.sources);
                    if (tests.interrupted()) return { tested: false };
                    if (!analysis.model || singleErrors.length) return { tested: false, errors: change.diagnostics(singleErrors) };
                    const target = targetByContext.get(item.mutation.context);
                    const files = tsFiles(cfg, analysis, analysis.model, output).filter(
                        (file) => file.module !== 'tests' && (file.file === target || file.content !== original.get(file.file)),
                    );
                    return tests.withOverlay(files, false, (run) => runMutation(tests, reaching, run));
                }
                async function testMutation(item: MutationEdit | RequirementMutation) {
                    const clause = 'record' in item ? item : undefined;
                    const mutation = 'mutation' in item ? item.mutation : undefined;
                    const claimReason = mutation?.kind === 'match arm' ? mutation.claimReason : undefined;
                    const reaching =
                        'mutation' in item
                            ? coverage
                                ? coverage.get(item.mutation.functionId)
                                : baselines.get(item.mutation.context)
                            : reachingClause(item.context, item.record);
                    let verdict: Verdict = 'no coverage';
                    let detail = '';
                    const messages: string[] = [];
                    if (reaching) {
                        const result: MutationRun & { errors?: readonly Diagnostic[] } =
                            'mutation' in item ? await execute(item, reaching) : await runMutation(tests, reaching, run, item.token);
                        const { errors, failed, tested } = result;
                        if (tests.interrupted()) return;
                        if (errors) {
                            verdict = 'invalid';
                            messages.push(...errors.map(formatDiagnostic));
                        } else if (tested) {
                            if (!failed)
                                verdict = mutation?.kind === 'first branch swap' ? 'order untested' : claimReason === undefined ? 'survived' : 'claimed';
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
                    if (clause && verdict === 'survived') {
                        detail = reachingClause(clause.context, clause.record + ':violated')
                            ? ' (a selected test violated the clause but passed without it. Check the assertion on the result.)'
                            : ' (no selected test violated the clause)';
                    }
                    const change = 'edit' in item ? item.edit : { before: item.before, after: 'true' };
                    const kind = mutation?.kind === 'match arm' ? `match arm ${mutation.caseName}` : mutation?.kind;
                    const label =
                        'mutation' in item
                            ? `${siteLabel(item.mutation.site)} ${item.mutation.functionId} ${kind}`
                            : `${siteLabel(item.site)} ${item.command} requires clause ${item.name}`;
                    return {
                        line: `${label}: ${JSON.stringify(change.before)} → ${JSON.stringify(change.after)}: ${verdict}${detail}`,
                        messages,
                        verdict,
                        claim:
                            mutation?.kind === 'match arm' && claimReason !== undefined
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
                await runInOrder(candidates, jobs, tests, testMutation, (report) => {
                    if (!report) return;
                    for (const message of report.messages) io.err(message);
                    io.out(report.line);
                    counts[report.verdict]++;
                    if (report.claim) claims.push(report.claim);
                });
                if (tests.interrupted()) return 130;
                io.out(
                    `Mutation summary: ${Object.entries(counts)
                        .filter(([verdict, count]) => coverage || verdict !== 'no coverage' || count > 0)
                        .map(([verdict, count]) => `${count} ${verdict}`)
                        .join(', ')}.`,
                );
                reportClaims(claims, initial, io);
                const needsReview = counts.survived || counts['stale claim'] || counts['no coverage'];
                if (needsReview) io.out('See dt guide mutate-practice for help choosing tests and reviewing the results.');
                if (counts.error) return 3;
                if (counts.invalid === candidates.length) {
                    io.err('Every mutation was invalid. Nothing was tested.');
                    return 3;
                }
                if (needsReview) return 1;
                return counts.timeout ? 3 : 0;
            });
            return result.finally(() => {
                const { skippedSuites, modelBasedRuns, standaloneExclusions } = tests.generatedTestActivity();
                if (skippedSuites.size) {
                    const location = skippedSuites.has(undefined) ? '' : testLocation(skippedSuites);
                    io.out(`Skipped generated contract and rule scenario suites${location} because their expectations follow the changed model.`);
                }
                if (modelBasedRuns.size) {
                    io.out(
                        `Ran generated model-based checks on the unchanged model${testLocation(modelBasedRuns)} because their expectations follow the changed model.`,
                    );
                }
                if (standaloneExclusions.size) {
                    io.out(
                        `Excluded tests${testLocation(standaloneExclusions)} from standalone mutations because those mutations cannot suspend changed artifacts during generated model-based checks.`,
                    );
                }
            });
        });
    } catch (error) {
        if (!(error instanceof MutationTestError)) throw error;
        io.err(error.message);
        return 3;
    }
}
