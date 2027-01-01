import {
    discriminatorOf,
    fieldsOf,
    includedFields,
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
import { basePrimitive, memberType, multiplicityText, scaleOf, type Ty } from '../types.js';
import { all, any, contradiction, EQUAL, GREATER, LESS, not, ProofBudget, ProofLimit, UNIT, type Formula, type Scalar, type Term } from './condition-proof.js';
import { ExpressionProof, holds, type Value } from './expression-proof.js';
import { type ExpressionFact } from './expressions.js';

export type ComparisonValue = null | boolean | number | string | { decimal: string } | { enum: string };
type ComparisonInputValue = ComparisonValue | { present: true };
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
          example: { inputs: { name: string; value: ComparisonInputValue }[]; before: ComparisonValue; after: ComparisonValue };
      }
    | { kind: 'not-compared'; reason: ComparisonReason; construct?: UnsupportedConstruct };

type UnsupportedConstruct =
    | 'quantifier'
    | 'regular-expression'
    | 'arithmetic'
    | 'rounding'
    | 'numeric-literal'
    | 'rule-clause'
    | 'aggregate-match'
    | 'structural-comparison'
    | 'input-constraint'
    | 'opaque-operation'
    | 'expression';

type Side = 'before' | 'after';
type Projection = { parent: RegisteredInput; variant?: string };
type RegisteredInput = { input: Input; value: Value; types: Partial<Record<Side, Ty>>; projection?: Projection };
type Field = FieldDecl | ParamDecl;
type Scope = NonNullable<ExpressionFact['comparisonScope']>;
type Input = { key: string; name: string; type: Ty };
type Sample = Scalar | null;
type Binding = { input: Input; presence?: true };
type Domain = { before: Formula[]; after: Formula[] };
type Owner = { invariants: InvariantDecl[]; inherited?: InvariantDecl[]; alternativeInvariants?: boolean; primitive?: DomainPrimitiveDecl };

const RULE_WORK = 65_536;
const REVIEW_WORK = 400_000;
const EXAMPLES = 128;
const EXPRESSION_DEPTH = 129;
const sides = ['before', 'after'] as const;
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const missing = (reason: ComparisonReason): RuleComparison => ({ kind: 'not-compared', reason });
const unsupported = (construct: UnsupportedConstruct = 'expression') => new CannotCompare('unsupported-expression', construct);

class CannotCompare extends Error {
    constructor(
        readonly reason: ComparisonReason,
        readonly construct?: UnsupportedConstruct,
    ) {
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
    if (type.k === 'ctx') return `context:${type.name}`;
    if (type.k === 'enumType') return typeKey({ k: 'enum', decl: type.decl });
    if (type.k === 'unionType') return typeKey({ k: 'tag', decl: type.decl });
    if (type.k === 'enum') return JSON.stringify([type.k, type.decl.id, type.decl.values.map(({ name }) => name).sort(order)]);
    if (type.k === 'tag') return JSON.stringify([type.k, type.decl.id, discriminatorOf(type.decl), type.decl.variants.map(({ name }) => name).sort(order)]);
    if (type.k === 'struct' || type.k === 'union') return `${type.k}:${type.decl.id}`;
    return type.k;
}

const underlying = (type: Ty) => (type.k === 'opt' ? type.inner : type);
const scalar = (type: Ty) => {
    const base = basePrimitive(underlying(type));
    return ['enum', 'tag'].includes(underlying(type).k) || base === 'Int' || base === 'Decimal' || base === 'String' || base === 'Bool';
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
    throw unsupported('numeric-literal');
}

function decimalText(n: bigint): string {
    const digits = (n < 0n ? -n : n).toString().padStart(61, '0');
    const fraction = digits.slice(-60).replace(/0+$/, '');
    return `${n < 0n ? '-' : ''}${digits.slice(0, -60)}.${fraction || '0'}`;
}

function reported(value: Sample, type: Ty | undefined): ComparisonValue {
    if (type && typeof value === 'string' && ['enum', 'tag'].includes(underlying(type).k)) return { enum: value };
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
    if (type.k === 'tag') return [...absent, ...type.decl.variants.map(({ name }) => name).sort(order)];
    if (!scalar(type)) return [...absent, true]; // A structured input supplies presence and individual field values.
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

/** Evaluate the supported operations, allowing a decisive operand to settle an unknown test. */
function evaluate(sample: ReadonlyMap<string, Sample>, bindings: ReadonlyMap<number, Binding>, spend: () => void) {
    const read = new Set<string>();
    const term = (item: Term): Scalar | undefined => {
        spend();
        if (item.constant !== undefined) return item.constant;
        if (item.shift) {
            const left = term(item.shift.base);
            if (typeof left !== 'bigint') return undefined;
            // Int arithmetic follows binary64. Preserve the actual rounded result as an integer.
            return BigInt(Number(left / UNIT) + Number(item.shift.offset / UNIT)) * UNIT;
        }
        const binding = bindings.get(item.id);
        if (!binding) return undefined;
        const value = sample.get(binding.input.key);
        if (value === undefined) return undefined;
        read.add(binding.input.key);
        if (binding.presence !== undefined) return value !== null;
        return value ?? undefined;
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
    const result = (value: Value): Sample | undefined => {
        spend();
        switch (value.k) {
            case 'absent':
                return null;
            case 'term':
                return term(value.term);
            case 'bool':
                return test(value.formula);
            case 'choice': {
                const condition = test(value.test);
                return condition === undefined ? undefined : result(condition ? value.yes : value.no);
            }
        }
    };
    return { result, test, read };
}

function inputValueBindings(input: Input, value: Value, bindings: Map<number, Binding>): void {
    if (value.k === 'term' && scalar(input.type)) bindings.set(value.term.id, { input });
    if (value.k === 'choice' && typeof value.test !== 'boolean' && value.test.k === 'relation' && value.yes.k === 'term') {
        if (scalar(input.type)) bindings.set(value.yes.term.id, { input });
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
    const unions = models.map((model) => new Map(model?.elements.flatMap((decl) => (decl.kind === 'union' ? [[decl.id, typeKey({ k: 'tag', decl })]] : []))));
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
                return compare(old, next, rule, facts, functions, enums, unions, owners, portion);
            });
        } catch (error) {
            if (error instanceof ProofLimit) return missing('budget');
            if (error instanceof CannotCompare) {
                return { kind: 'not-compared', reason: error.reason, ...(error.construct && { construct: error.construct }) };
            }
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
    unions: ReadonlyMap<string, string>[],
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
    const inputs = new Map<string, RegisteredInput>();
    const receivers = new Map<number, RegisteredInput>();
    const bindings = new Map<number, Binding>();
    const domain: Domain = { before: [], after: [] };
    const unverified: Formula[] = [];
    let side: Side = 'before';
    let implicit: RegisteredInput | undefined;
    let implicitVariant: string | undefined;
    let frame: string | undefined;
    let checkingDomain = false;
    let checkingPrimitive = false;
    const proof = new ExpressionProof(facts, functions, {
        comparison: { budget, maxDepth: EXPRESSION_DEPTH, read, field: project, typeKey },
    });

    function register(input: Input, types: RegisteredInput['types'], projection?: Projection): RegisteredInput {
        spend();
        const existing = inputs.get(input.key);
        if (existing) return existing;
        const { before, after } = types;
        if (!before || !after) {
            if (!checkingDomain || !projection) throw new CannotCompare(projection ? 'changed-types' : 'missing-input');
        } else if (typeKey(before) !== typeKey(after)) throw new CannotCompare('changed-types');
        const raw = underlying(input.type);
        if (raw.k === 'enum') budget.spend(raw.decl.values.length);
        if (raw.k === 'tag') budget.spend(raw.decl.variants.length);
        const scale = scaleOf(raw);
        if (scale !== undefined && (scale < 0 || scale > 60)) throw unsupported('input-constraint');
        const value = proof.comparisonInput(input.key, input.type);
        const entry = { input, value, types, projection };
        inputs.set(input.key, entry);
        inputValueBindings(input, value, bindings);
        const payload = value.k === 'choice' ? value.yes : value;
        if (structured(raw)) receivers.set(payload.id, entry);
        return entry;
    }

    function root(input: Input): Value {
        const otherInput = (revision: Side) => {
            const scope = scopes[revision];
            const [name, field] = input.name.split('.');
            return scope.fields.get(input.key) ?? (input.key.startsWith('frame:') && name && field ? frameField(scope, name, field) : undefined);
        };
        const before = otherInput('before');
        const after = otherInput('after');
        if (!before || !after) throw new CannotCompare('missing-input');
        if (input.key.startsWith('frame:') && !inputs.has(input.key)) {
            const name = input.name.slice(0, input.name.indexOf('.'));
            if (frameShape(oldScope?.frames?.get(name), budget) !== frameShape(nextScope?.frames?.get(name), budget)) throw new CannotCompare('changed-types');
        }
        return register(after, { before: before.type, after: after.type }).value;
    }

    function projected(parent: RegisteredInput, member: string, variant?: string): RegisteredInput {
        const key = `${parent.input.key}${JSON.stringify([member, variant])}`;
        const existing = inputs.get(key);
        if (existing) return existing;
        const before = projectedType(parent.types.before, member, variant, budget);
        const after = projectedType(parent.types.after, member, variant, budget);
        const type = after ?? before;
        if (!type) throw unsupported();
        return register({ key, name: `${parent.input.name}.${member}`, type }, { before, after }, { parent, variant });
    }

    function project(receiver: Value, member: string, variant?: string): Value {
        const parent = receivers.get(receiver.id);
        if (!parent) throw unsupported('structural-comparison');
        return projected(parent, member, variant).value;
    }

    function read(expr: Expr, depth: number): Value | undefined {
        // Null is a branch type and has no ordinary expression fact.
        if (expr.k === 'null') return undefined;
        const fact = facts.get(expr);
        if (!fact?.type || fact.type.k === 'error') throw unsupported();
        const type = underlying(fact.type);
        if (type.k === 'enum' && enums[0]?.get(type.decl.id) !== enums[1]?.get(type.decl.id)) throw new CannotCompare('changed-types');
        if (type.k === 'tag' && expr.k === 'member' && fact.symbol?.kind === 'unionTag') {
            const other = unions[side === 'before' ? 1 : 0]?.get(type.decl.id);
            if (other !== typeKey(type)) throw new CannotCompare('changed-types');
        }
        const symbol = fact.symbol;
        switch (expr.k) {
            case 'int':
            case 'decimal':
                literals.add(numericLiteral(expr));
                return undefined;
            case 'string':
                literals.add(expr.value);
                return undefined;
            case 'bool':
            case 'conditional':
            case 'exists':
            case 'not':
            case 'range':
            case 'call':
            case 'count':
            case 'length':
            case 'contains':
            case 'list':
            case 'listMethod':
            case 'unique':
                return undefined;
            case 'match': {
                const subject = facts.get(expr.subject)?.type;
                if (subject?.k === 'enum' || subject?.k === 'union') return undefined;
                throw unsupported('aggregate-match');
            }
            case 'binary':
                validateBinary(expr, type, facts);
                return undefined;
            case 'round':
                throw unsupported('rounding');
            case 'ruleState':
            case 'ruleChange':
                throw unsupported('rule-clause');
            case 'quantifier':
                if (depth > 0) return undefined;
                throw unsupported('quantifier');
            case 'matches':
                if (depth > 0) return undefined;
                throw unsupported('regular-expression');
            case 'name':
            case 'member':
                break;
            default:
                throw unsupported();
        }
        const scope = scopes[side];
        if (expr.k === 'member') {
            const receiver = facts.get(expr.receiver)?.type;
            if (!frame && !expr.optional && receiver?.k === 'frame' && !receiver.param && receiver.aggregate && symbol?.kind === 'field') {
                const input = (receiver.name === 'this' && scope.fields.get(`field:${symbol.name}`)) || frameField(scope, receiver.name, symbol.name);
                if (input) return root(input);
            }
            return undefined;
        }
        if (symbol?.kind === 'parameter' && symbol.declaration && scope.scope?.parameters.includes(symbol.declaration)) {
            const input = scope.parameter(symbol.declaration);
            if (input) return root(input);
        }
        if (symbol?.kind === 'value') {
            const input = scope.fields.get('value');
            if (input && !checkingPrimitive) return root(input);
        }
        if (symbol?.kind === 'field') {
            if (implicit) return projected(implicit, symbol.name, implicitVariant).value;
            const input = frame ? frameField(scope, frame, symbol.name) : scope.fields.get(`field:${symbol.name}`);
            if (input) return root(input);
            throw unsupported();
        }
        if (type.k === 'frame') throw unsupported('aggregate-match');
        return undefined; // A binding supplied by an inlined call or a match arm.
    }

    const before = proof.comparisonValue(old);
    side = 'after';
    const after = proof.comparisonValue(next);
    const oldType = typeOfResult(old, facts, functions);
    const nextType = typeOfResult(next, facts, functions);
    if (oldType && nextType && oldType.k !== 'error' && nextType.k !== 'error') {
        const ordinary = (type: Ty) => {
            const raw = underlying(type);
            return raw.k === 'prim' ? raw.name : resultShape(raw, budget);
        };
        // Fallible expressions may give a value in one revision and only null in the other.
        if (old.k !== 'null' && next.k !== 'null' && ordinary(oldType) !== ordinary(nextType)) throw new CannotCompare('changed-types');
    }

    checkingDomain = true;
    const inputFrames = new Set(
        [...inputs.values()].flatMap(({ input: { key }, projection }) => {
            if (projection) return [];
            if (key.startsWith('field:')) return [''];
            if (key.startsWith('frame:')) return [key.slice('frame:'.length, key.indexOf('.'))];
            return [];
        }),
    );
    function checkInvariant(expr: Expr | undefined, guard: Formula, primitive?: Value) {
        if (expr === old || expr === next) return;
        if (expr) {
            try {
                checkingPrimitive = primitive !== undefined;
                const result = proof.truth(proof.comparisonValue(expr, primitive), 'the input satisfies its invariant');
                domain[side].push(any(not(guard), result));
                return;
            } catch (error) {
                if (!(error instanceof CannotCompare)) throw error;
            } finally {
                checkingPrimitive = false;
            }
        }
        unverified.push(guard);
    }

    for (side of sides) {
        const owner = scopes[side].scope?.owner;
        const context = owner && owners.get(owner);
        if (!context) continue;
        for (const name of inputFrames) {
            frame = name || undefined;
            if (context.alternativeInvariants) unverified.push(true);
            const invariants = rule === 'invariant' ? (context.inherited ?? []) : context.invariants;
            for (const { expr } of invariants) checkInvariant(expr, true);
        }
    }
    frame = undefined;

    const guards = new Map<RegisteredInput, Formula>();
    function active(entry: RegisteredInput): Formula {
        const known = guards.get(entry);
        if (known !== undefined) return known;
        const projection = entry.projection;
        let guard: Formula = true;
        if (projection) {
            const { parent, variant } = projection;
            guard = all(active(parent), proof.comparisonPresence(parent.value));
            if (variant) {
                const type = underlying(parent.input.type);
                if (type.k !== 'union') throw unsupported();
                const tag = projected(parent, discriminatorOf(type.decl));
                guard = all(guard, proof.equalResults(tag.value, proof.comparisonTag(variant)));
            }
        }
        guards.set(entry, guard);
        return guard;
    }

    function constrainedFields(entry: RegisteredInput, fields: Field[], guard: Formula, variant?: string): void {
        for (const field of fields) {
            if (!hasConstraints(memberType(field), budget)) continue;
            try {
                const child = projected(entry, field.name, variant);
                const type = underlying(child.input.type);
                if (!structured(type)) continue;
                // A previously unread recursive extension can require an unbounded completion.
                const read = validatedPaths.has(child);
                for (let ancestor: RegisteredInput | undefined = entry; !read && ancestor; ancestor = ancestor.projection?.parent) {
                    if (typeKey(underlying(ancestor.input.type)) !== typeKey(type)) continue;
                    recursive.add(child);
                    break;
                }
            } catch (error) {
                if (!(error instanceof CannotCompare)) throw error;
                unverified.push(guard);
            }
        }
    }

    const validatedPaths = new Set(inputs.values());
    const recursive = new Set<RegisteredInput>();
    for (const entry of inputs.values()) {
        spend();
        for (side of sides) {
            const declared = entry.types[side];
            if (!declared) continue;
            const type = underlying(declared);
            if (!hasConstraints(declared, budget)) continue;
            let guard: Formula = true;
            try {
                guard = all(active(entry), proof.comparisonPresence(entry.value));
                if (recursive.has(entry) || type.k === 'list') {
                    unverified.push(guard);
                } else if (type.k === 'dp' || type.k === 'id') {
                    const raw = entry.value.k === 'choice' ? entry.value.yes : entry.value;
                    for (const { expr } of primitiveInvariants(type.decl)) checkInvariant(expr, guard, raw);
                } else if (type.k === 'struct') {
                    implicit = entry;
                    for (const { expr } of invariantsOf(type.decl.members)) checkInvariant(expr, guard);
                    constrainedFields(entry, structFields(type), guard);
                } else if (type.k === 'union') {
                    const tag = projected(entry, discriminatorOf(type.decl)).value;
                    implicit = entry;
                    for (const variant of type.decl.variants) {
                        spend();
                        const selected = all(guard, proof.equalResults(tag, proof.comparisonTag(variant.name)));
                        // Bare field names in variant invariants refer to the selected case.
                        implicitVariant = variant.name;
                        for (const { expr } of invariantsOf(variant.members)) checkInvariant(expr, selected);
                        constrainedFields(entry, fieldsOf(variant.members), selected, variant.name);
                    }
                }
            } catch (error) {
                if (!(error instanceof CannotCompare)) throw error;
                unverified.push(guard);
            } finally {
                implicit = undefined;
                implicitVariant = undefined;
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

    const visited = new Set<Formula>();
    for (const formula of [equality, ...a, ...b]) collectShiftedBounds(formula, literals, visited, budget);
    const examples = [...inputs.values()]
        .map(({ input }) => input)
        .filter(({ type }) => scalar(type) || type.k === 'opt')
        .map((input) => ({ input, values: candidates(input, literals) }));
    if (examples.length > 128) return missing('budget');
    const sample = new Map<string, Sample>();
    let attempts = 0;
    let unknownConstraint = false;
    let unknownResult = false;
    const witness = (index: number): Extract<RuleComparison, { kind: 'different' }>['example'] | undefined => {
        spend();
        if (attempts >= EXAMPLES) return undefined;
        const column = examples[index];
        if (column) {
            if (index > 0) {
                const partial = evaluate(sample, bindings, spend);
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
        let verified = true;
        for (const constraint of constraints) {
            const valid = evaluation.test(constraint);
            if (valid === false) return undefined;
            if (valid === undefined) verified = false;
        }
        if (!verified || unverified.some((guard) => evaluation.test(guard) !== false)) {
            unknownConstraint = true;
            return undefined;
        }
        evaluation.read.clear(); // Only the inputs needed to evaluate the two results are shown.
        const left = evaluation.result(before);
        const right = evaluation.result(after);
        if (left === undefined || right === undefined) {
            unknownResult = true;
            return undefined;
        }
        if (left === right) return undefined;
        const needed = new Set(evaluation.read);
        for (const key of evaluation.read) {
            for (let path = inputs.get(key)?.projection; path; path = path.parent.projection) {
                if (path.variant) {
                    const type = underlying(path.parent.input.type);
                    if (type.k === 'union') needed.add(projected(path.parent, discriminatorOf(type.decl)).input.key);
                }
                // A present object is implicit in the path to a field that was read.
                needed.delete(path.parent.input.key);
            }
        }
        const shown = [...needed].map((key) => {
            const { input } = inputs.get(key)!;
            const value = sample.get(key)!;
            const shown: ComparisonInputValue =
                value === true && input.type.k === 'opt' && !scalar(input.type) ? { present: true } : reported(value, input.type);
            return { name: input.name, value: shown };
        });
        shown.sort((a, b) => order(a.name, b.name));
        return { inputs: shown, before: reported(left, oldType ?? nextType), after: reported(right, nextType ?? oldType) };
    };
    const example = witness(0);
    if (!example) {
        if (unknownConstraint) throw unsupported('input-constraint');
        if (unknownResult) throw unsupported('opaque-operation');
        return missing(attempts >= EXAMPLES || same === undefined ? 'budget' : 'undecided');
    }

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

function structured(type: Ty): type is Extract<Ty, { k: 'struct' | 'union' }> {
    return type.k === 'struct' || type.k === 'union';
}

function structFields(type: Extract<Ty, { k: 'struct' }>): FieldDecl[] {
    return [...includedFields(type.decl).map(({ field }) => field), ...fieldsOf(type.decl.members)];
}

/** Returning a complete value exposes its shape, even if the expression never projects a field. */
function resultShape(type: Ty, budget: ProofBudget, path = new Set<object>()): string {
    budget.spend();
    if (path.size >= EXPRESSION_DEPTH) throw new ProofLimit();
    if (type.k === 'list') return `[]${resultShape(type.elem, budget, path)}`;
    if (type.k === 'opt') return `?${resultShape(type.inner, budget, path)}`;
    const key = typeKey(type);
    if (!structured(type) || path.has(type.decl)) return key;
    path.add(type.decl);
    const fields = (members: FieldDecl[]) =>
        members.map((field) => JSON.stringify([field.name, multiplicityText(field.multiplicity), resultShape(memberType(field), budget, path)])).sort(order);
    const shape =
        type.k === 'struct'
            ? fields(structFields(type))
            : [
                  discriminatorOf(type.decl),
                  type.decl.tagType?.target?.id,
                  ...type.decl.variants.map(({ name, members }) => JSON.stringify([name, fields(fieldsOf(members))])).sort(order),
              ];
    path.delete(type.decl);
    return JSON.stringify([key, shape]);
}

function projectedType(type: Ty | undefined, name: string, variant: string | undefined, budget: ProofBudget): Ty | undefined {
    if (!type) return undefined;
    const raw = underlying(type);
    let fields: FieldDecl[];
    if (raw.k === 'struct') fields = structFields(raw);
    else if (raw.k === 'union') {
        const { decl } = raw;
        if (variant === undefined) {
            if (name !== discriminatorOf(decl)) return undefined;
            const enumeration = decl.tagType?.target;
            return enumeration ? { k: 'enum', decl: enumeration } : { k: 'tag', decl };
        }
        budget.spend(decl.variants.length);
        const selected = decl.variants.find((item) => item.name === variant);
        if (!selected) return undefined;
        fields = fieldsOf(selected.members);
    } else return undefined;
    budget.spend(fields.length);
    const field = fields.find((item) => item.name === name);
    return field && memberType(field);
}

function hasConstraints(type: Ty, budget: ProofBudget, seen = new Set<object>(), depth = 0): boolean {
    budget.spend();
    if (depth > 128) throw new ProofLimit();
    const raw = underlying(type);
    if (raw.k === 'list') return hasConstraints(raw.elem, budget, seen, depth + 1);
    if (raw.k === 'dp' || raw.k === 'id') return primitiveInvariants(raw.decl).length > 0;
    if (!structured(raw) || seen.has(raw.decl)) return false;
    seen.add(raw.decl);
    const constrained = (fields: FieldDecl[]) => fields.some((field) => hasConstraints(memberType(field), budget, seen, depth + 1));
    if (raw.k === 'struct') return invariantsOf(raw.decl.members).length > 0 || constrained(structFields(raw));
    return raw.decl.variants.some((variant) => {
        budget.spend();
        return invariantsOf(variant.members).length > 0 || constrained(fieldsOf(variant.members));
    });
}

function validateBinary(expr: Extract<Expr, { k: 'binary' }>, type: Ty, facts: ReadonlyMap<Expr, ExpressionFact>): void {
    const comparison = facts.get(expr)?.comparison;
    if (comparison === 'valueObjectStructural' || comparison === 'entityStructural' || comparison === 'unionStructural') {
        if (expr.left.k !== 'null' && expr.right.k !== 'null') throw unsupported('structural-comparison');
    }
    if (expr.op === '*' || expr.op === '/') throw unsupported('arithmetic');
    if (expr.op !== '+' && expr.op !== '-') return;
    const literal = (operand: Expr) => operand.k === 'int';
    const name = (operand: Expr) => operand.k === 'name' || operand.k === 'member';
    // M062 supports simple Int offsets. Keep other arithmetic outside the exact witness evaluator.
    if (
        type.k !== 'prim' ||
        type.name !== 'Int' ||
        !((literal(expr.right) && (literal(expr.left) || name(expr.left))) || (expr.op === '+' && literal(expr.left) && name(expr.right)))
    )
        throw unsupported('arithmetic');
    if (expr.left.k === 'int' && expr.right.k === 'int') {
        const a = numericLiteral(expr.left);
        const b = numericLiteral(expr.right);
        const result = a + (expr.op === '+' ? b : -b);
        if (result < -BigInt(Number.MAX_SAFE_INTEGER) * UNIT || result > BigInt(Number.MAX_SAFE_INTEGER) * UNIT) throw unsupported('arithmetic');
    }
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
