import type { SourceFile } from '@domaintrail/kernel';
import { childExprs, isNegatableMatch, type Expr, type ExpressionFact, type Site, type SourceModel } from '@domaintrail/modeling';

type ConditionKind = '&& operand' | '|| operand' | 'ternary condition';
type LogicalOperator = 'and' | 'or';

export type ModelMutation = { readonly context: string; readonly functionId: string; readonly site: Site } & (
    | { readonly kind: ConditionKind; readonly value: boolean }
    | {
          readonly kind: 'match arm';
          readonly caseName: string;
          readonly bodySite: Site;
          readonly claimReason?: string;
          readonly group?: { readonly start: Site['start']; readonly namesEnd: Site['end']; readonly remaining: string };
      }
);

function logicalOperator(expression: Expr): LogicalOperator | undefined {
    return expression.k === 'binary' && (expression.op === 'and' || expression.op === 'or') ? expression.op : undefined;
}

/** Find one edit per logical operand, ternary condition replacement and Bool match case value. */
export function findMutations(model: SourceModel, facts: ReadonlyMap<Expr, ExpressionFact>, only: string): ModelMutation[] {
    const found: ModelMutation[] = [];
    for (const fragment of model.fragments) {
        for (const fn of fragment.functions) {
            if (fn.id !== only && fn.context !== only) continue;
            const owner = { context: fn.context, functionId: fn.id };
            const replaceCondition = (expression: Expr, kind: ConditionKind, value: boolean): void => {
                if (expression.k === 'bool' && expression.value === value) return;
                found.push({ ...owner, site: expression.at, kind, value });
            };
            const visit = (expression: Expr, parentOp?: LogicalOperator): void => {
                const op = logicalOperator(expression);
                // A child with the same operator continues the chain, even when parenthesized.
                if (parentOp && parentOp !== op) {
                    replaceCondition(expression, parentOp === 'and' ? '&& operand' : '|| operand', parentOp === 'and');
                }
                if (expression.k === 'conditional' && !logicalOperator(expression.test)) {
                    replaceCondition(expression.test, 'ternary condition', true);
                    replaceCondition(expression.test, 'ternary condition', false);
                }
                if (expression.k === 'match') {
                    const type = facts.get(expression)?.type;
                    const subject = facts.get(expression.subject)?.type;
                    if (isNegatableMatch(type, subject)) {
                        for (const arm of expression.cases) {
                            for (const name of arm.names) {
                                const group =
                                    arm.names.length > 1
                                        ? {
                                              start: arm.names[0].at.start,
                                              namesEnd: arm.names.at(-1)!.at.end,
                                              remaining: arm.names
                                                  .filter((other) => other !== name)
                                                  .map((other) => other.name)
                                                  .join(' | '),
                                          }
                                        : undefined;
                                found.push({
                                    ...owner,
                                    site: name.at,
                                    kind: 'match arm',
                                    caseName: name.name,
                                    bodySite: arm.body.at,
                                    claimReason: arm.equivalentMutation?.reason,
                                    group,
                                });
                            }
                        }
                    }
                }
                for (const child of childExprs(expression)) visit(child, op);
            };
            visit(fn.expr);
        }
    }
    return found;
}

/** Langium reports one-based lines and columns. String indices and columns both count UTF-16 code units. */
export function applyMutation(sources: readonly SourceFile[], mutation: ModelMutation) {
    const index = sources.findIndex((source) => source.path === mutation.site.file);
    const source = sources[index];
    if (!source) throw new Error(`Source of mutation not found: ${mutation.site.file}`);
    const lines = [0, ...Array.from(source.text.matchAll(/\r\n|\r|\n/g), (match) => match.index + match[0].length)];
    const offset = ({ line, column }: Site['start']): number => lines[line - 1] + column - 1;
    const replacementSite = mutation.kind === 'match arm' ? mutation.bodySite : mutation.site;
    let start = offset(replacementSite.start);
    const end = offset(replacementSite.end);
    const body = source.text.slice(start, end);
    let after = mutation.kind === 'match arm' ? `!(${body})` : `(${mutation.value})`;
    if (mutation.kind === 'match arm' && mutation.group) {
        const { remaining, namesEnd } = mutation.group;
        const separator = source.text.slice(offset(namesEnd), start);
        start = offset(mutation.group.start);
        after = `${remaining}${separator}${body}, ${mutation.caseName}${separator}${after}`;
    }
    const before = source.text.slice(start, end);
    const changed = { ...source, text: source.text.slice(0, start) + after + source.text.slice(end) };
    return { sources: sources.with(index, changed), before, after, changed };
}
