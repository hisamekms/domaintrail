import { isModelSource, type Analysis } from '@domaintrail/analysis';
import { childExprs, functionDefinitions, readFunctionDefinitions, type Expr, type written } from '@domaintrail/modeling';
import type { ResolvedConfig } from '../config/config.js';
import type { CliIO } from './main.js';
import { QuestionBaselineError, readRevisionSources, resolveModelRevision } from './question-baseline.js';

export async function selectMutationFunctions(
    cfg: ResolvedConfig,
    analysis: Analysis,
    functions: readonly written.FunctionDecl[],
    { only, changed }: { only?: string; changed?: string },
    io: CliIO,
): Promise<written.FunctionDecl[]> {
    const eligible = functions.filter((fn) => only === undefined || fn.id === only || fn.context === only);
    if (changed === undefined) return eligible;
    if (only !== undefined && !eligible.length && !analysis.documents.some((doc) => doc.parseResult.value.contexts.some(({ name }) => name === only))) {
        throw new QuestionBaselineError(`No function or context found for --only ${only}.`);
    }

    const { commit, before } = await mutationBaseline(cfg, changed);
    const now = functionDefinitions(analysis.documents.map((doc) => doc.parseResult.value));
    const selected = eligible.filter(({ id }) => {
        const previous = before.get(id);
        return previous?.size !== 1 || [...now.get(id)!].some((key) => !previous.has(key));
    });
    const removed = [...before.keys()].filter((id) => !now.has(id));
    io.out(`Mutation baseline commit: ${commit}`);
    io.out(`Selected functions: ${names(selected.map(({ id }) => id))}`);
    io.out(`Removed functions: ${names(removed)}`);
    io.out('Unselected model callers of selected functions:');
    const callers = unselectedCallers(analysis, functions, new Set(selected.map(({ id }) => id)));
    for (const caller of callers) io.out(`  ${caller}`);
    if (!callers.length) io.out('  none');
    io.out('This selection gives no proof about the rest of the model.');
    return selected;
}

async function mutationBaseline(cfg: ResolvedConfig, ref: string) {
    try {
        const revision = await resolveModelRevision(cfg, ref, '--changed');
        const sources = await readRevisionSources(cfg, revision);
        return { commit: revision.hash, before: readFunctionDefinitions(sources.filter(isModelSource)) };
    } catch (error) {
        const cause = error instanceof Error ? error.message : String(error);
        const message = error instanceof QuestionBaselineError ? cause : `Could not read the model at '${ref}': ${cause}`;
        throw new QuestionBaselineError(`${message}\nUse --only to select functions without a Git comparison.`);
    }
}

const names = (ids: string[]): string => ids.sort().join(', ') || 'none';

function unselectedCallers(analysis: Analysis, functions: readonly written.FunctionDecl[], selected: ReadonlySet<string>): string[] {
    if (!selected.size) return [];
    const owners = new Map<Expr, string>();
    for (const fn of functions) {
        const pending = [fn.expr];
        while (pending.length) {
            const expr = pending.pop()!;
            if (expr.k === 'call') owners.set(expr, fn.id);
            pending.push(...childExprs(expr));
        }
    }
    const callers = new Set<string>();
    for (const { expression, symbol } of analysis.expressionFacts.values()) {
        if (expression.k !== 'call' || symbol?.kind !== 'function' || !symbol.id || !selected.has(symbol.id)) continue;
        const owner = owners.get(expression);
        if (owner && selected.has(owner)) continue;
        const { file, start } = expression.nameAt;
        const site = `${file}:${start.line}:${start.column}`;
        callers.add(`${owner ? `${owner} (${site})` : site} → ${symbol.id}`);
    }
    return [...callers].sort();
}
