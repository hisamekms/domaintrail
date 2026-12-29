import type { SourceFile } from '@domaintrail/kernel';
import { childExprs, type Expr, type ExpressionFact, type Site, type SourceModel } from '@domaintrail/modeling';

export interface ModelMutation {
    readonly context: string;
    readonly functionName: string;
    readonly caseName: string;
    readonly caseSite: Site;
    readonly bodySite: Site;
}

/** Each arm of a Bool-valued enum match in the selected function, including nested matches. */
export function boolMatchMutations(model: SourceModel, facts: ReadonlyMap<Expr, ExpressionFact>, only: string): ModelMutation[] {
    const found: ModelMutation[] = [];
    for (const fragment of model.fragments) {
        for (const fn of fragment.functions) {
            if (`${fn.context}.${fn.name}` !== only) continue;
            const visit = (expression: Expr): void => {
                if (expression.k === 'match') {
                    const type = facts.get(expression)?.type;
                    if (type?.k === 'prim' && type.name === 'Bool' && facts.get(expression.subject)?.type?.k === 'enum') {
                        for (const arm of expression.cases) {
                            found.push({
                                context: fn.context,
                                functionName: only,
                                caseName: arm.names.map(({ name }) => name).join(' | '),
                                caseSite: arm.at,
                                bodySite: arm.body.at,
                            });
                        }
                    }
                }
                childExprs(expression).forEach(visit);
            };
            visit(fn.expr);
        }
    }
    return found;
}

/** Langium reports one-based lines and columns. String indices and columns both count UTF-16 code units. */
export function applyMutation(sources: readonly SourceFile[], { bodySite }: ModelMutation): { sources: SourceFile[]; before: string; after: string } {
    const index = sources.findIndex((source) => source.path === bodySite.file);
    const source = sources[index];
    if (!source) throw new Error(`Source of mutation not found: ${bodySite.file}`);
    const lines = [0, ...Array.from(source.text.matchAll(/\r\n|\r|\n/g), (match) => match.index + match[0].length)];
    const start = lines[bodySite.start.line - 1] + bodySite.start.column - 1;
    const end = lines[bodySite.end.line - 1] + bodySite.end.column - 1;
    const before = source.text.slice(start, end);
    const after = `!(${before})`;
    const changed = { ...source, text: source.text.slice(0, start) + after + source.text.slice(end) };
    return { sources: sources.with(index, changed), before, after };
}
