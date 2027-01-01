// A bounded satisfiability check for the expression rules. Each branch holds only facts that must
// hold together. A surviving branch may describe more values than the DSL can actually produce.
export class ProofBudget {
    constructor(private remaining = 4096) {}

    spend(work = 1): void {
        if (work > this.remaining) {
            this.remaining = 0;
            throw new ProofLimit();
        }
        this.remaining -= work;
    }

    share<T>(count: number, run: (budget: ProofBudget) => T): T {
        const allotted = Math.floor(this.remaining / count);
        const portion = new ProofBudget(allotted);
        try {
            return run(portion);
        } finally {
            this.spend(allotted - portion.remaining);
        }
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
type Choice = { k: 'choice'; test: Formula; yes: Formula; no: Formula };
type Junction = { k: 'and' | 'or'; parts: readonly Formula[] };
export type Formula = boolean | Relation | Junction | Choice | { k: 'not'; inner: Formula };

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
export function choose(test: Formula, yes: Formula, no: Formula): Formula {
    if (typeof test === 'boolean') return test ? yes : no;
    if (yes === no) return yes;
    if (yes === true) return any(test, no);
    if (no === true) return any(not(test), yes);
    if (yes === false) return all(not(test), no);
    if (no === false) return all(test, yes);
    return { k: 'choice', test, yes, no };
}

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
type State = { domains: Map<number, Domain>; pairs: Map<string, Pair>; writes: number };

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
    state.writes++;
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
    state.writes++;
    return pairConflict(pair, state, budget);
}

interface Split extends Condition {
    formula: Choice | Junction;
}

const condition = (formula: Formula, holds: boolean, reason?: string): Condition => ({ formula, holds, reason });

function settle(conditions: readonly Condition[], state: State, splits: Split[], budget: ProofBudget): readonly string[] | undefined {
    function assert({ formula, holds, reason }: Condition): readonly string[] | undefined {
        budget.spend();
        if (typeof formula === 'boolean') return formula === holds ? undefined : reason ? [reason] : [];
        if (formula.k === 'relation') return assertRelation(state, formula, holds, reason ?? formula.reason, budget);
        if (formula.k === 'not') return assert(condition(formula.inner, !holds, reason));
        if (formula.k === 'choice' || (formula.k === 'and') !== holds) {
            splits.push({ formula, holds, reason });
            return undefined;
        }
        for (const part of formula.parts) {
            const conflict = assert(condition(part, holds, reason));
            if (conflict) return conflict;
        }
        return undefined;
    }
    for (const item of conditions) {
        const conflict = assert(item);
        if (conflict) return conflict;
    }
    return undefined;
}

function alternatives({ formula, holds, reason }: Split): Condition[][] {
    if (formula.k === 'choice') {
        return [
            [condition(formula.test, true, reason), condition(formula.yes, holds, reason)],
            [condition(formula.test, false, reason), condition(formula.no, holds, reason)],
        ];
    }
    return formula.parts.map((part) => [condition(part, holds, reason)]);
}

/** Find independent conjunctions, including links through asserted pairs and shifted Int terms. */
function components(splits: readonly Split[], state: State, budget: ProofBudget): Split[][] {
    if (splits.length <= 1) return [[...splits]];
    const parent = new Map<number, number>();
    const root = (id: number): number => {
        let current = id;
        while (parent.has(current)) {
            budget.spend();
            current = parent.get(current)!;
        }
        if (current !== id) parent.set(id, current);
        return current;
    };
    const join = (a: number, b: number) => {
        const left = root(a);
        const right = root(b);
        if (left !== right) parent.set(Math.max(left, right), Math.min(left, right));
    };
    const term = (owner: number, value: Term) => {
        if (value.constant !== undefined) return;
        join(owner, value.id);
        if (value.shift) join(owner, value.shift.base.id);
    };
    const seen = new Map<Formula, number>();
    function link(owner: number, formula: Formula): void {
        budget.spend();
        if (typeof formula === 'boolean') return;
        const other = seen.get(formula);
        if (other !== undefined) {
            join(owner, other);
            return;
        }
        seen.set(formula, owner);
        if (formula.k === 'relation') {
            term(owner, formula.left);
            term(owner, formula.right);
        } else if (formula.k === 'not') link(owner, formula.inner);
        else if (formula.k === 'choice') {
            link(owner, formula.test);
            link(owner, formula.yes);
            link(owner, formula.no);
        } else for (const part of formula.parts) link(owner, part);
    }
    for (const { left, right } of state.pairs.values()) {
        budget.spend();
        term(left.id, right);
        if (left.shift) join(left.id, left.shift.base.id);
    }
    const groups = new Map<number, Split[]>();
    splits.forEach(({ formula }, i) => link(-i - 1, formula));
    splits.forEach((split, i) => {
        const key = root(-i - 1);
        const group = groups.get(key);
        if (group) group.push(split);
        else groups.set(key, [split]);
    });
    return [...groups.values()];
}

interface Branch {
    state: State;
    splits: Split[];
}

function probe(split: Split, state: State, budget: ProofBudget) {
    const survivors: Branch[] = [];
    const reasons = new Set<string>();
    for (const tests of alternatives(split)) {
        budget.spend(1 + state.domains.size + state.pairs.size);
        const fork = { domains: new Map(state.domains), pairs: new Map(state.pairs), writes: state.writes };
        const splits: Split[] = [];
        const conflict = settle(tests, fork, splits, budget);
        if (conflict) {
            for (const reason of conflict) reasons.add(reason);
        } else {
            if (!splits.length && fork.writes === state.writes) return { survivors: [{ state, splits }], reasons: new Set<string>() };
            survivors.push({ state: fork, splits });
        }
    }
    return { survivors, reasons };
}

const MAX_SPLIT_DEPTH = 128;

function search(pending: Split[], state: State, budget: ProofBudget, depth = 0): readonly string[] | undefined {
    if (!pending.length) return undefined;
    if (depth >= MAX_SPLIT_DEPTH) throw new ProofLimit();
    const groups = components(pending, state, budget);
    if (groups.length > 1) {
        let exhausted = false;
        for (const [i, group] of groups.entries()) {
            try {
                const conflict = budget.share(groups.length - i, (portion) => search(group, state, portion, depth + 1));
                if (conflict) return conflict;
            } catch (error) {
                if (!(error instanceof ProofLimit)) throw error;
                exhausted = true;
            }
        }
        if (exhausted) throw new ProofLimit();
        return undefined;
    }

    // Probe every choice against the settled facts. Propagate a forced choice before making a split.
    let split: ReturnType<typeof probe> | undefined;
    let index = 0;
    for (const [i, item] of pending.entries()) {
        const result = probe(item, state, budget);
        if (!result.survivors.length) return [...result.reasons];
        const forced = result.survivors.length === 1;
        if (!split || forced) {
            split = result;
            index = i;
        }
        if (forced) break;
    }
    const rest = [...pending.slice(0, index), ...pending.slice(index + 1)];
    const { survivors, reasons } = split!;
    for (const branch of survivors) {
        const conflict = search([...branch.splits, ...rest], branch.state, budget, depth + 1);
        if (!conflict) return undefined;
        for (const reason of conflict) reasons.add(reason);
    }
    return [...reasons];
}

/** Returns the causes of a contradiction, or undefined when a satisfying assignment has not been ruled out. */
export function contradiction(conditions: readonly Condition[], budget: ProofBudget): readonly string[] | undefined {
    const state: State = { domains: new Map(), pairs: new Map(), writes: 0 };
    const pending: Split[] = [];
    return settle(conditions, state, pending, budget) ?? search(pending, state, budget);
}
