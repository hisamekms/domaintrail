import { InvalidArgumentError } from 'commander';
import { analyze, applyMutation, findMutations, type Analysis } from '@domaintrail/analysis';
import { targetCapabilityDiagnostics } from '@domaintrail/generation';
import { formatDiagnostic, type SourceFile } from '@domaintrail/kernel';
import { contextNames, generationGateDiagnostics, hasExternalObligations } from '@domaintrail/modeling';
import { checkRuleContexts, checkTestsTypes, checkTsContexts, type ResolvedConfig } from '../config/config.js';
import type { CliIO } from './main.js';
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

type Verdict = 'killed' | 'survived' | 'invalid' | 'timeout' | 'error';
// Operational errors take precedence, then test failures, then model errors (ADR 0041).
const exitCodes: Record<Verdict, number> = { killed: 0, survived: 1, timeout: 1, invalid: 2, error: 3 };
const exitPrecedence = [0, 2, 1, 3];

function testFailure(result: MutationTestResult): string | undefined {
    if (result.kind === 'error') return result.message;
    if (result.kind === 'timeout') return 'the test command timed out';
    return result.code === 0 ? undefined : `the test command exited with code ${result.code}`;
}

export async function mutate(
    cfg: ResolvedConfig,
    sources: readonly SourceFile[],
    only: string,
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
    const mutations = sourceModel ? findMutations(sourceModel, initial.expressionFacts, only) : [];
    if (!model || !mutations.length) {
        io.err(`No mutations found in ${only}. Looked for && and || operands, ternary conditions, and Bool-valued enum or union match arms.`);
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
    const target = generated.find((file) => file.module === 'domain' && file.context === mutations[0].context);
    if (!target || !deps.withMutationTests) {
        io.err(`Cannot run mutation tests for ${only}.`);
        return 3;
    }
    try {
        return await deps.withMutationTests({ root: cfg.root, command, generated, target: target.file }, async (tests) => {
            const baseline = await tests.run([target], timeout);
            if (tests.interrupted()) return 130;
            if (baseline.kind !== 'exit' || baseline.code !== 0) {
                io.err(`Mutation baseline failed: ${testFailure(baseline)}.`);
                return 3;
            }
            const limit = timeout ?? Math.min(2 ** 31 - 1, Math.max(30_000, Math.ceil(3 * baseline.duration)));
            const original = new Map(generated.map((file) => [file.file, file.content]));
            const seen = new Set<string>();
            const counts: Record<Verdict, number> = { killed: 0, survived: 0, invalid: 0, timeout: 0, error: 0 };
            let exit = 0;
            for (const mutation of mutations) {
                const change = applyMutation(sources, mutation);
                const key = `${change.changed.path}\0${change.changed.text}`;
                if (seen.has(key)) continue;
                seen.add(key);
                const analyzed = await analyze(change.sources, cfg);
                if (tests.interrupted()) return 130;
                const diagnostics = modelErrors(analyzed);
                let verdict: Verdict;
                let detail = '';
                if (!analyzed.model || diagnostics.length) {
                    verdict = 'invalid';
                    for (const diagnostic of diagnostics) io.err(formatDiagnostic(diagnostic));
                } else {
                    const files = tsFiles(cfg, analyzed, analyzed.model, output).filter(
                        (file) => file.module !== 'tests' && (file.file === target.file || file.content !== original.get(file.file)),
                    );
                    const result = await tests.run(files, limit);
                    if (tests.interrupted()) return 130;
                    verdict = result.kind === 'exit' ? (result.code === 0 ? 'survived' : 'killed') : result.kind;
                    if (result.kind === 'error') detail = ` (${result.message})`;
                }
                const { file, start } = mutation.site;
                const kind = mutation.kind === 'match arm' ? `match arm ${mutation.caseName}` : mutation.kind;
                io.out(
                    `${file}:${start.line}:${start.column} ${only} ${kind}: ${JSON.stringify(change.before)} → ${JSON.stringify(change.after)}: ${verdict}${detail}`,
                );
                counts[verdict]++;
                const code = exitCodes[verdict];
                if (exitPrecedence.indexOf(code) > exitPrecedence.indexOf(exit)) exit = code;
            }
            io.out(
                `Mutation summary: ${Object.entries(counts)
                    .map(([verdict, count]) => `${count} ${verdict}`)
                    .join(', ')}.`,
            );
            return exit;
        });
    } catch (error) {
        if (!(error instanceof MutationTestError)) throw error;
        io.err(error.message);
        return 3;
    }
}
