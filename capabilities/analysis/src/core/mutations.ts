import type { Position, SourceFile } from '@domaintrail/kernel';
import {
    canonicalTemporal,
    childExprs,
    isNegatableMatch,
    isTemporal,
    type Expr,
    type ExpressionFact,
    type Site,
    type SourceModel,
} from '@domaintrail/modeling';

type ConditionKind = '&& operand' | '|| operand' | 'ternary condition' | 'first condition';
type LogicalOperator = 'and' | 'or';
type Conditional = Extract<Expr, { k: 'conditional' }>;
type BoundaryOperator = '<' | '<=' | '>' | '>=';

const toggledBoundary: Partial<Record<Extract<Expr, { k: 'binary' }>['op'], BoundaryOperator>> = {
    '<': '<=',
    '<=': '<',
    '>': '>=',
    '>=': '>',
};

export type ModelMutation = { readonly context: string; readonly functionId: string; readonly site: Site } & (
    | { readonly kind: ConditionKind; readonly value: boolean }
    | { readonly kind: 'comparison boundary'; readonly replacement: BoundaryOperator }
    | { readonly kind: 'first branch swap'; readonly nextSite: Site }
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

function literalKey(value: Expr, subject: Expr, facts: ReadonlyMap<Expr, ExpressionFact>): string | undefined {
    switch (value.k) {
        case 'bool':
            return `bool:${value.value}`;
        case 'int': {
            const written = String(value.negative ? -value.value : value.value);
            return /^-?\d+$/.test(written) ? `number:${written}` : undefined;
        }
        case 'decimal': {
            const [whole, fraction] = value.value.split('.');
            const digits = whole.replace(/^0+(?=\d)/, '');
            const decimals = fraction.replace(/0+$/, '');
            const magnitude = decimals ? `${digits}.${decimals}` : digits;
            return `number:${value.negative && magnitude !== '0' ? '-' : ''}${magnitude}`;
        }
        case 'string': {
            const type = facts.get(subject)?.type;
            const scalar = type?.k === 'opt' ? type.inner : type;
            const primitive = scalar?.k === 'prim' ? scalar.name : scalar?.k === 'dp' || scalar?.k === 'id' ? scalar.decl.base : undefined;
            const text = isTemporal(primitive) ? canonicalTemporal(primitive, value.value) : value.value;
            return text === undefined ? undefined : `string:${text}`;
        }
        default: {
            const symbol = facts.get(value)?.symbol;
            return symbol?.kind === 'enumValue' ? `enum:${symbol.name}` : undefined;
        }
    }
}

function equalityCases(branch: Conditional, facts: ReadonlyMap<Expr, ExpressionFact>): { subject: string; value: string }[] {
    const keys = branch.firstBranch?.equalityOperands;
    if (!keys) return [];
    const { test } = branch;
    if (test.k === 'not' && test.operand.k === 'exists') {
        const subject = keys[0] ?? keys[1];
        return subject === null ? [] : [{ subject, value: 'null' }];
    }
    if (test.k !== 'binary' || test.op !== '==') return [];
    const operands = [test.left, test.right];
    return keys.flatMap((subject, i) => {
        const value = literalKey(operands[1 - i], operands[i], facts);
        return subject === null || value === undefined ? [] : [{ subject, value }];
    });
}

function canSwap(branch: Conditional, next: Conditional, facts: ReadonlyMap<Expr, ExpressionFact>): boolean {
    if (branch.firstBranch?.resultText === next.firstBranch?.resultText) return false;
    const earlier = equalityCases(branch, facts);
    const later = equalityCases(next, facts);
    return !earlier.some((a) => later.some((b) => a.subject === b.subject && a.value !== b.value));
}

/** Find mutation candidates and count untried enum-valued match arms by function. */
export function findMutations(model: SourceModel, facts: ReadonlyMap<Expr, ExpressionFact>, selected: ReadonlySet<string>) {
    const mutations: ModelMutation[] = [];
    const untriedEnumArms = new Map<string, number>();
    for (const fragment of model.fragments) {
        for (const fn of fragment.functions) {
            if (!selected.has(fn.id)) continue;
            const owner = { context: fn.context, functionId: fn.id };
            let enumArms = 0;
            const replaceCondition = (expression: Expr, kind: ConditionKind, value: boolean): void => {
                if (expression.k === 'bool' && expression.value === value) return;
                mutations.push({ ...owner, site: expression.at, kind, value });
            };
            const visit = (expression: Expr, parent?: Expr): void => {
                const op = logicalOperator(expression);
                const parentOp = parent && logicalOperator(parent);
                // A child with the same operator continues the chain, even when parenthesized.
                if (parentOp && parentOp !== op) {
                    replaceCondition(expression, parentOp === 'and' ? '&& operand' : '|| operand', parentOp === 'and');
                }
                if (expression.k === 'binary') {
                    const replacement = toggledBoundary[expression.op];
                    // A direct ternary comparison often selects one of its operands, which agree at the limit.
                    const ternaryTest = parent?.k === 'conditional' && !parent.firstBranch && parent.test === expression;
                    if (replacement && !ternaryTest) {
                        mutations.push({ ...owner, site: expression.opAt, kind: 'comparison boundary', replacement });
                    }
                }
                if (expression.k === 'conditional') {
                    const branch = expression.firstBranch;
                    if (!logicalOperator(expression.test)) {
                        const kind = branch ? 'first condition' : 'ternary condition';
                        replaceCondition(expression.test, kind, true);
                        replaceCondition(expression.test, kind, false);
                    }
                    const next = expression.ifFalse;
                    if (branch?.hasNext && next.k === 'conditional' && next.firstBranch && canSwap(expression, next, facts)) {
                        mutations.push({ ...owner, kind: 'first branch swap', site: branch.at, nextSite: next.firstBranch.at });
                    }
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
                                mutations.push({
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
                    for (const { names, body } of expression.cases) {
                        if (body.k !== 'match' && body.k !== 'conditional' && facts.get(body)?.type?.k === 'enum') {
                            enumArms += names.length;
                        }
                    }
                }
                for (const child of childExprs(expression)) visit(child, expression);
            };
            visit(fn.expr);
            if (enumArms) untriedEnumArms.set(fn.id, enumArms);
        }
    }
    return { mutations, untriedEnumArms };
}

/** Langium reports one-based positions in UTF-16 code units. */
export function sourcePositions(text: string) {
    const lines = [0, ...Array.from(text.matchAll(/\r\n|\r|\n/g), (match) => match.index + match[0].length)];
    return {
        offset: ({ line, column }: Position): number => lines[line - 1] + column - 1,
        position: (offset: number): Position => {
            let low = 0;
            let high = lines.length;
            while (low + 1 < high) {
                const mid = Math.floor((low + high) / 2);
                if (lines[mid] <= offset) low = mid;
                else high = mid;
            }
            return { line: low + 1, column: offset - lines[low] + 1 };
        },
    };
}

/** Keep the source of copied text, including moved branches and duplicated match arm bodies. */
export function mutationEdit(text: string, mutation: ModelMutation, { offset } = sourcePositions(text)) {
    type Piece = string | { start: number; end: number };
    const copy = (start: number, end: number) => ({ start, end });
    const finish = (start: number, end: number, pieces: Piece[]) => {
        const ranges: { start: number; end: number; original: number; copied: boolean }[] = [];
        let after = '';
        for (const piece of pieces) {
            const value = typeof piece === 'string' ? piece : text.slice(piece.start, piece.end);
            if (!value) continue;
            ranges.push({
                start: after.length,
                end: after.length + value.length,
                original: typeof piece === 'string' ? start : piece.start,
                copied: typeof piece !== 'string',
            });
            after += value;
        }
        const originalOffset = (changed: number): number => {
            if (changed < start) return changed;
            const within = changed - start;
            if (within >= after.length) return end + within - after.length;
            const range = ranges.find(({ end }) => within < end)!;
            return range.original + (range.copied ? within - range.start : 0);
        };
        return { start, end, before: text.slice(start, end), after, originalOffset };
    };
    if (mutation.kind === 'first branch swap') {
        const start = offset(mutation.site.start);
        const end = offset(mutation.nextSite.end);
        const firstEnd = offset(mutation.site.end);
        const nextStart = offset(mutation.nextSite.start);
        return finish(start, end, [copy(nextStart, end), copy(firstEnd, nextStart), copy(start, firstEnd)]);
    }
    if (mutation.kind === 'comparison boundary') {
        return finish(offset(mutation.site.start), offset(mutation.site.end), [mutation.replacement]);
    }
    if (mutation.kind !== 'match arm') {
        return finish(offset(mutation.site.start), offset(mutation.site.end), [`(${mutation.value})`]);
    }
    const start = offset(mutation.bodySite.start);
    const end = offset(mutation.bodySite.end);
    const negated = ['!(', copy(start, end), ')'];
    if (!mutation.group) return finish(start, end, negated);

    const { remaining, namesEnd } = mutation.group;
    const separator = copy(offset(namesEnd), start);
    return finish(offset(mutation.group.start), end, [
        remaining,
        separator,
        copy(start, end),
        ', ',
        copy(offset(mutation.site.start), offset(mutation.site.end)),
        separator,
        ...negated,
    ]);
}

export function applyMutation(sources: readonly SourceFile[], mutation: ModelMutation) {
    const index = sources.findIndex((source) => source.path === mutation.site.file);
    const source = sources[index];
    if (!source) throw new Error(`Source of mutation not found: ${mutation.site.file}`);
    const { start, end, before, after } = mutationEdit(source.text, mutation);
    const changed = { ...source, text: source.text.slice(0, start) + after + source.text.slice(end) };
    return { sources: sources.with(index, changed), before, after, changed };
}
