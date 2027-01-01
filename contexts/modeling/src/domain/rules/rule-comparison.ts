import {
    invariantsOf,
    kindsOf,
    primitiveInvariants,
    statesOf,
    type Declared,
    type DomainPrimitiveDecl,
    type Expr,
    type FieldDecl,
    type FunctionDecl,
    type InvariantDecl,
    type ParamDecl,
    type SourceModel,
} from '../source-model.js';
import { basePrimitive, memberType, scaleOf, type Ty } from '../types.js';
import { any, contradiction, EQUAL, GREATER, LESS, not, ProofBudget, ProofLimit, UNIT, type Formula, type Scalar, type Term } from './condition-proof.js';
import { ExpressionProof, holds, type Value } from './expression-proof.js';
import { childExprs, type ExpressionFact } from './expressions.js';

export type ComparisonValue = null | boolean | number | string | { decimal: string } | { enum: string };
export type ComparisonReason =
    | 'missing-expression'
    | 'invalid-snapshot'
    | 'changed-types'
    | 'missing-input'
    | 'unsupported-expression'
    | 'budget'
    | 'undecided';
export type RuleComparison =
    | { kind: 'same'; domain?: 'common-inputs' }
    | {
          kind: 'different';
          domain?: 'common-inputs';
          direction?: 'strengthened' | 'relaxed';
          example: { inputs: { name: string; value: ComparisonValue }[]; before: ComparisonValue; after: ComparisonValue };
      }
    | { kind: 'not-compared'; reason: ComparisonReason };

type Side = 'before' | 'after';
type Field = FieldDecl | ParamDecl;
type Scope = NonNullable<ExpressionFact['comparisonScope']>;
type Input = { key: string; name: string; type: Ty };
type Sample = Scalar | null;
type Binding = { input: Input; presence?: true };
type Domain = { before: Formula[]; after: Formula[] };
type Owner = { invariants: InvariantDecl[]; inherited?: InvariantDecl[]; alternativeInvariants?: boolean; primitive?: DomainPrimitiveDecl };

const RULE_WORK = 8192;
const REVIEW_WORK = 400_000;
const EXAMPLES = 128;
const MAX_CALLS = 5;
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const missing = (reason: ComparisonReason): RuleComparison => ({ kind: 'not-compared', reason });
const unsupported = () => new CannotCompare('unsupported-expression');

class CannotCompare extends Error {
    constructor(readonly reason: ComparisonReason) {
        super(reason);
    }
}

function isField(value: object): value is Field {
    return 'kind' in value && ['field', 'param', 'references', 'owns'].some((kind) => kind === value.kind);
}

function typeKey(type: Ty): string {
    if (type.k === 'opt') return `?${typeKey(type.inner)}`;
    if (type.k === 'list') return `[]${typeKey(type.elem)}`;
    if (type.k === 'prim') return `${type.name}:${type.scale ?? ''}`;
    if (type.k === 'dp' || type.k === 'id') return JSON.stringify([type.k, type.decl.id, type.decl.base, type.decl.scale]);
    if (type.k === 'enum') return JSON.stringify([type.k, type.decl.id, type.decl.values.map(({ name }) => name).sort(order)]);
    if (type.k === 'struct' || type.k === 'union' || type.k === 'tag') return `${type.k}:${type.decl.id}`;
    return type.k;
}

const underlying = (type: Ty) => (type.k === 'opt' ? type.inner : type);
const scalar = (type: Ty) => {
    const base = basePrimitive(underlying(type));
    return underlying(type).k === 'enum' || base === 'Int' || base === 'Decimal' || base === 'String' || base === 'Bool';
};

function parameterType(field: Field): string {
    const aggregate = field.type?.decl?.target;
    return aggregate?.kind === 'aggregate' ? `aggregate:${aggregate.id}` : typeKey(memberType(field));
}

function inputScopes(before: Scope | undefined, after: Scope | undefined, owners: ReadonlyMap<object, Owner>) {
    const parameters = (scope: Scope | undefined) => (scope?.parameters ?? []).filter(isField);
    const old = parameters(before);
    const next = parameters(after);
    const oldNames = new Set(old.map(({ name }) => name));
    const pairs = new Map<string, Field>();
    const byName = new Map(next.map((p) => [p.name, p]));
    const nameOnly = old.length === next.length && old.every((p, i) => !byName.has(p.name) || p.name === next[i]?.name);
    for (const [index, parameter] of old.entries()) {
        const positional = next[index];
        const counterpart = byName.get(parameter.name) ?? (nameOnly && positional && !oldNames.has(positional.name) ? positional : undefined);
        if (!counterpart) continue;
        if (parameterType(parameter) !== parameterType(counterpart)) throw new CannotCompare('changed-types');
        pairs.set(parameter.name, counterpart);
    }
    const make = (scope: Scope | undefined, params: Field[], side: Side) => {
        const fields = new Map<string, Input>();
        for (const item of (scope?.fields ?? []).filter(isField)) {
            fields.set(`field:${item.name}`, { key: `field:${item.name}`, name: item.name, type: memberType(item) });
        }
        for (const item of params) {
            const name = (side === 'before' ? pairs.get(item.name)?.name : item.name) ?? item.name;
            const key = side === 'before' && !pairs.has(item.name) ? `base-param:${name}` : `param:${name}`;
            fields.set(key, { key, name, type: memberType(item) });
        }
        const primitive = scope && owners.get(scope.owner)?.primitive;
        if (primitive?.base) {
            const type: Ty = { k: 'prim', name: primitive.base, scale: primitive.scale };
            fields.set('value', { key: 'value', name: 'value', type });
        }
        const parameter = (item: Declared) => {
            const name = side === 'before' ? pairs.get(item.name)?.name : item.name;
            return fields.get(name === undefined ? `base-param:${item.name}` : `param:${name}`);
        };
        return { fields, parameter, scope };
    };
    return { before: make(before, old, 'before'), after: make(after, next, 'after') };
}

function numericLiteral(expr: Extract<Expr, { k: 'int' | 'decimal' }>): bigint {
    const sign = expr.negative ? -1n : 1n;
    if (expr.k === 'int' && Number.isSafeInteger(expr.value)) return BigInt(expr.value) * UNIT * sign;
    if (expr.k === 'decimal' && expr.value.length <= 250) {
        const [whole, fraction = ''] = expr.value.split('.');
        if (fraction.length <= 60) return BigInt(whole + fraction.padEnd(60, '0')) * sign;
    }
    throw unsupported();
}

function decimalText(n: bigint): string {
    const digits = (n < 0n ? -n : n).toString().padStart(61, '0');
    const fraction = digits.slice(-60).replace(/0+$/, '');
    return `${n < 0n ? '-' : ''}${digits.slice(0, -60)}.${fraction || '0'}`;
}

function reported(value: Sample, type: Ty | undefined): ComparisonValue {
    if (typeof value === 'string' && type && underlying(type).k === 'enum') return { enum: value };
    if (typeof value !== 'bigint') return value;
    if (type && basePrimitive(underlying(type)) === 'Int') return Number(value / UNIT);
    return { decimal: decimalText(value) };
}

function decimalStep(point: bigint): bigint {
    let step = UNIT;
    while (point % step !== 0n) step /= 10n;
    return step;
}

function decimalCandidates(bounds: bigint[], scale: number | undefined): bigint[] {
    const step = scale === undefined ? 1n : 10n ** BigInt(60 - scale);
    const grid = bounds.map((point) => (point / step) * step);
    const places = new Map(grid.map((point) => [point, scale === undefined ? decimalStep(point) : step]));
    const sorted = [...places.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const between = sorted.slice(1).flatMap((right, index) => {
        const left = sorted[index]!;
        const leftStep = places.get(left)!;
        const rightStep = places.get(right)!;
        const place = leftStep < rightStep ? leftStep : rightStep;
        const midpoint = (precision: bigint) => ((left + right) / (2n * precision)) * precision;
        let value = midpoint(place);
        if (scale === undefined && place > 1n && (value <= left || value >= right)) value = midpoint(place / 10n);
        return left < value && value < right ? [value] : [];
    });
    const nearby = [...places].flatMap(([point, place]) => (place > step ? [point - place, point + place] : []));
    // Try written bounds and small values before probing one exact step away from a cut.
    return [...grid, 0n, UNIT, -UNIT, ...between, ...nearby, ...grid.flatMap((point) => [point - step, point + step])];
}

function candidates(input: Input, literals: ReadonlySet<Scalar>): Sample[] {
    const type = underlying(input.type);
    const base = basePrimitive(type);
    const absent = input.type.k === 'opt' ? [null] : [];
    if (type.k === 'enum') return [...absent, ...type.decl.values.map(({ name }) => name).sort(order)];
    if (base === 'Bool') return [...absent, false, true];
    if (base === 'String') {
        const values = [...literals].filter((value) => typeof value === 'string').slice(0, 30);
        let other = '';
        while (values.includes(other)) other += '_';
        return [...absent, ...values, other, other + '_'];
    }
    const bounds = [...literals].filter((value) => typeof value === 'bigint').slice(0, 30);
    if (base === 'Decimal') return [...absent, ...new Set(decimalCandidates(bounds, scaleOf(type)))];
    const stepAt = (point: bigint) => {
        const rounded = (point / UNIT) * UNIT;
        return [rounded, rounded - UNIT, rounded + UNIT];
    };
    const sorted = [...new Set(bounds)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const between = sorted.slice(1).flatMap((right, i) => stepAt((sorted[i]! + right) / 2n));
    const values = [...new Set([...bounds.flatMap(stepAt), 0n, UNIT, -UNIT, ...between])];
    return [...absent, ...values.filter((value) => value >= -BigInt(Number.MAX_SAFE_INTEGER) * UNIT && value <= BigInt(Number.MAX_SAFE_INTEGER) * UNIT)];
}

function concrete<T>(value: T | undefined): T {
    if (value === undefined) throw unsupported();
    return value;
}

/** Evaluate lowered rules. Unassigned terms can only settle a partial test through short-circuit logic. */
function evaluate(sample: ReadonlyMap<string, Sample>, bindings: ReadonlyMap<number, Binding>, spend: () => void, partial = false) {
    const read = new Set<string>();
    const unresolved = () => {
        if (!partial) throw unsupported();
        return undefined;
    };
    const term = (item: Term): Scalar | undefined => {
        spend();
        if (item.constant !== undefined) return item.constant;
        if (item.shift) {
            const left = term(item.shift.base);
            if (typeof left !== 'bigint') return unresolved();
            // Int arithmetic follows binary64. Preserve the actual rounded result as an integer.
            return BigInt(Number(left / UNIT) + Number(item.shift.offset / UNIT)) * UNIT;
        }
        const binding = bindings.get(item.id);
        if (!binding) return unresolved();
        const value = sample.get(binding.input.key);
        if (value === undefined) return unresolved();
        read.add(binding.input.key);
        if (binding.presence !== undefined) return value !== null;
        return value ?? unresolved();
    };
    const test = (formula: Formula): boolean | undefined => {
        spend();
        if (typeof formula === 'boolean') return formula;
        switch (formula.k) {
            case 'not': {
                const inner = test(formula.inner);
                return inner === undefined ? undefined : !inner;
            }
            case 'and':
            case 'or': {
                const decisive = formula.k === 'or';
                let complete = true;
                for (const part of formula.parts) {
                    const value = test(part);
                    if (value === decisive) return decisive;
                    if (value === undefined) complete = false;
                }
                return complete ? !decisive : undefined;
            }
            case 'choice': {
                const condition = test(formula.test);
                return condition === undefined ? undefined : test(condition ? formula.yes : formula.no);
            }
            case 'relation': {
                const left = term(formula.left);
                const right = term(formula.right);
                if (left === undefined || right === undefined) return undefined;
                return !!(formula.mask & (left === right ? EQUAL : left < right ? LESS : GREATER));
            }
        }
    };
    const result = (value: Value): Sample => {
        spend();
        switch (value.k) {
            case 'absent':
                return null;
            case 'term':
                return concrete(term(value.term));
            case 'bool':
                return concrete(test(value.formula));
            case 'choice':
                return result(concrete(test(value.test)) ? value.yes : value.no);
        }
    };
    return { result, test, read };
}

function inputValueBindings(input: Input, value: Value, bindings: Map<number, Binding>): void {
    if (value.k === 'term') bindings.set(value.term.id, { input });
    if (value.k === 'choice' && typeof value.test !== 'boolean' && value.test.k === 'relation' && value.yes.k === 'term') {
        bindings.set(value.yes.term.id, { input });
        bindings.set(value.test.left.id, { input, presence: true });
    }
}

function typeOfResult(expr: Expr, facts: ReadonlyMap<Expr, ExpressionFact>, functions: ReadonlyMap<object, FunctionDecl>) {
    const owner = facts.get(expr)?.scope?.owner;
    const f = owner && functions.get(owner);
    return f ? memberType({ ...f, kind: 'param', type: f.returns, typeAt: f.returnsAt }) : facts.get(expr)?.type;
}

const conditionKinds = new Set(['invariant', 'requires', 'ensures', 'select']);

export function ruleComparator(facts: ReadonlyMap<Expr, ExpressionFact>, models: readonly (SourceModel | undefined)[], reliable: boolean) {
    const functions = new Map<object, FunctionDecl>();
    const owners = new Map<object, Owner>();
    const enums = models.map((model) => new Map(model?.elements.flatMap((decl) => (decl.kind === 'enum' ? [[decl.id, typeKey({ k: 'enum', decl })]] : []))));
    for (const model of models) {
        for (const fragment of model?.fragments ?? []) for (const f of fragment.functions) functions.set(f, f);
        for (const decl of model?.elements ?? []) {
            if (decl.kind === 'aggregate') {
                const invariants = invariantsOf(decl.members);
                const alternatives = [...statesOf(decl), ...kindsOf(decl)];
                const alternate = alternatives.map((item) => [item, invariantsOf(item.members)] as const);
                const constrained = alternate.filter(([, local]) => local.length > 0).length;
                owners.set(decl, { invariants, alternativeInvariants: constrained > 0 });
                for (const [item, local] of alternate) {
                    owners.set(item, {
                        invariants: [...invariants, ...local],
                        inherited: invariants,
                        alternativeInvariants: constrained > (local.length ? 1 : 0),
                    });
                }
            } else if (decl.kind === 'entity' || decl.kind === 'valueObject') owners.set(decl, { invariants: invariantsOf(decl.members) });
            else if (decl.kind === 'union') for (const variant of decl.variants) owners.set(variant, { invariants: invariantsOf(variant.members) });
            else if (decl.kind === 'id' || decl.kind === 'primitive') owners.set(decl, { invariants: decl.invariants, primitive: decl });
        }
    }
    const total = new ProofBudget(REVIEW_WORK);
    return (old: Expr | undefined, next: Expr | undefined, rule: string): RuleComparison => {
        if (!reliable) return missing('invalid-snapshot');
        if (!old || !next) return missing('missing-expression');
        try {
            return total.limit(RULE_WORK, (portion) => {
                // Cap each comparison even near the end of the review. The total also bounds the number of attempts.
                portion.spend();
                return compare(old, next, rule, facts, functions, enums, owners, portion);
            });
        } catch (error) {
            if (error instanceof ProofLimit) return missing('budget');
            if (error instanceof CannotCompare) return missing(error.reason);
            throw error;
        }
    };
}

function compare(
    old: Expr,
    next: Expr,
    rule: string,
    facts: ReadonlyMap<Expr, ExpressionFact>,
    functions: ReadonlyMap<object, FunctionDecl>,
    enums: ReadonlyMap<string, string>[],
    owners: ReadonlyMap<object, Owner>,
    budget: ProofBudget,
): RuleComparison {
    const spend = () => budget.spend();
    const scopeOf = (expr: Expr): Scope | undefined => facts.get(expr)?.comparisonScope ?? facts.get(expr)?.scope;
    const oldScope = scopeOf(old);
    const nextScope = scopeOf(next);
    for (const scope of [oldScope, nextScope]) if (scope) budget.spend(scope.fields.length + scope.parameters.length);
    const scopes = inputScopes(oldScope, nextScope, owners);
    const literals = new Set<Scalar>();
    const reads = new Map<Expr, Input>();
    const inputs = new Map<string, Input>();
    const bindings = new Map<number, Binding>();
    const values = new Map<string, Value>();
    const domain: Domain = { before: [], after: [] };
    const proof = new ExpressionProof(facts, functions, {
        comparison: {
            budget,
            read: (expr) => {
                const input = reads.get(expr);
                return input && values.get(input.key);
            },
        },
    });

    function inputFor(expr: Expr, side: Side, implicit: boolean, frame?: string): Input | undefined {
        const symbol = facts.get(expr)?.symbol;
        if (implicit && symbol?.kind === 'value') return undefined;
        const scope = scopes[side];
        if (expr.k === 'name' && symbol?.kind === 'parameter' && symbol.declaration) {
            if (scope.scope?.parameters.includes(symbol.declaration)) return scope.parameter(symbol.declaration);
            return undefined; // A scalar argument bound by the inlined call.
        }
        if (symbol?.kind === 'value') return scope.fields.get('value');
        if (symbol?.kind !== 'field' || !symbol.declaration || !isField(symbol.declaration)) throw unsupported();
        const { name } = symbol;
        if (expr.k === 'name' && !frame) {
            const input = scope.fields.get(`field:${name}`);
            if (input) return input;
        }
        if (frame && expr.k === 'name') {
            const input = frameField(scope, frame, name);
            if (input) return input;
        }
        if (expr.k === 'member' && !expr.optional && expr.receiver.k === 'name' && !frame) {
            const receiver = facts.get(expr.receiver)?.type;
            if (receiver?.k === 'frame' && !receiver.param && receiver.aggregate) {
                if (receiver.name === 'this' && scope.fields.has(`field:${name}`)) return scope.fields.get(`field:${name}`);
                return frameField(scope, receiver.name, name);
            }
        }
        throw unsupported();
    }

    function inspect(expr: Expr, side: Side, depth: number, implicit = false, nesting = 0, frame?: string): void {
        spend();
        if (nesting > 128 || depth > MAX_CALLS) throw new ProofLimit();
        // The checker records absence as a branch type, which has no ordinary expression fact.
        if (expr.k === 'null') return;
        const fact = facts.get(expr);
        if (!fact?.type || fact.type.k === 'error') throw unsupported();
        const type = underlying(fact.type);
        if (type.k === 'enum' && enums[0]?.get(type.decl.id) !== enums[1]?.get(type.decl.id)) throw new CannotCompare('changed-types');
        switch (expr.k) {
            case 'int':
            case 'decimal':
                literals.add(numericLiteral(expr));
                return;
            case 'string':
                literals.add(expr.value);
                return;
            case 'bool':
                return;
            case 'member':
                if (fact.symbol?.kind === 'enumValue') return;
                // Field reads need the declared optionality, including reads narrowed by a guard.
                break;
            case 'name':
                break;
            case 'call': {
                if (!fact.symbol?.declaration) throw unsupported();
                const f = functions.get(fact.symbol.declaration);
                if (!f || f.params.length !== expr.args.length) throw unsupported();
                for (const arg of expr.args) inspect(arg, side, depth, implicit, nesting + 1, frame);
                inspect(f.expr, side, depth + 1, implicit, nesting + 1);
                return;
            }
            case 'match':
                if (facts.get(expr.subject)?.type?.k !== 'enum' || expr.cases.some(({ bindings }) => bindings.length)) throw unsupported();
                break;
            case 'binary': {
                if (expr.op === '*' || expr.op === '/') throw unsupported();
                if (expr.op === '+' || expr.op === '-') {
                    const literal = (e: Expr) => e.k === 'int';
                    const name = (e: Expr) => e.k === 'name' || e.k === 'member';
                    // M062 supports simple Int offsets. Keep other arithmetic outside the exact witness evaluator.
                    if (
                        type.k !== 'prim' ||
                        type.name !== 'Int' ||
                        !((literal(expr.right) && (literal(expr.left) || name(expr.left))) || (expr.op === '+' && literal(expr.left) && name(expr.right)))
                    )
                        throw unsupported();
                    if (expr.left.k === 'int' && expr.right.k === 'int') {
                        const a = numericLiteral(expr.left);
                        const b = numericLiteral(expr.right);
                        const result = a + (expr.op === '+' ? b : -b);
                        if (result < -BigInt(Number.MAX_SAFE_INTEGER) * UNIT || result > BigInt(Number.MAX_SAFE_INTEGER) * UNIT) throw unsupported();
                    }
                }
                break;
            }
            case 'conditional':
            case 'exists':
            case 'not':
            case 'range':
                break;
            default:
                throw unsupported();
        }
        if (expr.k === 'name' || expr.k === 'member') {
            if (!scalar(fact.type)) throw unsupported();
            const input = inputFor(expr, side, implicit, frame);
            if (input) {
                if (!scalar(input.type)) throw unsupported();
                reads.set(expr, input);
            }
            return;
        }
        for (const child of childExprs(expr)) inspect(child, side, depth, implicit, nesting + 1, frame);
    }

    inspect(old, 'before', 0);
    inspect(next, 'after', 0);
    const oldType = typeOfResult(old, facts, functions);
    const nextType = typeOfResult(next, facts, functions);
    if (oldType && nextType && oldType.k !== 'error' && nextType.k !== 'error') {
        const ordinary = (type: Ty) => {
            const raw = underlying(type);
            return raw.k === 'prim' ? raw.name : typeKey(raw);
        };
        // Fallible expressions may give a value in one revision and only null in the other.
        if (old.k !== 'null' && next.k !== 'null' && ordinary(oldType) !== ordinary(nextType)) throw new CannotCompare('changed-types');
    }

    const register = (input: Input) => {
        spend();
        if (inputs.has(input.key)) return;
        const otherInput = (side: Side) => {
            const scope = scopes[side];
            const [frame, field] = input.name.split('.');
            return scope.fields.get(input.key) ?? (input.key.startsWith('frame:') && frame && field ? frameField(scope, frame, field) : undefined);
        };
        const before = otherInput('before');
        const after = otherInput('after');
        if (!before || !after) throw new CannotCompare('missing-input');
        if (typeKey(before.type) !== typeKey(after.type)) throw new CannotCompare('changed-types');
        if (input.key.startsWith('frame:')) {
            const name = input.name.slice(0, input.name.indexOf('.'));
            if (frameShape(oldScope?.frames?.get(name), budget) !== frameShape(nextScope?.frames?.get(name), budget)) throw new CannotCompare('changed-types');
        }
        const rawType = underlying(after.type);
        if (rawType.k === 'enum') budget.spend(rawType.decl.values.length);
        const scale = scaleOf(underlying(after.type));
        if (scale !== undefined && (scale < 0 || scale > 60)) throw unsupported();
        inputs.set(input.key, after);
        const value = proof.comparisonInput(input.key, after.type);
        values.set(input.key, value);
        inputValueBindings(after, value, bindings);
        for (const [side, field] of [
            ['before', before],
            ['after', after],
        ] as const) {
            const type = underlying(field.type);
            if (type.k !== 'dp' && type.k !== 'id') continue;
            for (const invariant of primitiveInvariants(type.decl)) {
                if (!invariant.expr) throw unsupported();
                inspect(invariant.expr, side, 0, true);
                const present = proof.comparisonPresence(value);
                // A constraint on the base value is tested only when an optional input is present.
                const raw = value.k === 'choice' ? value.yes : value;
                const checked = proof.truth(proof.comparisonValue(invariant.expr, raw), 'the input satisfies its type constraint');
                domain[side].push(any(not(present), checked));
            }
        }
    };
    reads.forEach(register);

    const before = proof.comparisonValue(old);
    const after = proof.comparisonValue(next);
    const inputFrames = new Set(
        [...inputs.keys()].flatMap((key) => {
            if (key.startsWith('field:')) return [''];
            if (key.startsWith('frame:')) return [key.slice('frame:'.length, key.indexOf('.'))];
            return [];
        }),
    );
    const scopeOwners = { before: scopes.before.scope?.owner, after: scopes.after.scope?.owner };
    let uncheckedInvariants = false;
    for (const side of ['before', 'after'] as const) {
        const owner = scopeOwners[side];
        const context = owner && owners.get(owner);
        if (!context) continue;
        for (const frame of inputFrames) {
            uncheckedInvariants ||= !!context.alternativeInvariants;
            const invariants = rule === 'invariant' ? (context.inherited ?? []) : context.invariants;
            for (const { expr } of invariants) {
                if (expr === old || expr === next) continue;
                if (!expr) {
                    uncheckedInvariants = true;
                    continue;
                }
                try {
                    inspect(expr, side, 0, false, 0, frame);
                    reads.forEach(register);
                    domain[side].push(proof.truth(proof.comparisonValue(expr), 'the input satisfies its model invariant'));
                } catch (error) {
                    if (!(error instanceof CannotCompare)) throw error;
                    uncheckedInvariants = true;
                }
            }
        }
    }
    const a = domain.before;
    const b = domain.after;
    const constraints = [...a, ...b];
    const valid = constraints.map((formula) => holds(formula));
    const refute = (conditions: ReturnType<typeof holds>[]) => {
        try {
            return budget.share(3, (share) => contradiction(conditions, share)) !== undefined;
        } catch (error) {
            if (error instanceof ProofLimit) return undefined;
            throw error;
        }
    };
    const common =
        a.length !== b.length ||
        a.some((formula, index) => {
            const counterpart = b[index]!;
            return !refute([holds(formula), holds(counterpart, false)]) || !refute([holds(formula, false), holds(counterpart)]);
        });
    const restriction = common ? { domain: 'common-inputs' as const } : {};
    if (common && refute(valid)) return missing('changed-types');
    const equality = proof.equalResults(before, after);
    const same = refute([...valid, holds(equality, false)]);
    if (same) return { kind: 'same', ...restriction };

    // Other invariants can couple fields. An example on independent scalar inputs is insufficient there.
    if (uncheckedInvariants) return missing('unsupported-expression');
    const visited = new Set<Formula>();
    for (const formula of [equality, ...a, ...b]) collectShiftedBounds(formula, literals, visited, budget);
    const examples = [...inputs.values()].map((input) => ({ input, values: candidates(input, literals) }));
    if (examples.length > 128) return missing('budget');
    const sample = new Map<string, Sample>();
    let attempts = 0;
    const witness = (index: number): Extract<RuleComparison, { kind: 'different' }>['example'] | undefined => {
        spend();
        if (attempts >= EXAMPLES) return undefined;
        const column = examples[index];
        if (column) {
            if (index > 0) {
                const partial = evaluate(sample, bindings, spend, true);
                // Skip all completions of a prefix that already violates a constraint or makes the results agree.
                if (constraints.some((constraint) => partial.test(constraint) === false) || partial.test(equality) === true) return undefined;
            }
            for (const value of column.values) {
                sample.set(column.input.key, value);
                const found = witness(index + 1);
                if (found || attempts >= EXAMPLES) return found;
            }
            sample.delete(column.input.key);
            return undefined;
        }
        attempts++;
        const evaluation = evaluate(sample, bindings, spend);
        if (!constraints.every((constraint) => concrete(evaluation.test(constraint)))) return undefined;
        evaluation.read.clear(); // Only the inputs needed to evaluate the two results are shown.
        const left = evaluation.result(before);
        const right = evaluation.result(after);
        if (left === right) return undefined;
        const shown = [...evaluation.read].map((key) => {
            const input = inputs.get(key)!;
            return { name: input.name, value: reported(sample.get(key)!, input.type) };
        });
        shown.sort((a, b) => order(a.name, b.name));
        return { inputs: shown, before: reported(left, oldType ?? nextType), after: reported(right, nextType ?? oldType) };
    };
    const example = witness(0);
    if (!example) return missing(attempts >= EXAMPLES || same === undefined ? 'budget' : 'undecided');

    const result: RuleComparison = { kind: 'different', ...restriction, example };
    if (conditionKinds.has(rule) && !common && typeof example.before === 'boolean' && typeof example.after === 'boolean') {
        try {
            const left = proof.truth(before, 'the base condition holds');
            const right = proof.truth(after, 'the candidate condition holds');
            if (refute([...valid, holds(left, example.after), holds(right, example.before)])) {
                result.direction = example.before ? 'strengthened' : 'relaxed';
            }
        } catch (error) {
            if (!(error instanceof ProofLimit)) throw error;
        }
    }
    return result;
}

function frameField(scope: ReturnType<typeof inputScopes>[Side], name: string, field: string): Input | undefined {
    const frame = scope.scope?.frames?.get(name);
    const declaration = frame?.k === 'frame' && frame.fields.get(field);
    if (!declaration) return undefined;
    const key = `frame:${name}.${field}`;
    const input = { key, name: `${name}.${field}`, type: memberType(declaration) };
    scope.fields.set(key, input);
    return input;
}

function frameShape(type: Ty | undefined, budget: ProofBudget): string | undefined {
    const frame = type?.k === 'frame' && type.aggregate;
    if (!frame) return undefined;
    budget.spend(frame.pairs.length);
    const pairs = new Set(frame.pairs.map(({ kind, from, to }) => JSON.stringify([kind?.name, from?.name, to?.name])));
    return JSON.stringify([frame.agg.id, [...pairs].sort(order)]);
}

function collectShiftedBounds(formula: Formula, literals: Set<Scalar>, visited: Set<Formula>, budget: ProofBudget): void {
    budget.spend();
    if (typeof formula === 'boolean' || visited.has(formula)) return;
    visited.add(formula);
    switch (formula.k) {
        case 'relation':
            if (formula.left.shift && typeof formula.right.constant === 'bigint') literals.add(formula.right.constant - formula.left.shift.offset);
            if (formula.right.shift && typeof formula.left.constant === 'bigint') literals.add(formula.left.constant - formula.right.shift.offset);
            break;
        case 'and':
        case 'or':
            for (const part of formula.parts) collectShiftedBounds(part, literals, visited, budget);
            break;
        case 'not':
            collectShiftedBounds(formula.inner, literals, visited, budget);
            break;
        case 'choice':
            for (const part of [formula.test, formula.yes, formula.no]) collectShiftedBounds(part, literals, visited, budget);
            break;
    }
}
