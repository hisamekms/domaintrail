import { contradiction, EQUAL, GREATER, LESS, ProofBudget, UNIT, type Condition, type Formula, type Scalar, type Term } from './condition-proof.js';
import type { InputValue } from './expression-proof.js';
import { basePrimitive, scaleOf, type Ty } from '../types.js';

export interface WitnessInput extends InputValue {
    label: string;
}

const safeInteger = BigInt(Number.MAX_SAFE_INTEGER) * UNIT;
const EMPTY_LIST = Symbol('empty list');
type Candidate = Scalar | typeof EMPTY_LIST;

function read(term: Term, inputs: ReadonlyMap<number, Candidate>): Candidate | undefined {
    if (term.lengthOf) {
        const collection = read(term.lengthOf, inputs);
        if (collection === EMPTY_LIST) return 0n;
        if (typeof collection === 'string' && collection.length <= 4096) return BigInt(Array.from(collection).length) * UNIT;
        return undefined;
    }
    if (!term.shift) return term.constant ?? inputs.get(term.id);
    const base = read(term.shift.base, inputs);
    if (typeof base !== 'bigint') return undefined;
    const result = base + term.shift.offset;
    return result >= -safeInteger && result <= safeInteger ? result : undefined;
}

function evaluate(formula: Formula, inputs: ReadonlyMap<number, Candidate>, budget: ProofBudget): boolean | undefined {
    budget.spend();
    if (typeof formula === 'boolean') return formula;
    switch (formula.k) {
        case 'relation': {
            const a = read(formula.left, inputs);
            const b = read(formula.right, inputs);
            if (a === undefined || b === undefined || typeof a !== typeof b) return undefined;
            if (a === EMPTY_LIST || b === EMPTY_LIST) return a === b ? !!(formula.mask & EQUAL) : undefined;
            return !!(formula.mask & (a === b ? EQUAL : a < b ? LESS : GREATER));
        }
        case 'not': {
            const value = evaluate(formula.inner, inputs, budget);
            return value === undefined ? undefined : !value;
        }
        case 'choice': {
            const test = evaluate(formula.test, inputs, budget);
            return test === undefined ? undefined : evaluate(test ? formula.yes : formula.no, inputs, budget);
        }
        case 'and':
        case 'or': {
            const stop = formula.k === 'or';
            let unknown = false;
            for (const part of formula.parts) {
                const value = evaluate(part, inputs, budget);
                if (value === stop) return stop;
                unknown ||= value === undefined;
            }
            return unknown ? undefined : !stop;
        }
    }
}

function visitTerms(conditions: readonly Condition[], budget: ProofBudget, visitPair: (term: Term, other: Term) => void): void {
    function visit(formula: Formula): void {
        budget.spend();
        if (typeof formula === 'boolean') return;
        switch (formula.k) {
            case 'relation':
                visitPair(formula.left, formula.right);
                visitPair(formula.right, formula.left);
                break;
            case 'not':
                visit(formula.inner);
                break;
            case 'choice':
                visit(formula.test);
                visit(formula.yes);
                visit(formula.no);
                break;
            default:
                formula.parts.forEach(visit);
        }
    }
    for (const { formula } of conditions) visit(formula);
}

function termsIn(conditions: readonly Condition[], budget: ProofBudget) {
    const hints = new Map<number, Set<Scalar>>();
    const shared = new Set<number>();
    const constants = new Set<Scalar>();
    let fractionalDigits = 0;
    visitTerms(conditions, budget, (term, other) => {
        if (term.constant !== undefined) return;
        const id = term.shift?.base.id ?? term.id;
        const point = other.constant;
        if (point === undefined) shared.add(id);
        else {
            fractionalDigits = Math.max(fractionalDigits, other.fractionalDigits ?? 0);
            const points = hints.get(id) ?? new Set();
            points.add(typeof point === 'bigint' ? point - (term.shift?.offset ?? 0n) : point);
            hints.set(id, points);
            constants.add(point);
        }
    });
    return { hints, shared, constants, fractionalDigits };
}

function candidates(term: Term, type: Ty, hints: Iterable<Scalar>, fractionalDigits: number): Scalar[] {
    if (term.finite) return [...term.finite];
    switch (basePrimitive(type)) {
        case 'Int':
        case 'Decimal': {
            const int = basePrimitive(type) === 'Int';
            const scale = scaleOf(type);
            const digits = scale ?? Math.min(60, fractionalDigits + 1);
            const step = digits >= 0 && digits <= 60 ? 10n ** BigInt(60 - digits) : UNIT;
            const numbers = [...hints].filter((hint): hint is bigint => typeof hint === 'bigint');
            const boundaries = numbers.flatMap((point) => {
                const boundary = scale === undefined ? point : (point / step) * step;
                return [boundary, boundary - step, boundary + step];
            });
            return [...new Set([0n, ...boundaries, UNIT, -UNIT])].filter((value) => !int || (value >= -safeInteger && value <= safeInteger));
        }
        case 'String':
            return [...new Set(['', ...[...hints].filter((hint): hint is string => typeof hint === 'string'), 'a'])];
        case 'UUID':
            return ['00000000-0000-4000-8000-000000000000', '00000000-0000-4000-8000-000000000001'];
        case 'Date':
            return ['2000-01-01'];
        case 'Time':
            return ['00:00:00'];
        case 'Timestamp':
            return ['2000-01-01T00:00:00.000Z'];
        case 'YearMonth':
            return ['2000-01'];
        case 'DateTime':
            return ['2000-01-01T00:00:00'];
        case 'ZonedDateTime':
            return ['2000-01-01T00:00:00+00:00[UTC]'];
        case 'TimeZone':
            return ['UTC'];
        default:
            return [];
    }
}

function show(value: Candidate | undefined, type: Ty): string {
    if (value === undefined) return 'null';
    if (value === EMPTY_LIST) return '[]';
    if (typeof value !== 'bigint') return JSON.stringify(value);
    const whole = (value < 0 ? -value : value) / UNIT;
    const fraction = ((value < 0 ? -value : value) % UNIT).toString().padStart(60, '0').replace(/0+$/, '');
    const decimal = `${value < 0 ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
    return basePrimitive(type) === 'Decimal' ? JSON.stringify(decimal) : decimal;
}

interface Step {
    base: Ty;
    term: Term;
    optional?: Term;
    fields?: Map<string, Step>;
    options: readonly Candidate[];
    /** The next index after this value and all of its fields. */
    end: number;
}

interface WitnessSearch {
    /** Comparisons that suggest candidates but need not hold for the witness. */
    boundaries: readonly Condition[];
    accept: (refute: (conditions: readonly Condition[]) => readonly string[] | undefined) => boolean;
}

/** Try concrete inputs around the written boundaries, then evaluate every requested condition with those values. */
export function commandWitness(fields: readonly WitnessInput[], conditions: readonly Condition[], budget = new ProofBudget(), searchOptions?: WitnessSearch) {
    const { hints, shared, constants, fractionalDigits } = termsIn([...conditions, ...(searchOptions?.boundaries ?? [])], budget);
    const bindings = new Map<number, Candidate>();
    const inputs: Step[] = [];
    function plan({ value, type, fields, allowsEmptyList }: InputValue): Step | undefined {
        budget.spend();
        const optional = value.k === 'choice' && typeof value.test !== 'boolean' && value.test.k === 'relation' ? value.test.left : undefined;
        const raw = value.k === 'choice' ? value.yes : value;
        const base = type.k === 'opt' ? type.inner : type;
        if (raw.k !== 'term') return undefined;
        const nearby = hints.get(raw.id) ?? [];
        const options: Candidate[] =
            base.k === 'list' && allowsEmptyList
                ? [EMPTY_LIST]
                : candidates(raw.term, base, shared.has(raw.id) ? new Set([...nearby, ...constants]) : nearby, fractionalDigits);
        const step: Step = { term: raw.term, optional, base, options, end: 0 };
        inputs.push(step);
        if (fields) {
            const members = new Map<string, Step>();
            for (const [name, field] of fields) {
                const member = plan(field);
                if (!member) return undefined;
                members.set(name, member);
            }
            step.fields = members;
        }
        step.end = inputs.length;
        return step;
    }
    const roots: [string, Step][] = [];
    for (const field of fields) {
        const root = plan(field);
        if (!root) return undefined;
        roots.push([field.label, root]);
    }

    function refute(tests: readonly Condition[]): readonly string[] | undefined {
        let undecided = false;
        for (const { formula, holds, reason } of tests) {
            const result = evaluate(formula, bindings, budget);
            if (result !== undefined && result !== holds) return reason === undefined ? [] : [reason];
            undecided ||= result === undefined;
        }
        if (!undecided) return undefined;

        // Only witness inputs are fixed. Terms of the command whose acceptance is in question stay free.
        const fixed = new Map<number, Condition>();
        visitTerms(tests, budget, (term) => {
            if (term.constant !== undefined || fixed.has(term.id)) return;
            const value = read(term, bindings);
            if (value === undefined || value === EMPTY_LIST) return;
            const formula = { k: 'relation' as const, left: term, right: { id: -term.id, constant: value }, mask: EQUAL, reason: 'the witnessed value' };
            fixed.set(term.id, { formula, holds: true });
        });
        return contradiction([...fixed.values(), ...tests], budget);
    }

    function search(index: number): boolean {
        budget.spend();
        let complete = true;
        for (const { formula, holds } of conditions) {
            const result = evaluate(formula, bindings, budget);
            if (result !== undefined && result !== holds) return false;
            complete &&= result !== undefined;
        }
        const input = inputs[index];
        if (!input) return complete && (!searchOptions || searchOptions.accept(refute));
        const { term, optional, fields, options, end } = input;
        if (optional) {
            bindings.set(optional.id, false);
            if (search(end)) return true;
            bindings.set(optional.id, true);
        }
        if (fields) {
            if (search(index + 1)) return true;
        } else {
            for (const scalar of options) {
                bindings.set(term.id, scalar);
                if (search(index + 1)) return true;
            }
        }
        if (optional) bindings.delete(optional.id);
        bindings.delete(term.id);
        return false;
    }

    if (!search(0)) return undefined;
    return {
        describe: (visible: readonly Condition[]): string[] => {
            const used = new Set<number>();
            visitTerms(visible, new ProofBudget(), (term) => {
                for (let input: Term | undefined = term; input && !used.has(input.id); input = input.lengthOf ?? input.shift?.base) {
                    used.add(input.id);
                }
            });
            const example: string[] = [];
            function render(label: string, { term, base, optional, fields, end }: Step, index: number): void {
                const presentRead = optional && used.has(optional.id);
                if (optional && bindings.get(optional.id) === false) {
                    if (presentRead || inputs.slice(index, end).some(({ term, optional }) => used.has(term.id) || (optional && used.has(optional.id)))) {
                        example.push(`${label} = null`);
                    }
                } else if (fields) {
                    const before = example.length;
                    let child = index + 1;
                    for (const [name, field] of fields) {
                        render(`${label}.${name}`, field, child);
                        child = field.end;
                    }
                    if (presentRead && before === example.length) example.push(`${label} is present`);
                } else if (presentRead || used.has(term.id)) {
                    example.push(`${label} = ${show(bindings.get(term.id), base)}`);
                }
            }
            let index = 0;
            for (const [label, step] of roots) {
                render(label, step, index);
                index = step.end;
            }
            return example;
        },
        passes: (condition: Condition) => evaluate(condition.formula, bindings, budget) === condition.holds,
    };
}
