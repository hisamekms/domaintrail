// A bounded satisfiability check for the expression rules. Each branch holds only facts that must
// hold together. A surviving branch may describe more values than the DSL can actually produce.
export class ProofBudget {
    constructor(private remaining = 4096) {}

    spend(): void {
        if (--this.remaining < 0) throw new ProofLimit();
    }
}

export class ProofLimit extends Error {}

// Numeric constants are exact. Only values with a known step round open bounds.
export const UNIT = 10n ** 60n;
export type Scalar = bigint | string | boolean;
export interface Term {
    id: number;
    constant?: Scalar;
    integer?: boolean;
    step?: bigint;
    finite?: readonly Scalar[];
    shift?: { base: Term; offset: bigint };
}

export const LESS = 1;
export const EQUAL = 2;
export const GREATER = 4;
export const ORDER = LESS | EQUAL | GREATER;

type Relation = { k: 'relation'; left: Term; right: Term; mask: number; reason: string };
export type Formula = boolean | Relation | { k: 'and' | 'or'; parts: readonly Formula[] } | { k: 'not'; inner: Formula };

export interface Condition {
    formula: Formula;
    holds: boolean;
    reason?: string;
    branch?: { test: string; earlier: boolean };
}

export function all(...parts: Formula[]): Formula {
    if (parts.includes(false)) return false;
    const tests = parts.filter((part) => part !== true);
    return tests.length > 1 ? { k: 'and', parts: tests } : (tests[0] ?? true);
}

export function any(...parts: Formula[]): Formula {
    if (parts.includes(true)) return true;
    const tests = parts.filter((part) => part !== false);
    return tests.length > 1 ? { k: 'or', parts: tests } : (tests[0] ?? false);
}
export const not = (inner: Formula): Formula => (typeof inner === 'boolean' ? !inner : { k: 'not', inner });
export const choose = (test: Formula, yes: Formula, no: Formula): Formula => any(all(test, yes), all(not(test), no));

interface Bound {
    point: bigint;
    open: boolean;
}

type Domain = {
    lower?: Bound;
    upper?: Bound;
    excluded: ReadonlySet<Scalar>;
    values?: readonly Scalar[];
    reasons: readonly string[];
};
type Pair = { left: Term; right: Term; mask: number; reasons: readonly string[] };
type State = { domains: Map<number, Domain>; pairs: Map<string, Pair> };

const reverse = (mask: number): number => ((mask & LESS) << 2) | (mask & EQUAL) | ((mask & GREATER) >> 2);
const order = (left: Scalar, right: Scalar): number => (left === right ? EQUAL : left < right ? LESS : GREATER);

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER) * UNIT;
function shiftBound(term: Term, point: bigint): [Term, bigint] {
    const shift = term.shift;
    if (!shift) return [term, point];
    const cut = point - shift.offset;
    // Generated Int arithmetic uses binary64. Around a safe cut and a safe result, the two adjacent
    // integers decide the comparison exactly. Outside that region keep the computed term opaque.
    const safe = (n: bigint) => n > -MAX_SAFE && n < MAX_SAFE;
    return safe(cut) && safe(point) ? [shift.base, cut] : [term, point];
}

const floor = (x: bigint, step: bigint) => (x < 0n && x % step !== 0n ? x / step - 1n : x / step) * step;
const ceil = (x: bigint, step: bigint) => -floor(-x, step);

function restrict(state: State, term: Term, point: Scalar, mask: number, reason: string): readonly string[] | undefined {
    if (typeof point === 'bigint') [term, point] = shiftBound(term, point);
    if (term.constant !== undefined) return mask & order(term.constant, point) ? undefined : [reason];
    const previous = state.domains.get(term.id);
    const step = term.step;
    const reasons = [...(previous?.reasons ?? []), reason];
    let values = previous?.values ?? term.finite;
    let lower = previous?.lower;
    let upper = previous?.upper;
    let excluded = previous?.excluded ?? new Set<Scalar>();

    if (values) {
        values = values.filter((v) => mask & order(v, point));
        if (!values.length) return reasons;
    } else if (mask === (LESS | GREATER)) {
        excluded = new Set([...excluded, point]);
    } else if (typeof point === 'bigint') {
        const open = !(mask & EQUAL);
        if (!(mask & LESS)) {
            const bound = step ? { point: open ? floor(point, step) + step : ceil(point, step), open: false } : { point, open };
            if (!lower || bound.point > lower.point || (bound.point === lower.point && bound.open)) lower = bound;
        }
        if (!(mask & GREATER)) {
            const bound = step ? { point: open ? ceil(point, step) - step : floor(point, step), open: false } : { point, open };
            if (!upper || bound.point < upper.point || (bound.point === upper.point && bound.open)) upper = bound;
        }
    } else if (mask === EQUAL) {
        if (excluded.has(point)) return reasons;
        values = [point];
    }
    if (lower && upper) {
        if (lower.point > upper.point) return reasons;
        if (lower.point === upper.point && (lower.open || upper.open || excluded.has(lower.point))) return reasons;
        if (step) {
            // At most the number of exclusions can be removed from a bounded interval.
            let first = lower.point;
            while (first <= upper.point && excluded.has(first)) first += step;
            if (first > upper.point) return reasons;
        }
    }
    state.domains.set(term.id, { lower, upper, excluded, values, reasons });
    return undefined;
}

function possibleOrders(pair: Pair, state: State, budget: ProofBudget): number {
    const [left, right] = [state.domains.get(pair.left.id), state.domains.get(pair.right.id)];
    const a = left?.values ?? pair.left.finite;
    const b = right?.values ?? pair.right.finite;
    if (a && b) {
        let possible = 0;
        for (const x of a)
            for (const y of b) {
                budget.spend();
                possible |= order(x, y);
                if (possible & pair.mask) return possible;
            }
        return possible;
    }
    const strictlyAbove = (lower: Bound | undefined, upper: Bound | undefined): boolean =>
        !!lower && !!upper && (lower.point > upper.point || (lower.point === upper.point && (lower.open || upper.open)));
    if (strictlyAbove(left?.lower, right?.upper)) return GREATER;
    if (strictlyAbove(right?.lower, left?.upper)) return LESS;
    return ORDER;
}

function pairConflict(pair: Pair, state: State, budget: ProofBudget): readonly string[] | undefined {
    if (possibleOrders(pair, state, budget) & pair.mask) return undefined;
    return [...pair.reasons, ...(state.domains.get(pair.left.id)?.reasons ?? []), ...(state.domains.get(pair.right.id)?.reasons ?? [])];
}

function assertRelation(
    state: State,
    { left, right, mask: accepted }: Relation,
    holds: boolean,
    reason: string,
    budget: ProofBudget,
): readonly string[] | undefined {
    const mask = holds ? accepted : ORDER ^ accepted;
    if (left.id === right.id) return mask & EQUAL ? undefined : [reason];
    if (right.constant !== undefined || left.constant !== undefined) {
        const term = right.constant !== undefined ? left : right;
        const point = right.constant ?? left.constant!;
        const conflict = restrict(state, term, point, right.constant !== undefined ? mask : reverse(mask), reason);
        if (conflict) return conflict;
        const id = typeof point === 'bigint' ? shiftBound(term, point)[0].id : term.id;
        for (const pair of state.pairs.values()) {
            budget.spend();
            if (pair.left.id !== id && pair.right.id !== id) continue;
            const conflict = pairConflict(pair, state, budget);
            if (conflict) return conflict;
        }
        return undefined;
    }
    const forward = left.id < right.id;
    const [a, b] = forward ? [left, right] : [right, left];
    const key = `${a.id}:${b.id}`;
    const previous = state.pairs.get(key);
    const remaining = (forward ? mask : reverse(mask)) & (previous?.mask ?? ORDER);
    const reasons = [...(previous?.reasons ?? []), reason];
    if (!remaining) return reasons;
    const pair = { left: a, right: b, mask: remaining, reasons };
    state.pairs.set(key, pair);
    return pairConflict(pair, state, budget);
}

interface Pending {
    condition: Condition;
    next: Pending | undefined;
}

function prepend(conditions: readonly Condition[], tail?: Pending): Pending | undefined {
    let result = tail;
    for (let i = conditions.length - 1; i >= 0; i--) result = { condition: conditions[i]!, next: result };
    return result;
}

/** Returns the causes of a contradiction, or undefined when a satisfying assignment has not been ruled out. */
export function contradiction(conditions: readonly Condition[], budget: ProofBudget): readonly string[] | undefined {
    function search(pending: Pending | undefined, state: State): readonly string[] | undefined {
        while (pending) {
            budget.spend();
            const { formula, holds, reason } = pending.condition;
            pending = pending.next;
            if (typeof formula === 'boolean') {
                if (formula !== holds) return reason ? [reason] : [];
            } else if (formula.k === 'relation') {
                const conflict = assertRelation(state, formula, holds, reason ?? formula.reason, budget);
                if (conflict) return conflict;
            } else if (formula.k === 'not') {
                pending = { condition: { formula: formula.inner, holds: !holds, reason }, next: pending };
            } else if ((formula.k === 'and') === holds) {
                pending = prepend(
                    formula.parts.map((part) => ({ formula: part, holds, reason })),
                    pending,
                );
            } else {
                const reasons = new Set<string>();
                for (const part of formula.parts) {
                    const fork = { domains: new Map(state.domains), pairs: new Map(state.pairs) };
                    const conflict = search({ condition: { formula: part, holds, reason }, next: pending }, fork);
                    if (!conflict) return undefined;
                    for (const cause of conflict) reasons.add(cause);
                }
                return [...reasons];
            }
        }
        return undefined;
    }
    return search(prepend(conditions), { domains: new Map(), pairs: new Map() });
}
