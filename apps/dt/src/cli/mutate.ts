import { InvalidArgumentError } from 'commander';
import { analyze, applyMutation, findMutations, type Analysis } from '@domaintrail/analysis';
import { targetCapabilityDiagnostics } from '@domaintrail/generation';
import { formatDiagnostic, type SourceFile } from '@domaintrail/kernel';
import { contextNames, generationGateDiagnostics, hasExternalObligations, type Site } from '@domaintrail/modeling';
import { checkRuleContexts, checkTestsTypes, checkTsContexts, type ResolvedConfig } from '../config/config.js';
import type { CliIO } from './main.js';
import { selectMutationFunctions } from './mutation-selection.js';
import { type CliDeps, MutationTestError, type MutationTestResult } from './ports.js';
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

type Verdict = 'killed' | 'survived' | 'order untested' | 'claimed' | 'stale claim' | 'invalid' | 'timeout' | 'error';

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

export async function mutate(
    cfg: ResolvedConfig,
    sources: readonly SourceFile[],
    selection: { only?: string; changed?: string },
    command: readonly string[],
    timeout: number | undefined,
    deps: CliDeps,
    io: CliIO,
): Promise<number> {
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
        return await deps.withMutationTests({ root: cfg.root, command, generated }, async (tests) => {
            const baselines = new Map<string, { target: string; limit: number }>();
            for (const target of targets) {
                const baseline = await tests.run(target.file, [target], timeout);
                if (tests.interrupted()) return 130;
                if (baseline.kind !== 'exit' || baseline.code !== 0) {
                    io.err(`Mutation baseline failed: ${testFailure(baseline)}.${targets.length > 1 ? ` Context: ${target.context}.` : ''}`);
                    return 3;
                }
                const limit = timeout ?? Math.min(2 ** 31 - 1, Math.max(30_000, Math.ceil(3 * baseline.duration)));
                baselines.set(target.context, { target: target.file, limit });
            }
            const original = new Map(generated.map((file) => [file.file, file.content]));
            const seen = new Set<string>();
            const counts: Record<Verdict, number> = {
                killed: 0,
                survived: 0,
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
                const analyzed = await analyze(change.sources, cfg);
                if (tests.interrupted()) return 130;
                const diagnostics = modelErrors(analyzed);
                let verdict: Verdict;
                let detail = '';
                if (!analyzed.model || diagnostics.length) {
                    verdict = 'invalid';
                    for (const diagnostic of diagnostics) io.err(formatDiagnostic(diagnostic));
                } else {
                    const { target, limit } = baselines.get(mutation.context)!;
                    const files = tsFiles(cfg, analyzed, analyzed.model, output).filter(
                        (file) => file.module !== 'tests' && (file.file === target || file.content !== original.get(file.file)),
                    );
                    const result = await tests.run(target, files, limit);
                    if (tests.interrupted()) return 130;
                    if (result.kind === 'exit') {
                        if (mutation.kind === 'first branch swap') verdict = result.code === 0 ? 'order untested' : 'killed';
                        else if (claimReason === undefined) verdict = result.code === 0 ? 'survived' : 'killed';
                        else verdict = result.code === 0 ? 'claimed' : 'stale claim';
                    } else verdict = result.kind;
                    if (result.kind === 'error') detail = ` (${result.message})`;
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
                    .map(([verdict, count]) => `${count} ${verdict}`)
                    .join(', ')}.`,
            );
            reportClaims(claims, initial, io);
            if (counts.error) return 3;
            if (counts.invalid === seen.size) {
                io.err('Every mutation was invalid. Nothing was tested.');
                return 3;
            }
            if (counts.survived || counts['stale claim']) return 1;
            return counts.timeout ? 3 : 0;
        });
    } catch (error) {
        if (!(error instanceof MutationTestError)) throw error;
        io.err(error.message);
        return 3;
    }
}
