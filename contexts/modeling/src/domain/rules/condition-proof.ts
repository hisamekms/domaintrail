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
        return this.limit(Math.floor(this.remaining / count), run);
    }

    limit<T>(maximum: number, run: (budget: ProofBudget) => T): T {
        const allotted = Math.min(this.remaining, maximum);
        const portion = new ProofBudget(allotted);
        try {
            return run(portion);
        } finally {
            this.spend(allotted - portion.remaining);
        }
    }
}

export class ProofLimit extends Error {}

export function withinBudget<T>(run: () => T): T | undefined {
    try {
        return run();
    } catch (error) {
        if (!(error instanceof ProofLimit)) throw error;
        return undefined;
    }
}

/** Try removing each fact in turn within the explanation budget. */
export function minimize(context: readonly Condition[], candidates: readonly Condition[], budget: ProofBudget): Condition[] {
    let needed = [...candidates];
    for (let i = 0; i < needed.length;) {
        const rest = [...needed.slice(0, i), ...needed.slice(i + 1)];
        if (contradiction([...context, ...rest], budget)) needed = rest;
        else i++;
    }
    return needed;
}

// Numeric constants are exact. Only values with a known step round open bounds.
export const UNIT = 10n ** 60n;
export type Scalar = bigint | string | boolean;
export interface Term {
    id: number;
    constant?: Scalar;
    fractionalDigits?: number;
    integer?: boolean;
    step?: bigint;
    finite?: readonly Scalar[];
    shift?: { base: Term; offset: bigint };
    lengthOf?: Term;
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

/** Expand a conditional in the order used by the established invariant diagnostics. */
export const chooseInSourceOrder = (test: Formula, yes: Formula, no: Formula): Formula => any(all(test, yes), all(not(test), no));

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
type State = { domains: Map<number, Domain>; pairs: Map<string, Pair>; refinements: number };

const emptyState = (): State => ({ domains: new Map(), pairs: new Map(), refinements: 0 });
const forkState = (state: State): State => ({ domains: new Map(state.domains), pairs: new Map(state.pairs), refinements: state.refinements });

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
    const initialValues = previous?.values ?? term.finite;
    const initialExcluded = previous?.excluded ?? new Set<Scalar>();
    let values = initialValues;
    let lower = previous?.lower;
    let upper = previous?.upper;
    let excluded = initialExcluded;

    if (values) {
        const allowed = values.filter((v) => mask & order(v, point));
        if (!allowed.length) return reasons;
        if (allowed.length !== values.length) values = allowed;
    } else if (mask === (LESS | GREATER)) {
        if (!excluded.has(point)) excluded = new Set([...excluded, point]);
    } else if (typeof point === 'bigint') {
        const open = !(mask & EQUAL);
        if (!(mask & LESS)) {
            const bound = step ? { point: open ? floor(point, step) + step : ceil(point, step), open: false } : { point, open };
            if (!lower || bound.point > lower.point || (bound.point === lower.point && bound.open && !lower.open)) lower = bound;
        }
        if (!(mask & GREATER)) {
            const bound = step ? { point: open ? ceil(point, step) - step : floor(point, step), open: false } : { point, open };
            if (!upper || bound.point < upper.point || (bound.point === upper.point && bound.open && !upper.open)) upper = bound;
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
    if (lower !== previous?.lower || upper !== previous?.upper || excluded !== initialExcluded || values !== initialValues) state.refinements++;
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
    function bound(term: Term, domain: Domain | undefined, end: 'lower' | 'upper'): Bound | undefined {
        const direct = domain?.[end];
        if (!term.shift) return direct;
        const base = state.domains.get(term.shift.base.id)?.[end];
        if (!base) return direct;
        const point = base.point + term.shift.offset;
        // Binary64 addition is monotone and exact at safe integer endpoints.
        if (base.point < -MAX_SAFE || base.point > MAX_SAFE || point < -MAX_SAFE || point > MAX_SAFE) return direct;
        if (!direct || (end === 'lower' ? point > direct.point : point < direct.point)) return { point, open: false };
        return direct;
    }
    const separated = (lower: Bound | undefined, upper: Bound | undefined, side: number): number => {
        if (!lower || !upper || lower.point < upper.point) return ORDER;
        return lower.point === upper.point && !lower.open && !upper.open ? side | EQUAL : side;
    };
    const aTerm = pair.left;
    const bTerm = pair.right;
    let possible = separated(bound(aTerm, left, 'lower'), bound(bTerm, right, 'upper'), GREATER);
    possible &= separated(bound(bTerm, right, 'lower'), bound(aTerm, left, 'upper'), LESS);
    if ((aTerm.shift?.base ?? aTerm).id === (bTerm.shift?.base ?? bTerm).id) {
        // A shift can round back to its input, but it cannot move in the opposite direction.
        const difference = (aTerm.shift?.offset ?? 0n) - (bTerm.shift?.offset ?? 0n);
        possible &= difference === 0n ? EQUAL : EQUAL | (difference > 0n ? GREATER : LESS);
    }
    return possible;
}

function pairConflict(pair: Pair, state: State, budget: ProofBudget): readonly string[] | undefined {
    if (possibleOrders(pair, state, budget) & pair.mask) return undefined;
    return [
        ...pair.reasons,
        ...[pair.left, pair.right].flatMap((term) =>
            [term.id, ...(term.shift ? [term.shift.base.id] : [])].flatMap((id) => state.domains.get(id)?.reasons ?? []),
        ),
    ];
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
            if (pair.left.id !== id && pair.right.id !== id && pair.left.shift?.base.id !== id && pair.right.shift?.base.id !== id) continue;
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
    if (remaining !== (previous?.mask ?? ORDER)) state.refinements++;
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
    const size = new Map<number, number>();
    const root = (id: number): number => {
        const next = parent.get(id);
        if (next === undefined) return id;
        budget.spend();
        const representative = root(next);
        parent.set(id, representative);
        return representative;
    };
    const join = (a: number, b: number) => {
        const left = root(a);
        const right = root(b);
        if (left === right) return;
        const leftSize = size.get(left) ?? 1;
        const rightSize = size.get(right) ?? 1;
        const [representative, child] = leftSize >= rightSize ? [left, right] : [right, left];
        parent.set(child, representative);
        size.set(representative, leftSize + rightSize);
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
        const fork = forkState(state);
        const splits: Split[] = [];
        const conflict = settle(tests, fork, splits, budget);
        if (conflict) {
            for (const reason of conflict) reasons.add(reason);
        } else {
            // A surviving alternative may leave the abstract state and its pending choices unchanged.
            if (!splits.length && fork.refinements === state.refinements) return { survivors: [{ state, splits }], reasons: new Set<string>() };
            survivors.push({ state: fork, splits });
        }
    }
    return { survivors, reasons };
}

const MAX_SPLIT_DEPTH = 128;

function search(pending: Split[], state: State, budget: ProofBudget, depth = 0): readonly string[] | undefined {
    if (!pending.length) return undefined;
    const reasons = new Set<string>();
    let split: ReturnType<typeof probe> | undefined;
    let recheck: boolean;
    do {
        const remaining: Split[] = [];
        split = undefined;
        recheck = false;
        // Process forced alternatives in the same pass, including any choices they expose.
        for (const item of pending) {
            const result = probe(item, state, budget);
            if (result.survivors.length > 1) {
                split ??= result;
                remaining.push(item);
                continue;
            }
            for (const reason of result.reasons) reasons.add(reason);
            const forced = result.survivors[0];
            if (!forced) return [...reasons];
            // Earlier choices only need to be probed again if a later assertion changed their facts.
            if (split && forced.state.refinements !== state.refinements) recheck = true;
            state = forced.state;
            pending.push(...forced.splits);
        }
        pending = remaining;
    } while (recheck);
    if (!split) return undefined;

    const groups = components(pending, state, budget);
    if (groups.length > 1) {
        let exhausted = false;
        for (const [i, group] of groups.entries()) {
            try {
                const conflict = budget.share(groups.length - i, (portion) => search(group, state, portion, depth));
                if (conflict) return [...new Set([...reasons, ...conflict])];
            } catch (error) {
                if (!(error instanceof ProofLimit)) throw error;
                exhausted = true;
            }
        }
        if (exhausted) throw new ProofLimit();
        return undefined;
    }

    if (depth >= MAX_SPLIT_DEPTH) throw new ProofLimit();
    const rest = pending.slice(1);
    for (const reason of split.reasons) reasons.add(reason);
    for (const branch of split.survivors) {
        const conflict = search([...branch.splits, ...rest], branch.state, budget, depth + 1);
        if (!conflict) return undefined;
        for (const reason of conflict) reasons.add(reason);
    }
    return [...reasons];
}

/** Returns the causes of a contradiction, or undefined when a satisfying assignment has not been ruled out. */
export function contradiction(conditions: readonly Condition[], budget: ProofBudget): readonly string[] | undefined {
    const state = emptyState();
    const pending: Split[] = [];
    return settle(conditions, state, pending, budget) ?? search(pending, state, budget);
}

interface PendingCondition {
    condition: Condition;
    next: PendingCondition | undefined;
}

function prepend(conditions: readonly Condition[], tail?: PendingCondition): PendingCondition | undefined {
    let pending = tail;
    for (let i = conditions.length - 1; i >= 0; i--) pending = { condition: conditions[i]!, next: pending };
    return pending;
}

/** Reproduce the proof order that determines the established M061 message and site. */
export function contradictionInSourceOrder(conditions: readonly Condition[], budget: ProofBudget): readonly string[] | undefined {
    function search(pending: PendingCondition | undefined, state: State): readonly string[] | undefined {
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
                pending = { condition: condition(formula.inner, !holds, reason), next: pending };
            } else if (formula.k === 'choice') {
                const expanded = chooseInSourceOrder(formula.test, formula.yes, formula.no);
                pending = { condition: condition(expanded, holds, reason), next: pending };
            } else if ((formula.k === 'and') === holds) {
                pending = prepend(
                    formula.parts.map((part) => condition(part, holds, reason)),
                    pending,
                );
            } else {
                const reasons = new Set<string>();
                for (const part of formula.parts) {
                    const conflict = search({ condition: condition(part, holds, reason), next: pending }, forkState(state));
                    if (!conflict) return undefined;
                    for (const cause of conflict) reasons.add(cause);
                }
                return [...reasons];
            }
        }
        return undefined;
    }
    return search(prepend(conditions), emptyState());
}
