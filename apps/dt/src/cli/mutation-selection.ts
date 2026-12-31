import { isModelSource, type Analysis } from '@domaintrail/analysis';
import { childExprs, mutationDefinitions, readMutationDefinitions, written, type Expr } from '@domaintrail/modeling';
import type { ResolvedConfig } from '../config/config.js';
import type { CliIO } from './main.js';
import { QuestionBaselineError, readRevisionSources, resolveModelRevision } from './question-baseline.js';

export interface MutationCommand {
    id: string;
    context: string;
    aggregate: written.AggregateDecl;
    command: written.CommandDecl;
}

export async function selectMutations(
    cfg: ResolvedConfig,
    analysis: Analysis,
    functions: readonly written.FunctionDecl[],
    { only, changed }: { only?: string; changed?: string },
    io: CliIO,
) {
    const commands: MutationCommand[] = (analysis.sourceModel?.elements ?? []).flatMap((aggregate) => {
        if (aggregate.kind !== 'aggregate') return [];
        return written.commandsOf(aggregate).map((command) => ({
            id: `${aggregate.id}.${command.name}`,
            context: aggregate.context,
            aggregate,
            command,
        }));
    });
    const isFunction = functions.some(({ id }) => id === only);
    const selectsCommand = (id: string) => !isFunction && (only === undefined || id === only || id.startsWith(`${only}.`));
    const eligible = functions.filter((fn) => only === undefined || fn.id === only || fn.context === only);
    const eligibleCommands = commands.filter(({ id }) => selectsCommand(id));
    const hasContext = analysis.documents.some((doc) => doc.parseResult.value.contexts.some(({ name }) => name === only));
    const hasAggregate = analysis.sourceModel?.elements.some((element) => element.kind === 'aggregate' && element.id === only);
    if (changed === undefined) return { functions: eligible, commands: eligibleCommands };
    const { commit, before } = await mutationBaseline(cfg, changed);
    const hadCommand = [...before.commands.keys()].some(selectsCommand);
    if (only !== undefined && !eligible.length && !eligibleCommands.length && !hasContext && !hasAggregate && !hadCommand) {
        throw new QuestionBaselineError(`No function, context, aggregate or command found for --only ${only}.`);
    }
    const now = mutationDefinitions(analysis.documents.map((doc) => doc.parseResult.value));
    const differs = (previous: ReadonlySet<string> | undefined, current: ReadonlySet<string>) =>
        previous?.size !== 1 || [...current].some((key) => !previous.has(key));
    const selected = eligible.filter(({ id }) => differs(before.functions.get(id), now.functions.get(id)!));
    const selectedCommands = eligibleCommands.filter(({ id }) => differs(before.commands.get(id)?.keys, now.commands.get(id)!.keys));
    const removed = [...before.functions.keys()].filter((id) => !now.functions.has(id));
    const removedClauses = [...before.commands].flatMap(([id, { requirements }]) =>
        selectsCommand(id) ? [...requirements].filter((name) => !now.commands.get(id)?.requirements.has(name)).map((name) => `${id} (${name})`) : [],
    );
    io.out(`Mutation baseline commit: ${commit}`);
    io.out(`Selected functions: ${names(selected.map(({ id }) => id))}`);
    io.out(`Removed functions: ${names(removed)}`);
    io.out(`Selected commands: ${names(selectedCommands.map(({ id }) => id))}`);
    io.out(`Removed clauses: ${names(removedClauses)}`);
    io.out('Unselected model callers of selected functions:');
    const callers = unselectedCallers(analysis, functions, new Set(selected.map(({ id }) => id)));
    for (const caller of callers) io.out(`  ${caller}`);
    if (!callers.length) io.out('  none');
    io.out('This selection gives no proof about the rest of the model.');
    return { functions: selected, commands: selectedCommands };
}

async function mutationBaseline(cfg: ResolvedConfig, ref: string) {
    try {
        const revision = await resolveModelRevision(cfg, ref, '--changed');
        const sources = await readRevisionSources(cfg, revision);
        return { commit: revision.hash, before: readMutationDefinitions(sources.filter(isModelSource)) };
    } catch (error) {
        const cause = error instanceof Error ? error.message : String(error);
        const message = error instanceof QuestionBaselineError ? cause : `Could not read the model at '${ref}': ${cause}`;
        throw new QuestionBaselineError(`${message}\nUse --only to select functions or commands without a Git comparison.`);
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
