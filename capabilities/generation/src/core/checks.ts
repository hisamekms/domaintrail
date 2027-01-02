import type {
    AggregateModel,
    CommandModel,
    DomainModel,
    ElementOf,
    EnumModel,
    ExprModel,
    FieldModel,
    FunctionModel,
    InvariantModel,
    OutcomeModel,
    PrimitiveName,
    SemanticIR,
    UnionModel,
} from '@domaintrail/modeling';
import {
    changeId,
    ensuresId,
    exprModelIndex,
    kindId,
    onCaseId,
    outcomeFields,
    outcomeId,
    outcomesOfCommand,
    shorthandOutcomeId,
    unchangedId,
} from '@domaintrail/modeling';
import {
    BINARY_OP_TEXT,
    applicableOutcomes,
    canonicalTemporal,
    commandKinds,
    contextNames,
    elementOf,
    elementsIn,
    emitApplies,
    isTemporal,
    kindCase,
    kindOf,
    validStatesFor,
} from '@domaintrail/modeling';
import type { Location } from '@domaintrail/kernel';
import { camel } from '@domaintrail/kernel';
import {
    KIND_TAG,
    RUNTIME_NAMES,
    STATE_TAG,
    TS_RESERVED,
    commonTypeName,
    invalidTypeName,
    kindTypeName,
    makeTypeName,
    pairTypeName,
    stateTypeName,
} from './naming.js';
import {
    aggregateParamName,
    choiceCheckName,
    choiceChecksTypeName,
    commandStem,
    commandTypeName,
    ensuresName,
    paramsArgName,
    paramsTypeName,
    proposedFieldName,
} from './naming.js';

/**
 * Generated checks (ADR 0020): invariant and requirement expressions translated 1:1 into TypeScript, the postconditions
 * of commands (ADR 0043), and the equality of ADR 0016 per value object, entity and union. Pure functions over the generated types; an invariant or requirement
 * without an expression becomes a slot (`…DeclaredChecks`) that the user's code fills in.
 */

/** An ID or a domain primitive. */
export type DomainPrimitive = ElementOf<'id' | 'primitive'>;
/** A value object or an entity: a type with fields. */
export type Struct = ElementOf<'valueObject' | 'entity'>;
/** An event payload. */
export type Event = ElementOf<'event'>;

/** The type of a value in an expression, resolved against the Typed Model. */
export type Ty =
    | { k: 'prim'; name: PrimitiveName }
    /** An ID or domain primitive. */
    | { k: 'dp'; el: DomainPrimitive }
    /** An enum value, or the discriminator of a union (both are strings). */
    | { k: 'enum' }
    | { k: 'struct'; el: Struct }
    | { k: 'event'; el: Event }
    | { k: 'union'; el: UnionModel }
    | { k: 'list'; elem: Ty }
    | { k: 'opt'; inner: Ty }
    | { k: 'enumType'; el: EnumModel }
    | { k: 'unionType'; el: UnionModel }
    | { k: 'ctx'; name: string }
    /**
     * `before` / `after` in `changes x = …` and `ensures`: the aggregate before / after the outcome; `this` in
     * requirements, choice rules and the aggregate's invariants: the aggregate itself (a `match` subject or a function's
     * argument); a function's parameter of an aggregate's type (named by the aggregate): the aggregate in any state.
     */
    | { k: 'frame'; name: string };

/** What the code of a context module provides to the checks it emits. */
export interface CheckEnv {
    model: DomainModel;
    ctx: string;
    /** The Semantic IR of the model. */
    ir: SemanticIR;
    /** TypeScript type of an element by qualified name, importing its context as a type. */
    typeRef(qname: string): string;
    /** A generated function of an element's context (`equalMoney` of `Common.Money`), importing the context as a value. */
    valueRef(qname: string, name: string): string;
    /** TypeScript type of a field or parameter. */
    fieldType(f: FieldModel): string;
    /** A JSDoc block for a generated declaration (ending with its `@see` line). */
    jsdoc(lines: string[], loc: Location): string[];
}

interface Binding {
    js: string;
    /** TypeScript's syntactic nullishness when definite, regardless of the inferred type. */
    syntacticNullish?: 'always' | 'never';
    /** Whether `js` is already in parentheses as a whole. */
    wrapped?: boolean;
    /** For a string literal: its text as written. */
    literal?: string;
    /** For a `wrapped` binding: the expression inside the parentheses. */
    inner?: string;
    /** Whether `inner` can be an operand of `&&` as it is (it is not a `||`). */
    tight?: boolean;
    /** For `this`, `before` and `after`: the aggregate, and the (kind, state) pairs its TypeScript type can be in here. */
    aggregate?: AggregateTags;
}

/** One way an aggregate can be where an expression reads it: its kind, its state before and after the command. */
interface PairTag {
    kind?: string;
    from?: string;
    to?: string;
}

/**
 * The (kind, state) pairs an aggregate value can be in where an expression reads it: `match (this)` tests only the
 * states (on `side`) or kinds among them, so TypeScript narrows without a comparison it rejects. The bindings of one
 * `group` (`before` and `after` of one outcome) narrow together.
 */
interface AggregateTags {
    agg: AggregateModel;
    pairs: readonly PairTag[];
    side: 'from' | 'to';
    group: object;
}

/** `this`, `before` (`side` `from`) or `after` (`to`) read from `js`: an aggregate in one of `pairs`. */
export const aggregateBinding = (js: string, agg: AggregateModel, pairs: readonly PairTag[], side: 'from' | 'to' = 'from', group: object = {}): Binding => ({
    js,
    aggregate: { agg, pairs, side, group },
});

/** The pairs of an aggregate taking a command: for each of `kinds` (`undefined` without kinds), in each of its sources. */
export const sourcePairs = (agg: AggregateModel, kinds: readonly (string | undefined)[], sources: (kind: string | undefined) => readonly string[]): PairTag[] =>
    kinds.flatMap((kind) =>
        agg.states.length
            ? [...new Set(sources(kind))].map((from) => ({ ...(kind !== undefined && { kind }), from }))
            : [{ ...(kind !== undefined && { kind }) }],
    );

/** The kinds a command is for: its own, or every kind (`[undefined]` without kinds). */
const kindsOfCommand = (agg: AggregateModel, c: CommandModel): (string | undefined)[] =>
    c.kind ? [c.kind] : agg.kinds.length ? agg.kinds.map((k) => k.name) : [undefined];
type TypedBinding = Binding & { ty: Ty };

/** `!x`, with parentheses unless `x` already has them. */
export const negate = (b: Binding): string => (b.wrapped ? `!${b.js}` : `!(${b.js})`);

/** `x` as an operand of `&&`: without its parentheses when it does not need them. */
const andOperand = (b: Binding): string => (b.tight && b.inner !== undefined ? b.inner : b.js);

type Scope = Map<string, Binding>;

/** Names a lambda variable must not take, besides the variables in scope and the check's parameters (ADR 0028). */
const NOT_LAMBDA_NAMES: ReadonlySet<string> = new Set([
    ...TS_RESERVED,
    // the names the module imports from the runtime (other contexts are added per model)
    ...RUNTIME_NAMES,
    // the globals the translated expressions use
    'Number',
    'RegExp',
    // the variables of the check functions around the expression
    'checks',
    'violated',
]);

const BASE: Record<PrimitiveName, string> = {
    String: 'string',
    Int: 'number',
    Decimal: 'Decimal',
    Bool: 'boolean',
    Timestamp: 'Timestamp',
    UUID: 'string',
    Date: 'PlainDate',
    Time: 'PlainTime',
    YearMonth: 'PlainYearMonth',
    DateTime: 'PlainDateTime',
    ZonedDateTime: 'ZonedDateTime',
    TimeZone: 'TimeZone',
};

export const equalName = (el: { name: string }): string => `equal${el.name}`;
export const checkName = (typeName: string): string => `check${typeName}`;
export const checkWithName = (typeName: string): string => `check${typeName}With`;
export const declaredChecksName = (typeName: string): string => `${typeName}DeclaredChecks`;
export const makeName = (p: { name: string }): string => `make${p.name}`;
export const makeWithName = (p: { name: string }): string => `make${p.name}With`;
/** `checkConfirmOrderRequires`: the first requirement of a command that does not hold. */
export const requiresName = (commandType: string): string => `check${commandType}Requires`;
export const requiresWithName = (commandType: string): string => `check${commandType}RequiresWith`;
export const declaredRequiresName = (commandType: string): string => `${commandType}DeclaredRequires`;

/** Test-only count of expression nodes compiled without a corresponding Semantic IR expression. */
export let irMisses = 0;
export let irSymbolMisses = 0;
export const resetIrMisses = (): void => {
    irMisses = 0;
    irSymbolMisses = 0;
};

/** Whether an element's or state's invariants include one without an expression (a slot). */
export const hasDeclared = (invs: readonly { readonly expr?: ExprModel }[]): boolean => invs.some((i) => !i.expr);

/** The form of a UUID (RFC 9562): 8-4-4-4-12 hexadecimal digits, in either case, of any version. */
export const UUID_PATTERN = '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$';

/** The invariant that a value of an ID or domain primitive on `UUID` is a UUID (ADR 0028, decision 1). */
const UUID_INVARIANT: InvariantModel = {
    name: 'uuid',
    source: 'the form of a UUID (RFC 9562): 8-4-4-4-12 hexadecimal digits, in either case, of any version',
    expr: { k: 'matches', operand: { k: 'name', name: 'value' }, pattern: UUID_PATTERN },
};

const syntheticUuidExpressions = new Set<ExprModel>([UUID_INVARIANT.expr!, ...(UUID_INVARIANT.expr!.k === 'matches' ? [UUID_INVARIANT.expr!.operand] : [])]);

/**
 * The invariants that the constructor of an ID or domain primitive checks: on a `UUID` base, the generated `'uuid'`
 * first (the form the other invariants assume), then those of the model (none is named `uuid`, M002).
 */
export const primitiveInvariants = (p: DomainPrimitive): readonly InvariantModel[] => (p.base === 'UUID' ? [UUID_INVARIANT, ...p.invariants] : p.invariants);

export const INTEGER_INVARIANT = { name: 'integer', source: 'value is an integer' } as const;

export const primitiveInvariantNames = (p: DomainPrimitive): string[] => [
    ...(p.base === 'Int' ? [INTEGER_INVARIANT.name] : []),
    ...primitiveInvariants(p).map((i) => i.name),
];
/** Every invariant of an aggregate: the common ones, those of each state and those of each kind. */
export const aggregateInvariants = (agg: AggregateModel): InvariantModel[] => [
    ...agg.invariants,
    ...agg.states.flatMap((s) => s.invariants),
    ...agg.kinds.flatMap((k) => k.invariants),
];

/** Every invariant of a union: those of each variant. */
export const unionInvariants = (u: UnionModel): InvariantModel[] => u.variants.flatMap((v) => v.invariants);

export function fieldTy(model: DomainModel, f: FieldModel): Ty {
    const base = baseTy(model, f);
    switch (f.cardinality) {
        case 'one':
            return base;
        case 'optional':
            return { k: 'opt', inner: base };
        default:
            return { k: 'list', elem: base };
    }
}

function baseTy(model: DomainModel, f: FieldModel): Ty {
    if (f.type.kind === 'primitive') return { k: 'prim', name: f.type.name };
    const el = elementOf(model, f.type.ref);
    switch (el?.kind) {
        case 'id':
        case 'primitive':
            return { k: 'dp', el };
        case 'enum':
            return { k: 'enum' };
        case 'valueObject':
        case 'entity':
            return { k: 'struct', el };
        case 'union':
            return { k: 'union', el };
        case 'verified':
            return baseTy(model, { ...f, type: el.verified.of }); // a verified value is a value of its base
        default:
            throw new Error(`no value type for field '${f.name}'`);
    }
}

/** Translate an IR checked type into the type used by the expression compiler. */
export function tyFromIr(env: CheckEnv, type: { name: string; cardinality: string }): Ty {
    let base: Ty;
    const el = elementOf(env.model, type.name);
    if (!el) {
        const primitiveNames: readonly PrimitiveName[] = [
            'String',
            'Int',
            'Decimal',
            'Bool',
            'Timestamp',
            'UUID',
            'Date',
            'Time',
            'YearMonth',
            'DateTime',
            'ZonedDateTime',
            'TimeZone',
        ];
        if (!primitiveNames.some((name) => name === type.name)) throw new Error(`unknown IR type '${type.name}'`);
        base = { k: 'prim', name: primitiveNames.find((name) => name === type.name)! };
    } else {
        switch (el.kind) {
            case 'id':
            case 'primitive':
                base = { k: 'dp', el };
                break;
            case 'enum':
                base = { k: 'enum' };
                break;
            case 'valueObject':
            case 'entity':
                base = { k: 'struct', el };
                break;
            case 'event':
                base = { k: 'event', el };
                break;
            case 'union':
                base = { k: 'union', el };
                break;
            case 'aggregate':
                // a function's aggregate parameter (`o: Order`): read as `before` / `after` / `this` are
                base = { k: 'frame', name: el.name };
                break;
            case 'verified':
                return tyFromIr(env, { name: el.verified.of.kind === 'primitive' ? el.verified.of.name : el.verified.of.ref, cardinality: type.cardinality });
            default:
                throw new Error(`unsupported IR declaration type '${type.name}'`);
        }
    }
    if (type.cardinality === 'optional') return { k: 'opt', inner: base };
    if (type.cardinality === 'many' || type.cardinality === 'nonEmpty') return { k: 'list', elem: base };
    return base;
}

/** The base primitive of a scalar type, if it is one. */
function primOf(t: Ty): PrimitiveName | undefined {
    if (t.k === 'prim') return t.name;
    if (t.k === 'dp') return t.el.base;
    return undefined;
}

const strip = (t: Ty): Ty => (t.k === 'opt' ? t.inner : t);

/**
 * A value for `<`, `==`, ranges: Decimals are compared by `decimalCompare`; dates and times are their canonical text,
 * which orders as they do (ADR 0038), so a string literal compared with one is written in its canonical form.
 */
function scalar(b: TypedBinding, other?: TypedBinding): string {
    const p = other && primOf(strip(other.ty));
    if (b.literal !== undefined && isTemporal(p)) return quote(canonicalTemporal(p, b.literal) ?? b.literal);
    return b.js;
}

const isDecimal = (b: TypedBinding): boolean => primOf(strip(b.ty)) === 'Decimal';
const isZoned = (b: TypedBinding): boolean => primOf(strip(b.ty)) === 'ZonedDateTime';
const compare = (a: TypedBinding, b: TypedBinding, op: string): string =>
    isDecimal(a) || isDecimal(b)
        ? `decimalCompare(${isDecimal(a) ? a.js : `String(${a.js})`}, ${isDecimal(b) ? b.js : `String(${b.js})`}) ${op} 0`
        : isZoned(a) || isZoned(b) // by instant (ADR 0038)
          ? `zonedCompare(${scalar(a, b)}, ${scalar(b, a)}) ${op} 0`
          : `${scalar(a, b)} ${op} ${scalar(b, a)}`;

export class ExprCompiler {
    /** Counter of temporaries (`$0`, `$1`, …), which no DSL name can collide with. */
    private temp = 0;
    /** The parameters of the check the expression being compiled is in (see `violated`). */
    private params: readonly string[] = [];
    private undefinedParameter = false;
    /** Declared types of fields TypeScript may narrow after a successful assignment check. */
    private narrowed: ReadonlyMap<string, string> = new Map();
    /** Names a lambda variable must not take in this module, other than those of the scope. */
    private readonly notLambda: ReadonlySet<string>;
    private readonly irIndex: ReturnType<typeof exprModelIndex>;

    constructor(
        private readonly env: CheckEnv,
        private readonly ruleAtom?: (expr: Extract<ExprModel, { k: 'ruleState' | 'ruleChange' }>, compiler: ExprCompiler) => string,
    ) {
        const { model, ctx } = env;
        this.irIndex = exprModelIndex(env.ir, model);
        // the other contexts are imported as namespaces, and the equality of this context's types is called by name
        const equalities = elementsIn(model, ctx)
            .filter((el) => el.kind === 'valueObject' || el.kind === 'entity' || el.kind === 'union')
            .map((el) => equalName(el));
        this.notLambda = new Set([...NOT_LAMBDA_NAMES, ...contextNames(model), ...equalities]);
    }

    /**
     * The condition under which `e`, an invariant or a requirement, is violated: `!(e)`, or `A && !B` for an implication
     * `A implies B` (ADR 0028) or `!(A) || B`, which is the same condition without the double negation. `params` are the parameters of
     * the check it is in, which lambda variables do not shadow.
     */
    violated(e: ExprModel, scope: Scope, params: readonly string[], narrowed: ReadonlyMap<string, string> = new Map()): string {
        this.params = params;
        this.narrowed = narrowed;
        try {
            this.undefinedParameter = params.includes('undefined');
            if (e.k === 'binary' && e.op === 'implies') return `${andOperand(this.compile(e.left, scope))} && ${negate(this.compile(e.right, scope))}`;
            // `!(A) || B`, the implication of the TS-like syntax: violated when `A && !B`
            if (e.k === 'binary' && e.op === 'or' && e.left.k === 'not')
                return `${andOperand(this.compile(e.left.operand, scope))} && ${negate(this.compile(e.right, scope))}`;
            return negate(this.compile(e, scope));
        } finally {
            this.narrowed = new Map();
            this.undefinedParameter = false;
        }
    }

    /** `e` compiled in `scope` within a check whose parameters are `params` (which lambda variables do not shadow). */
    compileIn(e: ExprModel, scope: Scope, params: readonly string[]): TypedBinding {
        this.params = params;
        return this.compileWithParameters(e, scope, params);
    }

    /** Track parameters even when an inner DSL binding reads a property under the same name. */
    compileWithParameters(e: ExprModel, scope: Scope, params: readonly string[]): TypedBinding {
        this.undefinedParameter = params.includes('undefined');
        try {
            return this.compile(e, scope);
        } finally {
            this.undefinedParameter = false;
        }
    }

    /** The source text of an expression, as the IR records it. */
    sourceOf(e: ExprModel): string | undefined {
        return this.irNode(e)?.source;
    }

    /**
     * The TypeScript name of a lambda variable: its name in `.dt` (`item`), or with a number (`item2`) when that clashes
     * with a variable in scope, a parameter of the check, a reserved word or a name the module imports.
     */
    private lambdaName(name: string, scope: Scope, more: readonly string[] = []): string {
        const used = new Set([...this.params, ...more]);
        for (const b of scope.values()) {
            const root = /^[A-Za-z_$][\w$]*/.exec(b.js);
            if (root) used.add(root[0]);
        }
        const free = (n: string): boolean => !used.has(n) && !this.notLambda.has(n);
        if (free(name)) return name;
        let i = 2;
        while (!free(`${name}${i}`)) i++;
        return `${name}${i}`;
    }

    /** `a == b` by the equality of ADR 0016, for two values of type `t` (and `u` on the right, for numbers). */
    equal(t: Ty, a: string, b: string, u: Ty = t): string {
        const s = strip(t);
        if (t.k === 'opt' || u.k === 'opt') return `sameOptional(${a}, ${b}, ${this.equalFn(s, strip(u))})`;
        if (t.k === 'list') return `sameList(${a}, ${b}, ${this.equalFn(t.elem)})`;
        if (s.k === 'struct' || s.k === 'union') return `${this.env.valueRef(s.el.id, equalName(s.el))}(${a}, ${b})`;
        const pa = primOf(s);
        const pb = primOf(strip(u));
        if (pa === 'Decimal' || pb === 'Decimal')
            return `decimalCompare(${pa === 'Decimal' ? a : `String(${a})`}, ${pb === 'Decimal' ? b : `String(${b})`}) === 0`;
        return `${a} === ${b}`;
    }

    /** `a != b` by the equality of ADR 0016: the negation of {@link ExprCompiler.equal}. */
    differs(t: Ty, a: string, b: string, u: Ty = t): string {
        if (scalarEquality(t, u)) return `${a} !== ${b}`;
        const same = this.equal(t, a, b, u);
        // `decimalCompare(…) === 0`; the others are calls
        return same.endsWith(' === 0') ? `${same.slice(0, -' === 0'.length)} !== 0` : `!${same}`;
    }

    /** A function `(x, y) => boolean` for the equality of type `t`. */
    equalFn(t: Ty, u: Ty = t): string {
        if (t.k === 'struct' || t.k === 'union') return this.env.valueRef(t.el.id, equalName(t.el));
        const [x, y] = [`$${this.temp++}`, `$${this.temp++}`];
        return `(${x}: ${this.tsType(t)}, ${y}: ${this.tsType(u)}) => ${this.equal(t, x, y, u)}`;
    }

    private tsType(t: Ty): string {
        switch (t.k) {
            case 'prim':
                return BASE[t.name];
            case 'dp':
            case 'struct':
            case 'event':
            case 'union':
                return this.env.typeRef(t.el.id);
            case 'list':
                return `readonly (${this.tsType(t.elem)})[]`;
            case 'opt':
                return `${this.tsType(t.inner)} | undefined`;
            default:
                return 'string';
        }
    }

    compile(e: ExprModel, scope: Scope): TypedBinding {
        const result = this.compileNode(e, scope);
        // the generator's own UUID invariant has no source: `matches(value, …)` is a Bool over the UUID's text
        if (syntheticUuidExpressions.has(e)) return { ...result, ty: { k: 'prim', name: e.k === 'matches' ? 'Bool' : 'UUID' } };
        // `[]` has no element type of its own (the checker types it by what it is placed in or compared with)
        const type = this.irTy(e) ?? (e.k === 'list' && !e.items.length ? ({ k: 'list', elem: { k: 'enum' } } as const) : undefined);
        if (!type) throw new Error(`expression '${this.irNode(e)?.source ?? e.k}' has no IR type`);
        return { ...result, ty: type };
    }

    /** Also used directly for branch results, where absence on its own has no IR value type. */
    private compileNode(e: ExprModel, scope: Scope): Binding {
        const irNode = this.irNode(e);
        if (this.env.ir && !irNode && !syntheticUuidExpressions.has(e)) irMisses++;
        if (this.env.ir && (e.k === 'name' || e.k === 'member') && !irNode?.symbol && !syntheticUuidExpressions.has(e)) irSymbolMisses++;
        const bool = (js: string): Binding => ({ js });
        const neverNullish = (b: Binding): Binding => ({ ...b, syntacticNullish: 'never' });
        /** `(js)`; `loose` when `js` is a `||` at the top. */
        const wrapped = (js: string, loose = false): Binding => ({ ...bool(`(${js})`), wrapped: true, inner: js, tight: !loose });
        /** The body of an arrow function, which needs no parentheses. */
        const body = (b: Binding): string => b.inner ?? b.js;
        switch (e.k) {
            case 'ruleState':
            case 'ruleChange': {
                if (!this.ruleAtom) throw new Error('Rule atoms do not compile as aggregate expressions.');
                const atom = wrapped(this.ruleAtom(e, this), true);
                // A state test emits a call or conjunction. A change test negates a call to sameOptional.
                return e.k === 'ruleChange' ? neverNullish(atom) : atom;
            }
            case 'bool':
                return neverNullish({ js: String(e.value) });
            case 'null':
                // `void 0` produces absence even in a scope that shadows `undefined`. TypeScript classifies its syntax as never nullish.
                if (this.undefinedParameter || [...scope.values()].some((b) => /^undefined\b/.test(b.js))) return neverNullish({ js: 'void 0' });
                return { js: 'undefined', syntacticNullish: 'always' };
            case 'int':
                return neverNullish({ js: e.value < 0 ? `(${e.value})` : String(e.value) });
            case 'decimal':
                return neverNullish({ js: quote(e.value) });
            case 'string':
                return neverNullish({ js: quote(e.value), literal: e.value });
            case 'name':
                return this.name(e, scope);
            case 'member':
                return this.member(e, scope);
            case 'not':
                return neverNullish(bool(negate(this.compile(e.operand, scope))));
            case 'exists':
                return neverNullish(wrapped(`${this.compileNode(e.operand, scope).js} != null`));
            case 'count':
            case 'length': {
                const value = this.compile(e.k === 'count' ? e.collection : e.operand, scope);
                return { js: e.k === 'length' && primOf(strip(value.ty)) === 'String' ? `Array.from(${value.js}).length` : `${value.js}.length` };
            }
            case 'matches':
                return bool(`${regex(e.pattern)}.test(${this.compile(e.operand, scope).js})`);
            case 'round': {
                // half-even to `n` digits: a division by one at scale `n`; `n` is an Int literal of 0 or more (M009)
                if (e.scale.k !== 'int') throw new Error(`'.round(n)' has no Int literal scale`);
                return { js: `decimalDiv(String(${this.compile(e.operand, scope).js}), '1', ${e.scale.value})` };
            }
            case 'match': {
                const s = this.compile(e.subject, scope);
                if (s.aggregate) return this.matchAggregate(e, s, s.aggregate, scope);
                const u = strip(s.ty);
                const subject = `$${this.temp++}`;
                if (u.k === 'enum') {
                    // Use the declared enum even when TypeScript knows the subject is a particular literal.
                    const declared = this.irNode(e.subject)!.type!.name;
                    const type = this.env.typeRef(declared);
                    const cases = e.cases.map((c) => `${c.names.map((name) => `case '${name}':`).join(' ')} return ${this.compileNode(c.body, scope).js};`);
                    return {
                        js: `(() => { const ${subject} = ${s.js} as ${type}; switch (${subject}) { ${cases.join(' ')} default: return $unexpectedMatch(${quote(declared)}, ${subject}); } })()`,
                    };
                }
                if (u.k !== 'union') throw new Error('Expected a union match subject.');
                // Nested conditionals narrow the discriminator in TypeScript and let bindings read variant fields.
                const tag = u.el.discriminator;
                const arms = e.cases.map((c) => {
                    const inner: Scope = new Map([...scope, ...c.bindings.map((b): [string, Binding] => [b, { js: `${subject}.${b}` }])]);
                    return { test: c.names.map((name) => `${subject}?.${tag} === '${name}'`).join(' || '), js: this.compileNode(c.body, inner).js };
                });
                const fallback = `$unexpectedMatch(${quote(u.el.id)}, ${subject}, ${quote(tag)})`;
                const js = arms.reduceRight((rest, a) => `${a.test} ? ${a.js} : ${rest}`, fallback);
                return { js: `(() => { const ${subject} = ${s.js}; return ${js}; })()` };
            }
            case 'call': {
                // a function of this context by its name, of a shared context through that context
                const id = this.irNode(e)?.symbol?.id ?? e.name;
                const dot = id.lastIndexOf('.');
                const fn = dot >= 0 && id.slice(0, dot) !== this.env.ctx ? this.env.valueRef(id, e.name) : e.name;
                return { js: `${fn}(${e.args.map((a) => this.compile(a, scope).js).join(', ')})` };
            }
            case 'list':
                return neverNullish({ js: `[${e.items.map((i) => `${i.spread ? '...' : ''}${this.compile(i.value, scope).js}`).join(', ')}]` });
            case 'listMethod': {
                const c = this.compile(e.collection, scope);
                const p = e.param !== undefined ? this.lambdaName(e.param, scope) : `$${this.temp++}`;
                const b = e.param !== undefined && e.body ? this.compile(e.body, new Map([...scope, [e.param, { js: p }]])).js : p;
                if (e.method !== 'sum') return { js: `${c.js}.${e.method}((${p}) => ${b})` };
                const s = `$${this.temp++}`;
                const sum = this.irTy(e);
                return sum?.k === 'prim' && sum.name === 'Decimal'
                    ? { js: `${c.js}.reduce((${s}, ${p}) => decimalAdd(${s}, String(${b})), '0')` }
                    : { js: `${c.js}.reduce((${s}, ${p}) => ${s} + ${b}, 0)` };
            }
            case 'conditional': {
                const test = this.compile(e.test, scope);
                const yes = this.compileNode(e.ifTrue, scope);
                const no = this.compileNode(e.ifFalse, scope);
                const result = wrapped(`${test.js} ? ${yes.js} : ${no.js}`, true);
                return yes.syntacticNullish && yes.syntacticNullish === no.syntacticNullish ? { ...result, syntacticNullish: yes.syntacticNullish } : result;
            }
            case 'range': {
                const v = this.compile(e.operand, scope);
                const lo = this.compile(e.lower, scope);
                const hi = this.compile(e.upper, scope);
                return wrapped(`${compare(lo, v, '<=')} && ${compare(v, hi, '<=')}`);
            }
            case 'quantifier': {
                const c = this.compile(e.collection, scope);
                const p = this.lambdaName(e.param, scope);
                if (
                    e.quantifier === 'all' &&
                    e.body.k === 'quantifier' &&
                    e.body.quantifier === 'all' &&
                    e.param !== e.body.param &&
                    JSON.stringify(e.collection) === JSON.stringify(e.body.collection) &&
                    e.body.body.k === 'binary' &&
                    e.body.body.op === 'eq'
                ) {
                    const leftPath = memberPath(e.body.body.left),
                        rightPath = memberPath(e.body.body.right);
                    const keyPath = leftPath?.[0] === e.param ? leftPath : rightPath?.[0] === e.param ? rightPath : undefined;
                    const otherPath = keyPath === leftPath ? rightPath : leftPath;
                    if (keyPath && otherPath?.[0] === e.body.param && keyPath.slice(1).join('.') === otherPath.slice(1).join('.')) {
                        const key = this.compile(e.body.body.left, new Map([...scope, [e.param, { js: p }], [e.body.param, { js: p }]]));
                        if (scalarSetType(key.ty)) return neverNullish(bool(`new Set(${c.js}.map((${p}) => ${scalarSetKey(key.ty, key.js)})).size <= 1`));
                    }
                }
                const b = this.compile(e.body, new Map([...scope, [e.param, { js: p }]]));
                return bool(`${c.js}.${e.quantifier === 'all' ? 'every' : 'some'}((${p}) => ${body(b)})`);
            }
            case 'contains': {
                const c = this.compile(e.collection, scope);
                const x = this.compile(e.element, scope);
                const elem = c.ty.k === 'list' ? c.ty.elem : c.ty;
                const v = `$${this.temp++}`;
                return bool(`${c.js}.some((${v}) => ${this.equal(elem, v, x.js, x.ty)})`);
            }
            case 'unique': {
                const c = this.compile(e.collection, scope);
                const elem = c.ty.k === 'list' ? c.ty.elem : c.ty;
                if (!e.param) {
                    if (scalarSetType(elem))
                        return neverNullish(bool(`new Set(${c.js}.map(($value) => ${scalarSetKey(elem, '$value')})).size === ${c.js}.length`));
                    return bool(`distinct(${c.js}, ${this.equalFn(elem)})`);
                }
                // the keys of two elements: the parameter as `x` and as `x2`
                const a = this.lambdaName(e.param, scope);
                const b = this.lambdaName(e.param, scope, [a]);
                const left = new Map([...scope, [e.param, { js: a }]]);
                const right = new Map([...scope, [e.param, { js: b }]]);
                const same = e.keys.map((k) => {
                    const l = this.compile(k, left);
                    return this.equal(l.ty, l.js, this.compile(k, right).js);
                });
                if (e.keys.length === 1) {
                    const l = this.compile(e.keys[0]!, left);
                    if (scalarSetType(l.ty)) return neverNullish(bool(`new Set(${c.js}.map((${a}) => ${scalarSetKey(l.ty, l.js)})).size === ${c.js}.length`));
                }
                return bool(`distinct(${c.js}, (${a}, ${b}) => ${same.join(' && ')})`);
            }
            case 'binary': {
                const l = this.compile(e.left, scope);
                const r = this.compile(e.right, scope);
                switch (e.op) {
                    case 'and':
                        return wrapped(`${l.js} && ${r.js}`);
                    case 'or':
                        return wrapped(`${l.js} || ${r.js}`, true);
                    case 'implies':
                        return wrapped(`${negate(l)} || ${r.js}`, true);
                    case 'eq':
                        return this.comparisonEqual(e, l, r, wrapped);
                    case 'ne':
                        return neverNullish(bool(negate(this.comparisonEqual(e, l, r, wrapped))));
                    case 'lt':
                    case 'le':
                    case 'gt':
                    case 'ge':
                        return neverNullish(wrapped(compare(l, r, BINARY_OP_TEXT[e.op])));
                    case 'coalesce': {
                        // Match specialization and the shadow-safe spelling of null can leave an operand whose
                        // syntax is uniformly nullish or non-nullish. A call lets TypeScript accept the fallback.
                        const left = l.syntacticNullish && hasNullResult(e.left) ? `(() => ${l.js})()` : l.js;
                        return wrapped(`${left} ?? ${r.js}`);
                    }
                    case 'add':
                    case 'sub':
                    case 'mul':
                    case 'div': {
                        // Int arithmetic is JavaScript's; a Decimal is a string, computed exactly by the runtime
                        if (!isDecimal(l) && !isDecimal(r)) return neverNullish(wrapped(`${l.js} ${BINARY_OP_TEXT[e.op]} ${r.js}`, e.op !== 'mul'));
                        const fn = { add: 'decimalAdd', sub: 'decimalSub', mul: 'decimalMul', div: 'decimalDiv' }[e.op];
                        const scale = e.op === 'div' ? `, ${this.irNode(e)?.type?.scale ?? 0}` : '';
                        return { js: `${fn}(String(${l.js}), String(${r.js})${scale})` };
                    }
                }
            }
        }
    }

    /**
     * `match (this) { State { f } => e, … }` (and over `before`, `after`): conditionals on the state (`STATE_TAG`) or
     * the kind (`KIND_TAG`), which TypeScript narrows, over the cases the aggregate can be in here only (one case is
     * its body alone); a binding reads the field of the aggregate, and in a case the subject is in that state or kind.
     */
    private matchAggregate(e: Extract<ExprModel, { k: 'match' }>, s: TypedBinding, tags: AggregateTags, scope: Scope): Binding {
        const { agg, side } = tags;
        const isState = (n: string): boolean => agg.states.some((x) => x.name === n);
        const byKind = e.cases.every((c) => !c.names.some(isState));
        const tag = byKind ? KIND_TAG : STATE_TAG;
        const tagOf = (p: PairTag): string | undefined => (byKind ? p.kind : p[side]);
        const possible = new Set(tags.pairs.map(tagOf));
        const cases = e.cases.flatMap((c) => {
            const names = c.names.filter((name) => possible.has(name));
            return names.length ? [{ ...c, names }] : [];
        });
        if (!cases.length) throw new Error(`'match (${this.sourceOf(e.subject) ?? ''})' has no case the aggregate can be in`);
        const arms = cases.map((c) => {
            // in the case: the pairs of its state or kind, for the subject and the bindings that narrow with it
            const pairs = tags.pairs.filter((p) => c.names.includes(tagOf(p) ?? ''));
            const inner: Scope = new Map([
                ...[...scope].map(([name, b]): [string, Binding] =>
                    b.aggregate?.group === tags.group ? [name, { ...b, aggregate: { ...b.aggregate, pairs } }] : [name, b],
                ),
                ...c.bindings.map((b): [string, Binding] => [b, { js: `${s.js}.${b}` }]),
            ]);
            return { test: c.names.map((name) => `${s.js}.${tag} === '${name}'`).join(' || '), body: this.compileNode(c.body, inner) };
        });
        if (possible.size === 1) {
            return arms[0]!.body;
        }
        const fallback = `$unexpectedMatch(${quote(agg.id)}, ${s.js}, ${quote(tag)})`;
        const js = arms.reduceRight((rest, a) => `${a.test} ? ${a.body.js} : ${rest}`, fallback);
        return { js: `(${js})`, wrapped: true, inner: js, tight: false };
    }

    /** Whether an expression reads `this`, the aggregate itself (as a `match` subject). */
    readsSelf(e: ExprModel): boolean {
        if (e.k === 'name' && e.name === 'this' && this.irNode(e)?.symbol?.kind === 'frame') return true;
        return exprChildren(e).some((x) => this.readsSelf(x));
    }

    private irNode(e: ExprModel): ReturnType<typeof exprModelIndex> extends Map<ExprModel, infer T> ? T | undefined : never {
        return this.irIndex.get(e);
    }

    private irTy(e: ExprModel): Ty | undefined {
        const node = this.irNode(e);
        // `before` / `after` have no IR type: the frame symbol says which aggregate they are
        if (node?.symbol?.kind === 'frame') return { k: 'frame', name: node.symbol.name };
        if (node?.type) {
            if (node.type.tag === true) return { k: 'enum' };
            return tyFromIr(this.env, node.type);
        }
        const symbol = node?.symbol;
        if (symbol?.kind === 'type') {
            const el = elementOf(this.env.model, symbol.id);
            if (el?.kind === 'enum') return { k: 'enumType', el };
            if (el?.kind === 'union') return { k: 'unionType', el };
        }
        if (symbol?.kind === 'context') return { k: 'ctx', name: symbol.id };
        return undefined;
    }

    /**
     * `l == r` by the IR's comparison fact (ADR 0016): structural comparisons (value objects, owned entities, unions)
     * call the element's equality function, the others compare scalars. Optional operands compare by presence first.
     * The IR types a guarded operand as present. Lists keep `equal()`'s `sameList` form.
     */
    private comparisonEqual(e: Extract<ExprModel, { k: 'binary' }>, l: TypedBinding, r: TypedBinding, wrapped: (js: string) => Binding): Binding {
        const comparison = this.irNode(e)?.comparison;
        if (!comparison || comparison === 'notComparable') throw new Error(`'${this.irNode(e)?.source ?? '=='}' has no comparable IR fact`);
        if (l.ty.k === 'opt' || r.ty.k === 'opt') return wrapped(this.equal(l.ty, scalar(l, r), scalar(r, l), r.ty));
        const [t, u] = [strip(l.ty), strip(r.ty)];
        const structural = comparison === 'valueObjectStructural' || comparison === 'unionStructural' || comparison === 'entityStructural';
        if (structural && t.k !== 'list') {
            const s = t.k === 'struct' || t.k === 'union' ? t : u.k === 'struct' || u.k === 'union' ? u : undefined;
            if (!s) throw new Error(`'${this.irNode(e)?.source}' is a ${comparison} comparison without an element type`);
            return wrapped(`${this.env.valueRef(s.el.id, equalName(s.el))}(${scalar(l, r)}, ${scalar(r, l)})`);
        }
        // A preceding changes check can narrow a field to a literal or a subset of its declared type.
        // Widen that field in the comparison to keep strict equality valid in TypeScript.
        const operand = (value: TypedBinding, other: TypedBinding): string => {
            const js = scalar(value, other);
            const declared = this.narrowed.get(value.js);
            return declared ? `(${js} as ${declared})` : js;
        };
        const result = wrapped(this.equal(t, operand(l, r), operand(r, l), u));
        return t.k === 'list' ? result : { ...result, syntacticNullish: 'never' };
    }

    private name(e: Extract<ExprModel, { k: 'name' }>, scope: Scope): Binding {
        const name = e.name;
        const bound = scope.get(name);
        if (bound) return bound;
        const { model } = this.env;
        const symbol = this.irNode(e)?.symbol;
        if (symbol?.kind === 'type') {
            const declared = elementOf(model, symbol.id);
            if (declared?.kind === 'enum' || declared?.kind === 'union') return { js: '' };
        }
        if (symbol?.kind === 'context') return { js: '' };
        throw new Error(`cannot resolve '${name}'`);
    }

    private member(e: Extract<ExprModel, { k: 'member' }>, scope: Scope): Binding {
        const receiver = e.receiver;
        const m = e.member;
        const symbol = this.irNode(e)?.symbol;
        const r = this.compile(receiver, scope);
        const t = strip(r.ty); // an optional receiver is compared with null first (M009), or read with `?.`
        const dot = e.optional ? '?.' : '.';
        const emittedRoot = (node: ExprModel): boolean =>
            node.k === 'name' ? node.name === 'emitted' : node.k === 'member' ? emittedRoot(node.receiver) : false;
        if (emittedRoot(receiver) && symbol?.kind === 'context') return { js: r.js };
        if (emittedRoot(receiver) && symbol?.kind === 'type' && elementOf(this.env.model, symbol.id)?.kind === 'event')
            return { js: `${r.js}[${quote(symbol.id)}]` };
        switch (t.k) {
            case 'ctx': {
                const el = symbol?.kind === 'type' ? elementOf(this.env.model, symbol.id) : undefined;
                if (el?.kind === 'enum' || el?.kind === 'union') return { js: '' };
                throw new Error(`no enum or union '${t.name}.${m}'`);
            }
            case 'enumType':
            case 'unionType':
                // The IR records which enum value or union tag was resolved at this source location.
                if (symbol?.kind === 'enumValue' || symbol?.kind === 'unionTag') return { js: quote(m), syntacticNullish: 'never' };
                throw new Error(`no enum value or union tag '${m}'`);
            case 'union':
                if (symbol?.kind !== 'discriminator') throw new Error(`union member '${m}' has no discriminator symbol`);
                return { js: `${r.js}${dot}${m}` }; // only the discriminator is accessible (M009)
            case 'frame':
                if (t.name === 'emitted') {
                    const eventId = symbol?.kind === 'type' ? symbol.id : undefined;
                    if (!eventId || elementOf(this.env.model, eventId)?.kind !== 'event') throw new Error(`emitted event '${m}' has no event type symbol`);
                    return { js: `${r.js}[${quote(eventId)}]` };
                }
                // `before.x` / `after.x`: a field of the aggregate (common, of its kind or of its state)
                if (symbol?.kind !== 'field') throw new Error(`'${t.name}.${m}' has no field symbol`);
                return { js: `${r.js}${dot}${m}` };
            case 'event': {
                const separator = symbol?.kind === 'field' ? symbol.id.lastIndexOf('.') : -1;
                const field = separator >= 0 ? t.el.fields.find((x) => x.name === symbol!.id.slice(separator + 1)) : undefined;
                if (!field || (separator >= 0 && symbol!.id.slice(0, separator) !== t.el.id)) throw new Error(`event '${t.el.id}' has no field '${m}'`);
                return { js: `${r.js}${dot}${m}` };
            }
            case 'struct': {
                const separator = symbol?.kind === 'field' ? symbol.id.lastIndexOf('.') : -1;
                const ownerId = separator >= 0 ? symbol!.id.slice(0, separator) : undefined;
                if (ownerId !== t.el.id) throw new Error(`field '${m}' belongs to '${ownerId ?? 'unknown'}', not '${t.el.id}'`);
                const fieldName = separator >= 0 ? symbol!.id.slice(separator + 1) : undefined;
                const f = fieldName ? t.el.fields.find((x) => x.name === fieldName) : undefined;
                if (!f) throw new Error(`'${t.el.name}' has no field '${m}'`);
                return { js: `${r.js}${dot}${m}` };
            }
            default:
                throw new Error(`no field '${m}'`);
        }
    }
}

function hasNullResult(e: ExprModel): boolean {
    if (e.k === 'conditional') return hasNullResult(e.ifTrue) || hasNullResult(e.ifFalse);
    if (e.k === 'match') return e.cases.some((c) => hasNullResult(c.body));
    return e.k === 'null';
}

/** The direct subexpressions of an expression. */
export function exprChildren(e: ExprModel): readonly ExprModel[] {
    switch (e.k) {
        case 'member':
            return [e.receiver];
        case 'not':
        case 'exists':
        case 'length':
        case 'matches':
            return [e.operand];
        case 'round':
            return [e.operand, e.scale];
        case 'binary':
            return [e.left, e.right];
        case 'conditional':
            return [e.test, e.ifTrue, e.ifFalse];
        case 'call':
            return e.args;
        case 'match':
            return [e.subject, ...e.cases.map((c) => c.body)];
        case 'list':
            return e.items.map((i) => i.value);
        case 'listMethod':
            return e.body ? [e.collection, e.body] : [e.collection];
        case 'range':
            return [e.operand, e.lower, e.upper];
        case 'count':
            return [e.collection];
        case 'unique':
            return [e.collection, ...e.keys];
        case 'contains':
            return [e.collection, e.element];
        case 'quantifier':
            return [e.collection, e.body];
        default:
            return [];
    }
}

/** A string literal in single quotes, as the generated code writes them (ADR 0028). */
export function quote(text: string): string {
    // JSON's escapes are those of a JavaScript string; a `"` needs none between single quotes, a `'` does
    return `'${JSON.stringify(text).slice(1, -1).replace(/\\"/g, '"').replace(/'/g, "\\'")}'`;
}

/** Translate portable shorthand classes without nesting classes or changing escaped backslashes. */
export function portableRegexPattern(pattern: string): string {
    const classes: Record<string, [string, string]> = {
        d: ['[0-9]', '0-9'],
        D: ['[^0-9]', ''],
        s: ['[ \\t\\n\\r\\f\\v]', ' \\t\\n\\r\\f\\v'],
        S: ['[^ \\t\\n\\r\\f\\v]', ''],
        w: ['[A-Za-z0-9_]', 'A-Za-z0-9_'],
        W: ['[^A-Za-z0-9_]', ''],
    };
    let inClass = false;
    let out = '';
    for (let i = 0; i < pattern.length; i++) {
        const char = pattern[i];
        if (char === '\\') {
            const next = pattern[++i];
            if (next === undefined) throw new Error('Trailing backslash in regex');
            const replacement = classes[next];
            if (replacement) {
                if (inClass && !replacement[1]) throw new Error(`\\${next} is not portable inside a character class`);
                out += replacement[inClass ? 1 : 0];
            } else out += `\\${next}`;
        } else {
            if (char === '[' && !inClass) inClass = true;
            else if (char === ']' && inClass) inClass = false;
            out += char;
        }
    }
    return out;
}

/** A Unicode-aware JavaScript regex for the portable subset. */
function regex(pattern: string): string {
    return `new RegExp(${quote(portableRegexPattern(pattern))}, 'u')`;
}

/** A scope with the fields of an element, read from `subject`. */
export function fieldScope(model: DomainModel, subject: string, fields: readonly FieldModel[]): Scope {
    return new Map(fields.map((f) => [f.name, { js: `${subject}.${f.name}` }]));
}

/** The name of the variable holding the value an element's checks look at. */
export const subjectName = (typeName: string): string => {
    const n = camel(typeName);
    return n === 'checks' ? 'subject' : n;
};

/** A parameter list where the parameters the body does not use are prefixed with `_` (for `noUnusedParameters`). */
export function params(list: { name: string; type: string }[], body: string): string {
    return list.map((p) => `${new RegExp(`(^|[^\\w$.])${p.name}\\b`).test(body) ? p.name : `_${p.name}`}: ${p.type}`).join(', ');
}

/** An invariant of a checked value: its expression compiled in `scope`, or (declared) a call of its slot. */
export interface CheckItem {
    name: string;
    /** The condition under which it is violated; absent for an invariant declared without an expression. */
    violated?: string;
    /** For a declared invariant: the arguments its slot takes. */
    args?: string;
    /** Wraps the statement, e.g. `if (x.kind === 'Card') { … }` for the invariants of a union variant. */
    guard?: string;
}

/** The statements that collect the violated invariants of `items` into `violated`. */
export function collect(items: CheckItem[], indent: string): string[] {
    return items.map((i) => {
        const cond = i.violated ?? `!checks.${i.name}(${i.args})`;
        return `${indent}if (${i.guard ? `${i.guard} && ` : ''}${cond}) violated.push('${i.name}');`;
    });
}

const isIntegerField = (f: FieldModel): boolean => f.type.kind === 'primitive' && f.type.name === 'Int';

export const integerFieldInvariants = (fields: readonly FieldModel[]) =>
    fields.filter(isIntegerField).map((field) => ({
        field,
        name: `integer.${field.name}`,
        source: `${field.name} contains only integers`,
    }));

/** The implicit integrality checks of fields and parameters written with the built-in Int type. */
export function integerFields(
    fields: readonly FieldModel[],
    subject: string,
    guard?: string,
): (CheckItem & { field: string; violated: string; source: string })[] {
    return integerFieldInvariants(fields).map(({ field, name, source }) => {
        const value = `${subject}.${field.name}`;
        const violated =
            field.cardinality === 'one'
                ? `!Number.isInteger(${value})`
                : field.cardinality === 'optional'
                  ? `${value} != null && !Number.isInteger(${value})`
                  : `!${value}.every(Number.isInteger)`;
        return { name, field: field.name, source, violated, ...(guard && { guard }) };
    });
}

export const hasIntegerFields = (fields: readonly FieldModel[]): boolean => fields.some(isIntegerField);

export const aggregateHasIntegerFields = (agg: AggregateModel): boolean =>
    hasIntegerFields(agg.fields) || agg.states.some((s) => hasIntegerFields(s.fields)) || agg.kinds.some((k) => hasIntegerFields(k.fields));

/** Compiles the expressed invariants among `invs` in `scope`; declared ones call their slot with `args`. */
export function items(compiler: ExprCompiler, invs: readonly InvariantModel[], scope: Scope, args: string, guard?: string): CheckItem[] {
    return invs.map((i) => ({ name: i.name, ...(i.expr ? { violated: compiler.violated(i.expr, scope, [args]) } : { args }), ...(guard && { guard }) }));
}

/**
 * The requirement scope of a command: the aggregate's fields it sees (from `subject`) and its parameters, read from the
 * parameters object `params`.
 */
export function requirementScope(model: DomainModel, agg: AggregateModel, c: CommandModel, subject: string, params: string): Scope {
    const states = agg.states;
    const sources = [...new Set(c.transitions.flatMap((t) => t.from))];
    const first = states.find((s) => s.name === sources[0]);
    const fields = c.factory ? [] : [...agg.fields, ...(first?.fields ?? [])];
    const scope = fieldScope(model, subject, fields);
    if (!c.factory)
        scope.set(
            'this',
            aggregateBinding(
                subject,
                agg,
                sourcePairs(agg, kindsOfCommand(agg, c), () => sources),
            ),
        );
    for (const p of c.params) scope.set(p.name, { js: `${params}.${p.name}` });
    return scope;
}

/** The pairs an aggregate of type `Agg` can be in: each kind in its valid states (ADR 0037). */
const anyPairs = (agg: AggregateModel): PairTag[] =>
    agg.kinds.length
        ? agg.kinds.flatMap((k) =>
              agg.states.length
                  ? agg.states.filter((s) => validStatesFor(agg, k.name).includes(s.name)).map((s) => ({ kind: k.name, from: s.name }))
                  : [{ kind: k.name }],
          )
        : agg.states.map((s) => ({ from: s.name }));

interface Param {
    name: string;
    type: string;
}

/** The states (and kinds) a named command can actually receive, preserving kind–state restrictions in generated checks. */
function namedSubjectType(agg: AggregateModel, c: CommandModel): string {
    if (!agg.kinds.length) {
        if (!agg.states.length) return agg.name;
        const sources = [...new Set(applicableOutcomes(agg, c, '*').flatMap((o) => o.from))];
        return sources.map((from) => stateTypeName(agg, from)).join(' | ') || 'never';
    }
    const kinds = commandKinds(agg, c);
    if (!agg.states.length) return kinds.map((k) => kindTypeName(agg, k)).join(' | ') || 'never';
    const pairs = kinds.flatMap((kind) => applicableOutcomes(agg, c, kind).flatMap((o) => o.from.map((from) => pairTypeName(agg, kind, from))));
    return [...new Set(pairs)].join(' | ') || 'never';
}

/** The fields a decision rule of a command sees for a kind (`'*'` without kinds) and a source state. */
const decisionFields = (agg: AggregateModel, kind: string, from: string | undefined): FieldModel[] => [
    ...agg.fields,
    ...(kindOf(agg, kind)?.fields ?? []),
    ...(agg.states.find((s) => s.name === from)?.fields ?? []),
];

/** Equality guards preserve TypeScript's discriminant narrowing, unlike Array.includes. */
function matchesAny(subject: string, field: string, values: readonly string[]): string | undefined {
    if (!values.length) return undefined;
    return values.map((value) => `${subject}.${field} === '${value}'`).join(' || ');
}

/** A type as the element type of an array (`(A | B)[]`). */
const list = (t: string): string => (/[ |]/.test(t) ? `(${t})` : t);

/** The union of invariant names a check returns (`never` without any). */
const namesType = (names: string[]): string => (names.length ? [...new Set(names)].map((n) => `'${n}'`).join(' | ') : 'never');

/**
 * One outcome of a command from one source state (and for one kind), where its postconditions are checked: `key` is the
 * key of the success value, `outcomeId` the ID of the outcome (for its frame conditions), `contractId` the owner of
 * its `changes x = …` and `ensures` in the IR (the command itself for the shorthand form, whose contract every target
 * shares).
 */
interface EnsuresBranch {
    key: string;
    from: string | undefined;
    to: string | undefined;
    kind: string | undefined;
    outcome: OutcomeModel;
    outcomeId: string;
    contractId: string;
}

/** The outcomes of a command where its postconditions are checked, per source state (and kind). */
function ensuresBranches(agg: AggregateModel, c: CommandModel): EnsuresBranch[] {
    const stateful = agg.states.length > 0;
    if (c.legacy) {
        // the shorthand form: one outcome per target, keyed by it (by the aggregate's name without states), for each
        // kind that has the command (the fields it carries over are the kind's)
        const kinds: (string | undefined)[] = agg.kinds.length ? commandKinds(agg, c) : [undefined];
        return kinds.flatMap((kind) =>
            outcomesOfCommand(c, stateful).map((o) => ({
                key: o.to || agg.name,
                from: o.from[0],
                to: o.to || undefined,
                kind,
                outcome: o,
                outcomeId: shorthandOutcomeId(c.id, o.to || undefined),
                contractId: c.id,
            })),
        );
    }
    const kinds = agg.kinds.length ? commandKinds(agg, c) : ['*'];
    return kinds.flatMap((kind) =>
        applicableOutcomes(agg, c, kind).flatMap((o) => {
            const owner = c.outcomes.includes(o) ? c.id : onCaseId(kindId(agg.id, kind), c.name);
            const id = outcomeId(owner, o.name);
            return (c.factory || !stateful ? [undefined] : o.from).map((from) => ({
                key: o.name,
                from,
                to: o.to || undefined,
                kind: agg.kinds.length ? kind : undefined,
                outcome: o,
                outcomeId: id,
                contractId: id,
            }));
        }),
    );
}

function proposedFields(agg: AggregateModel, command: CommandModel) {
    return ensuresBranches(agg, command).flatMap((branch) => {
        const { from, to, kind, outcome } = branch;
        const { set, carried } = outcomeFields(agg, command, from, to, outcome, kind);
        return outcome.assignments.filter(({ field }) => [...set, ...carried].some(({ name }) => name === field)).map((assignment) => ({ branch, assignment }));
    });
}

export const hasProposedFields = (agg: AggregateModel, command: CommandModel): boolean => proposedFields(agg, command).length > 0;

/** Whether `ensures` below emits a check for this command. Keep test generation tied to the emitter's branches. */
export function hasEnsuresCheck(model: DomainModel, agg: AggregateModel, c: CommandModel): boolean {
    return ensuresBranches(agg, c).some((branch) => {
        const { outcome, from, to, kind } = branch;
        const { set, carried } = outcomeFields(agg, c, from, to, outcome, kind);
        return (
            outcome.assignments.some((a) => [...set, ...carried].some((f) => f.name === a.field)) ||
            carried.length > 0 ||
            set.some((f) => f.cardinality === 'optional' && !outcome.changes.includes(f.name)) ||
            !!outcome.ensures ||
            kind !== undefined ||
            emitterChecks(model, agg, branch).length > 0
        );
    });
}

/** The stable IDs the generated postcondition checker can emit for this command. */
export function postconditionIds(model: DomainModel, agg: AggregateModel, c: CommandModel): string[] {
    const ids = new Set<string>();
    for (const branch of ensuresBranches(agg, c)) {
        const { set, carried } = outcomeFields(agg, c, branch.from, branch.to, branch.outcome, branch.kind);
        for (const assignment of branch.outcome.assignments) {
            if ([...set, ...carried].some((field) => field.name === assignment.field)) ids.add(changeId(branch.contractId, assignment.field));
        }
        for (const field of carried) ids.add(unchangedId(branch.outcomeId, field.name));
        const listed = new Set(branch.outcome.changes);
        for (const field of set) {
            if (field.cardinality === 'optional' && !listed.has(field.name)) ids.add(unchangedId(branch.outcomeId, field.name));
        }
        if (branch.outcome.ensures) ids.add(ensuresId(branch.contractId));
        if (branch.kind !== undefined) ids.add(c.factory ? changeId(branch.contractId, KIND_TAG) : unchangedId(branch.outcomeId, KIND_TAG));
        for (const check of emitterChecks(model, agg, branch)) ids.add(check.id);
    }
    return [...ids];
}

/** The postcondition IDs checked for one generated outcome branch, grouped by outcome and kind. */
export function postconditionIdsByOutcome(model: DomainModel, agg: AggregateModel, c: CommandModel): Map<string, string[]> {
    const ids = new Map<string, Set<string>>();
    const keyOf = (branch: EnsuresBranch): string => `${branch.kind ?? ''}\0${branch.outcome.name}\0${branch.to ?? ''}`;
    for (const branch of ensuresBranches(agg, c)) {
        const key = keyOf(branch);
        const outcomeIds = ids.get(key) ?? new Set<string>();
        const { set, carried } = outcomeFields(agg, c, branch.from, branch.to, branch.outcome, branch.kind);
        for (const assignment of branch.outcome.assignments) {
            if ([...set, ...carried].some((field) => field.name === assignment.field)) outcomeIds.add(changeId(branch.contractId, assignment.field));
        }
        for (const field of carried) outcomeIds.add(unchangedId(branch.outcomeId, field.name));
        const listed = new Set(branch.outcome.changes);
        for (const field of set) {
            if (field.cardinality === 'optional' && !listed.has(field.name)) outcomeIds.add(unchangedId(branch.outcomeId, field.name));
        }
        if (branch.outcome.ensures) outcomeIds.add(ensuresId(branch.contractId));
        if (branch.kind !== undefined) outcomeIds.add(c.factory ? changeId(branch.contractId, KIND_TAG) : unchangedId(branch.outcomeId, KIND_TAG));
        for (const check of emitterChecks(model, agg, branch)) outcomeIds.add(check.id);
        ids.set(key, outcomeIds);
    }
    return new Map([...ids].map(([key, values]) => [key, [...values]]));
}

/** The emitter roles in the events this generated outcome can actually return. M039 resolves their source. */
function emitterChecks(model: DomainModel, agg: AggregateModel, branch: EnsuresBranch) {
    return branch.outcome.emits
        .filter((emit) => emitApplies(emit, branch.from, branch.to))
        .flatMap((emit) => {
            const event = elementOf(model, emit.event);
            if (event?.kind !== 'event') return [];
            return event.fields.flatMap((field) => {
                const role = field.eventRole;
                if (!role?.fromEmitter) return [];
                const source =
                    role.emitterReference ??
                    (field.target === String(agg.id)
                        ? 'id'
                        : agg.fields.find(
                              (ref) =>
                                  ref.kind === 'references' &&
                                  ref.target === field.target &&
                                  ref.type.kind === 'ref' &&
                                  field.type.kind === 'ref' &&
                                  ref.type.ref === field.type.ref &&
                                  (ref.cardinality === 'one' || ref.cardinality === 'optional'),
                          )?.name);
                if (!source) throw new Error(`Unresolved emitter reference for ${event.id}.${field.name} on ${agg.id}`);
                return [{ emit, field, source, id: `${branch.outcomeId}:emitter:${event.id}.${field.name}` }];
            });
        });
}

/**
 * Whether two values of type `t` (and `u`) are equal exactly when they are `===`: scalars other than Decimals (whose
 * text may differ in trailing zeros), without optional operands.
 */
const scalarEquality = (t: Ty, u: Ty = t): boolean => {
    const scalar = (x: Ty): boolean => x.k !== 'opt' && x.k !== 'list' && x.k !== 'struct' && x.k !== 'union' && primOf(x) !== 'Decimal';
    return scalar(t) && scalar(u);
};

/** Values safe to use as identity-preserving Set keys; Decimal uses value equality, not text identity. */
const scalarSetType = (t: Ty): boolean => t.k === 'dp' || t.k === 'prim' || t.k === 'enum';
const scalarSetKey = (t: Ty, js: string): string => (primOf(strip(t)) === 'Decimal' ? `decimalKey(String(${js}))` : js);
const memberPath = (e: ExprModel): string[] | undefined => {
    if (e.k === 'name') return [e.name];
    if (e.k !== 'member') return undefined;
    const parent = memberPath(e.receiver);
    return parent && [...parent, e.member];
};

/** The conjuncts of an expression: `a && b && c` as `a`, `b`, `c`. */
export const conjuncts = (e: ExprModel): ExprModel[] => (e.k === 'binary' && e.op === 'and' ? [...conjuncts(e.left), ...conjuncts(e.right)] : [e]);

/** The aggregate a command takes, as its generated checks type it (`never` when it takes none it could be called on). */
function subjectType(agg: AggregateModel, c: CommandModel): string {
    if (!c.legacy) return namedSubjectType(agg, c);
    const sources = [...new Set(outcomesOfCommand(c, true).flatMap((o) => o.from))];
    if (agg.states.length) return sources.map((n) => stateTypeName(agg, n)).join(' | ') || 'never';
    return c.kind ? kindTypeName(agg, c.kind) : agg.name;
}

export const commandCheckRecord = (commandId: string): string => `requires:${commandId}`;
export const requirementRecord = (commandId: string, name: string, kind?: string): string => `${commandCheckRecord(commandId)}:${JSON.stringify([kind, name])}`;

function requirementFailure(key: string, violated: string, targeted: boolean): string {
    const condition = targeted ? `(!$onlyRequirements || $onlyRequirements.includes('${key}')) && (${violated})` : violated;
    return `if (${condition}) return '${key}';`;
}

function requirementParams(signature: string, targeted: boolean, selection = '$onlyRequirements?: readonly string[]'): string {
    return targeted ? [signature, selection].filter(Boolean).join(', ') : signature;
}

type AggregateCheckBlock = { lines: string[]; state?: string };

class AggregateCheckBlocks {
    private readonly blocks: AggregateCheckBlock[] = [];
    private current: AggregateCheckBlock = { lines: [] };

    push(...lines: string[]): void {
        this.current.lines.push(...lines);
    }

    begin(state?: string): void {
        if (this.current.lines.length) this.blocks.push(this.current);
        this.current = { lines: [], state };
    }

    finish(): AggregateCheckBlock[] {
        this.begin();
        return this.blocks;
    }
}

/** Writes the generated checks of one context module. */
export class CheckWriter {
    private readonly compiler: ExprCompiler;

    constructor(
        private readonly env: CheckEnv,
        private readonly requirements?: ReadonlyMap<string, ReadonlyMap<string, string>>,
    ) {
        this.compiler = new ExprCompiler(env);
    }

    private commandCheckProbe(command: CommandModel): string[] {
        return this.requirements?.has(command.id) ? [`$dtRecordCall(${JSON.stringify(commandCheckRecord(command.id))});`] : [];
    }

    private requirementViolation(command: CommandModel, name: string, kind: string | undefined, violated: string): string {
        const id = requirementRecord(command.id, name, kind);
        const token = this.requirements?.get(command.id)?.get(id);
        return token === undefined
            ? violated
            : `$dtGetActiveMutation() !== ${JSON.stringify(token)} && $dtRecordRequirement(${JSON.stringify(id)}, (${violated}))`;
    }

    /** Evaluates a single declared change when a scenario rule reads the proposed field. */
    proposedFields(agg: AggregateModel, command: CommandModel): string[] {
        const fields = proposedFields(agg, command);
        if (!fields.length) return [];
        const body = fields.map(({ branch: { key, from, to, kind }, assignment }) => {
            const beforeType = from && kind ? pairTypeName(agg, kind, from) : from ? stateTypeName(agg, from) : kind ? kindTypeName(agg, kind) : agg.name;
            const scope: Scope = new Map(command.params.map(({ name }) => [name, { js: `($input as ${paramsTypeName(agg, command)}).${name}` }]));
            const tags = { ...(from && { from }), ...(to && { to }), ...(kind && { kind }) };
            if (!command.factory) scope.set('before', aggregateBinding(`($pre as ${beforeType})`, agg, [tags]));
            const value = assignment.expr.k === 'null' ? 'undefined' : this.compiler.compileIn(assignment.expr, scope, ['$pre', '$input']).js;
            return `    if ($outcome === ${quote(key)} && $field === ${quote(assignment.field)} && $state === ${from ? quote(from) : 'undefined'} && $kind === ${kind ? quote(kind) : 'undefined'}) return ${value};`;
        });
        const text = body.join('\n');
        const name = proposedFieldName(commandStem(agg, command));
        return [
            `export function ${name}($outcome: string, $field: string, $state: string | undefined, $kind: string | undefined, ${text.includes('$pre') ? '$pre' : '_pre'}: unknown, ${text.includes('$input') ? '$input' : '_input'}: unknown): unknown {`,
            ...body,
            "    throw new Error('No declared value for the proposed field');",
            '}',
        ];
    }

    /** Predicate values for every named outcome; external choices have mandatory typed slots. */
    choices(agg: AggregateModel, c: CommandModel): string[] {
        // each outcome with the kind it is for: a kind's command or `on` case (ADR 0037), or every kind
        const outcomes = [
            ...c.outcomes.map((o) => ({ o, kind: c.kind })),
            ...agg.kinds.flatMap((k) => (kindCase(agg, k.name, c.name)?.outcomes ?? []).map((o) => ({ o, kind: k.name as string | undefined }))),
        ];
        if (!outcomes.length) return [];
        // an outcome name may be used by several kinds' cases (ADR 0037): one slot and one value per name
        const names = [...new Set(outcomes.map(({ o }) => o.name))];
        const external = names.filter((n) => outcomes.some(({ o }) => o.name === n && o.select?.kind === 'external'));
        const subject = aggregateParamName(agg);
        const parameters = paramsArgName(agg);
        const args = [
            ...(c.factory ? [] : [{ name: subject, type: namedSubjectType(agg, c) }]),
            ...(c.params.length ? [{ name: parameters, type: paramsTypeName(agg, c) }] : []),
        ];
        const signature = args.map((a) => `${a.name}: ${a.type}`).join(', ');
        const lines = [`export type ${choiceChecksTypeName(agg, c)} = { ${external.map((n) => `readonly ${n}: (${signature}) => boolean`).join('; ')} };`, ''];
        const choices = outcomes.map(({ o, kind }) => {
            const choice = o.select;
            const scope = c.factory ? new Map<string, Binding>() : fieldScope(this.env.model, subject, decisionFields(agg, kind ?? '*', o.from[0]));
            if (!c.factory)
                scope.set(
                    'this',
                    aggregateBinding(
                        subject,
                        agg,
                        sourcePairs(agg, kind !== undefined ? [kind] : kindsOfCommand(agg, c), () => o.from),
                    ),
                );
            for (const p of c.params) scope.set(p.name, { js: `${parameters}.${p.name}` });
            const code =
                choice?.kind === 'expression'
                    ? this.compiler.compile(choice.expr, scope).js
                    : choice?.kind === 'external'
                      ? `checks.${o.name}(${args.map((a) => a.name).join(', ')})`
                      : 'true';
            const caseKind = kind !== undefined && kind !== c.kind ? kind : undefined;
            const guards = c.factory
                ? []
                : [
                      ...(agg.states.length ? [matchesAny(subject, 'state', o.from)] : []),
                      ...(caseKind ? [matchesAny(subject, KIND_TAG, [caseKind])] : []),
                  ].filter((guard): guard is string => guard !== undefined);
            return {
                name: o.name,
                value: `${guards.length ? `(${guards.map((guard) => `(${guard})`).join(' && ')}) && (` : ''}${code}${guards.length ? ')' : ''}`,
            };
        });
        const merged = names.map((n) => {
            const parts = choices.filter((x) => x.name === n).map((x) => x.value);
            return `${n}: ${parts.length === 1 ? parts[0] : parts.map((p) => `(${p})`).join(' || ')}`;
        });
        const body = `return { ${merged.join(', ')} };`;
        lines.push(
            `export function ${choiceCheckName(agg, c)}(${external.length ? 'checks' : '_checks'}: ${choiceChecksTypeName(agg, c)}): (${signature}) => { ${names.map((n) => `readonly ${n}: boolean`).join('; ')} } {`,
        );
        lines.push(`    return (${params(args, body)}) => { ${body} };`);
        lines.push('}');
        return lines;
    }

    /** Common requirements followed by those of the `on` case of the aggregate's kind. */
    namedRequirements(agg: AggregateModel, c: CommandModel, scenarioChecks = false): string[] {
        const cases = agg.kinds.flatMap((k) => {
            const x = kindCase(agg, k.name, c.name);
            return x ? [{ kind: k.name, case: x }] : [];
        });
        if (!c.requires.length && !cases.some((g) => g.case.requires.length)) return [];
        const type = commandStem(agg, c);
        const subject = aggregateParamName(agg);
        const parameters = paramsArgName(agg);
        const args = [
            ...(c.factory ? [] : [{ name: subject, type: namedSubjectType(agg, c) }]),
            ...(c.params.length ? [{ name: parameters, type: paramsTypeName(agg, c) }] : []),
        ];
        const sig = args.map((a) => `${a.name}: ${a.type}`).join(', ');
        const names = args.map((a) => a.name).join(', ');
        const allSources = [...c.outcomes, ...cases.flatMap((g) => g.case.outcomes)].flatMap((o) => o.from);
        const entries = [
            ...c.requires.map((r) => ({ requirement: r, key: r.name, kind: c.kind, inCase: false, sources: allSources })),
            ...cases.flatMap((g) =>
                g.case.requires.map((r) => ({
                    requirement: r,
                    key: `${g.kind}_${r.name}`,
                    kind: g.kind as string | undefined,
                    inCase: true,
                    sources: g.case.outcomes.flatMap((o) => o.from),
                })),
            ),
        ];
        const external = entries.filter(({ requirement }) => !requirement.expr);
        const targeted = scenarioChecks && entries.length > 1;
        const union = [...new Set(entries.map((e) => e.key))].map((x) => `'${x}'`).join(' | ');
        const lines: string[] = [];
        if (external.length) {
            lines.push(`export type ${declaredRequiresName(type)} = { ${external.map((x) => `readonly ${x.key}: (${sig}) => boolean`).join('; ')} };`, '');
        }
        const body = entries.map(({ requirement, key, kind, inCase, sources }) => {
            const scope = c.factory ? new Map<string, Binding>() : fieldScope(this.env.model, subject, decisionFields(agg, kind ?? '*', sources[0]));
            // a common requirement: each kind in its own sources (its `on` case's, or the common outcomes')
            const pairs = inCase
                ? sourcePairs(agg, [kind], () => sources)
                : sourcePairs(agg, kind !== undefined ? [kind] : kindsOfCommand(agg, c), (k) => applicableOutcomes(agg, c, k ?? '*').flatMap((o) => o.from));
            if (!c.factory) scope.set('this', aggregateBinding(subject, agg, pairs));
            for (const p of c.params) scope.set(p.name, { js: `${parameters}.${p.name}` });
            const holds = requirement.expr ? this.compiler.compile(requirement.expr, scope).js : `checks.${key}(${names})`;
            const violated = this.requirementViolation(c, requirement.name, inCase ? kind : undefined, `!(${holds})`);
            const check = requirementFailure(key, violated, targeted);
            if (!inCase || c.factory) return check;
            const guards = [matchesAny(subject, KIND_TAG, [kind!]), matchesAny(subject, 'state', sources)].filter(
                (guard): guard is string => guard !== undefined,
            );
            return `if (${guards.map((guard) => `(${guard})`).join(' && ')}) { ${check} }`;
        });
        body.unshift(...this.commandCheckProbe(c));
        body.push('return undefined;');
        const name = external.length ? requiresWithName(type) : requiresName(type);
        const returns = `${union} | undefined`;
        if (external.length) {
            lines.push(`export function ${name}(checks: ${declaredRequiresName(type)}): (${requirementParams(sig, targeted)}) => ${returns} {`);
            lines.push(`    return (${requirementParams(params(args, body.join(' ')), targeted)}) => {`);
            lines.push(...body.map((line) => `        ${line}`));
            lines.push('    };', '}');
        } else {
            lines.push(`export function ${name}(${requirementParams(params(args, body.join(' ')), targeted)}): ${returns} {`);
            lines.push(...body.map((line) => `    ${line}`));
            lines.push('}');
        }
        return lines;
    }

    /**
     * The postconditions of a command (ADR 0043): `check<Command>Ensures(aggregate?, params?, value)`, the first one its
     * success value violates, or `undefined`. Per outcome (the key of `value`), from each source state: (1) each
     * `changes x = e`, in order (a bare `changes x` leaves the value open); (2) the frame — a field carried over that
     * `changes` does not list is the input's, and an optional field the outcome makes exist without listing it is
     * absent; (3) each conjunct of `ensures`. An outcome that `value` does not hold is not checked. Nothing for a
     * command without any postcondition.
     */
    ensures(agg: AggregateModel, c: CommandModel): string[] {
        const model = this.env.model;
        const compiler = this.compiler;
        const subject = aggregateParamName(agg);
        const parameters = paramsArgName(agg);
        const value = subject === 'value' ? 'result' : 'value';
        const args = [
            ...(c.factory ? [] : [{ name: subject, type: subjectType(agg, c) }]),
            ...(c.params.length ? [{ name: parameters, type: paramsTypeName(agg, c) }] : []),
            { name: value, type: `SuccessOf<${commandTypeName(agg, c)}>` },
        ];
        const names = args.map((a) => a.name);
        const ids = new Set<string>();
        const body: string[] = [];
        let checksEmitter = false;
        for (const b of ensuresBranches(agg, c)) {
            const o = b.outcome;
            const after = `${value}.${b.key}.aggregate`;
            const { set, carried } = outcomeFields(agg, c, b.from, b.to, o, b.kind);
            const scope: Scope = new Map(c.params.map((p): [string, Binding] => [p.name, { js: `${parameters}.${p.name}` }]));
            // one transition of one kind: before and after narrow together
            const step: PairTag[] = [{ ...(b.kind !== undefined && { kind: b.kind }), ...(b.from && { from: b.from }), ...(b.to && { to: b.to }) }];
            const group = {};
            if (!c.factory) scope.set('before', aggregateBinding(subject, agg, step, 'from', group));
            scope.set('after', aggregateBinding(after, agg, step, 'to', group));
            scope.set('emitted', { js: `${value}.${b.key}.events` });
            const entries: string[] = [];
            const violation = (id: string, kind: string, source: string, field?: string): string => {
                ids.add(id);
                return `return { id: ${quote(id)}, outcome: '${b.key}', kind: '${kind}', ${field ? `field: '${field}', ` : ''}source: ${quote(source)} };`;
            };
            // (1) the values the outcome determines
            const narrowed = new Map<string, string>();
            for (const a of o.assignments) {
                // a shorthand command's `changes x = e` applies to the targets that have `x`
                const f = [...set, ...carried].find((x) => x.name === a.field);
                if (!f) continue;
                const x = `${after}.${f.name}`;
                const failure = violation(changeId(b.contractId, f.name), 'changes', `${f.name} = ${a.source}`, f.name);
                if (a.expr.k === 'null') {
                    // Keep TypeScript from narrowing the field to undefined in later guards and postconditions.
                    entries.push(`if ((${x} as unknown) != null) ${failure}`);
                    continue;
                }
                const e = compiler.compileIn(a.expr, scope, names);
                const t = fieldTy(model, f);
                const differs = compiler.differs(t, x, e.js, e.ty);
                if (scalarEquality(t, e.ty)) {
                    const declared = this.env.fieldType(f);
                    narrowed.set(x, declared);
                }
                entries.push(`if (${differs}) ${failure}`);
            }
            // (2) the frame: what `changes` does not list stays as it was
            const listed = new Set(o.changes);
            for (const f of carried) {
                const [x, y] = [`${after}.${f.name}`, `${subject}.${f.name}`];
                const t = fieldTy(model, f);
                // the same value is carried over as it is: `!==` first, the equality of its type only when that differs
                const differs = scalarEquality(t) ? `${x} !== ${y}` : `${x} !== ${y} && ${compiler.differs(t, x, y)}`;
                entries.push(`if (${differs}) ${violation(unchangedId(b.outcomeId, f.name), 'unchanged', `after.${f.name} == before.${f.name}`, f.name)}`);
            }
            for (const f of set)
                if (f.cardinality === 'optional' && !listed.has(f.name))
                    entries.push(
                        `if (${after}.${f.name} != null) ${violation(unchangedId(b.outcomeId, f.name), 'unchanged', `after.${f.name} == null`, f.name)}`,
                    );
            // (3) the relations of `ensures`, one conjunct at a time
            if (o.ensures)
                for (const x of conjuncts(o.ensures.expr)) {
                    const compiled = compiler.violated(x, scope, names, narrowed);
                    const source = compiler.sourceOf(x) ?? o.ensures.source;
                    const emittedKeys = [...compiled.matchAll(/\[['"]([^'"]+)['"]\]/g)].map((match) => match[1]!);
                    const declarations = [...c.emits, ...o.emits];
                    for (const eventId of new Set(emittedKeys)) {
                        const declaration = declarations.find((emit) => emit.event === eventId);
                        if (declaration && declaration.lower >= 1)
                            entries.push(`if (!(${quote(eventId)} in ${value}.${b.key}.events)) ${violation(ensuresId(b.contractId), 'ensures', source)}`);
                    }
                    entries.push(`if (${compiled}) ${violation(ensuresId(b.contractId), 'ensures', source)}`);
                }
            const payloads = new Map<string, string>();
            for (const { emit, field, source, id } of emitterChecks(model, agg, b)) {
                checksEmitter = true;
                let payload = payloads.get(emit.event);
                if (payload === undefined) {
                    payload = `$payload${payloads.size + 1}`;
                    payloads.set(emit.event, payload);
                    const events = `${value}.${b.key}.events`;
                    const key = quote(emit.event);
                    const access = `${events}[${key}]`;
                    entries.push(`const ${payload} = ${agg.kinds.length ? `${key} in ${events} ? ${access} : undefined` : access};`);
                }
                const expected = `${c.factory ? after : subject}.${source}`;
                // Different kinds can share an outcome name while emitting different events or multiplicities.
                const singleton = emit.upper === 1 && !agg.kinds.length;
                const actual = `${singleton ? payload : '$event'}.${field.name}`;
                const comparison = compiler.differs(fieldTy(model, field), actual, expected);
                const mismatch = `${actual} == null || ${expected} == null || ${comparison}`;
                const differs = singleton
                    ? `${payload} != null && (${mismatch})`
                    : agg.kinds.length
                      ? `eventList({ payload: ${payload} }).some(($event) => ${mismatch})`
                      : `${payload}?.some(($event) => ${mismatch})`;
                entries.push(
                    `if (${differs}) ${violation(id, 'events', `emitted ${emit.event}.${field.name} must equal ${c.factory ? 'after' : 'before'}.${source}`, field.name)}`,
                );
            }
            // the outcome `value` holds, from this source state (and kind): narrowed for TypeScript without assertions
            const guards = [
                `'${b.key}' in ${value}`,
                `${value}.${b.key} !== undefined`,
                ...(!c.factory && agg.states.length && b.from ? [`${subject}.${STATE_TAG} === '${b.from}'`] : []),
                ...(b.kind !== undefined && !c.factory ? [`${subject}.${KIND_TAG} === '${b.kind}'`] : []),
            ];
            if (b.kind !== undefined)
                entries.unshift(
                    `if (${after}.${KIND_TAG} !== '${b.kind}') ${violation(c.factory ? changeId(b.contractId, KIND_TAG) : unchangedId(b.outcomeId, KIND_TAG), c.factory ? 'changes' : 'unchanged', c.factory ? `after.${KIND_TAG} == ${b.kind}` : `after.${KIND_TAG} == before.${KIND_TAG}`, KIND_TAG)}`,
                );
            if (!entries.length) continue;
            body.push(`if (${guards.join(' && ')}) {`, ...entries.map((l) => `    ${l}`), '}');
        }
        if (!body.length) return [];
        body.push('return undefined;');
        const text = body.join('\n');
        const returns = `Postcondition<${[...ids].map(quote).join(' | ')}> | undefined`;
        return [
            ...this.env.jsdoc(
                [
                    `The first postcondition of ${agg.name}.${c.name} that its success value violates (its \`changes\`, the fields it leaves unchanged, then its \`ensures\`); \`undefined\` when all hold.`,
                    ...(checksEmitter ? ['Also checks each emitted payload for roles declared with `from emitter`.'] : []),
                    `The generated bound command constructor runs this check automatically after the handler and choice check.`,
                ],
                c.location,
            ),
            `export function ${ensuresName(commandStem(agg, c))}(${params(args, text)}): ${returns} {`,
            ...body.map((l) => `    ${l}`),
            '}',
        ];
    }

    /**
     * A check function: `check<T>(subject)` returning the violated invariants, or with declared invariants
     * `check<T>With(checks)` returning that function. `body` collects into `violated` (or returns the result itself),
     * which starts with the elements of `init` (an expression of an array) when given; an empty body returns none.
     */
    private checkFunction(
        doc: string[],
        loc: Location,
        typeName: string,
        subject: Param,
        result: string,
        declared: string | false,
        body: string[],
        init?: string,
    ): string[] {
        const text = [init ?? '', ...body].join('\n');
        const head = this.env.jsdoc(doc, loc);
        const collects = text.includes('violated.push');
        const start = init ? `[...${init}]` : '[]';
        const inner = collects
            ? [`const violated: ${list(result)}[] = ${start};`, ...body, 'return violated;']
            : body.length
              ? body
              : [`return ${init ?? '[]'};`];
        if (!declared) {
            return [
                ...head,
                `export function ${checkName(typeName)}(${params([subject], text)}): readonly ${list(result)}[] {`,
                ...inner.map((l) => `    ${l}`),
                '}',
            ];
        }
        return [
            ...head,
            `export function ${checkWithName(typeName)}(${text.includes('checks') ? 'checks' : '_checks'}: ${declaredChecksName(declared)}): (${subject.name}: ${subject.type}) => readonly ${list(result)}[] {`,
            `    return (${params([{ name: subject.name, type: '' }], text).replace(/: $/, '')}) => {`,
            ...inner.map((l) => `        ${l}`),
            '    };',
            '}',
        ];
    }

    /** `type <T>DeclaredChecks = { readonly name: (subject) => boolean }`: the slots of invariants without an expression. */
    private declaredType(typeName: string, loc: Location, slots: { name: string; args: string }[]): string[] {
        const seen = new Set<string>();
        const members = slots.filter((s) => !seen.has(s.name) && seen.add(s.name)).map((s) => `readonly ${s.name}: (${s.args}) => boolean`);
        return [
            ...this.env.jsdoc(
                [`The invariants of ${typeName} that the DSL does not express: implement them in your code and pass them to \`${checkWithName(typeName)}\`.`],
                loc,
            ),
            `export type ${declaredChecksName(typeName)} = { ${members.join('; ')} };`,
            '',
        ];
    }

    /** A domain primitive (or ID): its check and its generated constructor `make<Name>`. */
    primitive(p: DomainPrimitive): string[] {
        const base = BASE[p.base];
        const type = p.name;
        const invariants = primitiveInvariants(p);
        if (primitiveInvariantNames(p).length === 0) {
            return [
                ...this.env.jsdoc([`Creates a ${p.name}: it has no invariants, so every value is one.`], p.location),
                `export const ${makeName(p)}: ${makeTypeName(p)} = (value) => value as ${type};`,
            ];
        }
        const scope: Scope = new Map([['value', { js: 'value' }]]);
        const declared = hasDeclared(invariants);
        const result = `${invalidTypeName(p)}['invariant']`;
        const out: string[] = [];
        if (declared)
            out.push(
                ...this.declaredType(
                    type,
                    p.location,
                    invariants.filter((i) => !i.expr).map((i) => ({ name: i.name, args: `value: ${base}` })),
                ),
            );
        out.push(
            ...this.checkFunction(
                [
                    `The invariants of ${p.name} that a value violates, in declaration order${p.base === 'UUID' ? " after 'uuid'" : p.base === 'Int' ? " after 'integer'" : ''}; empty when it is a ${p.name}.`,
                ],
                p.location,
                type,
                { name: 'value', type: base },
                result,
                declared && type,
                [
                    ...(p.base === 'Int' ? ["if (!Number.isInteger(value)) return ['integer'];"] : []),
                    ...collect(items(this.compiler, invariants, scope, 'value'), ''),
                    ...(invariants.length === 0 ? ['return [];'] : []),
                ],
            ),
            '',
        );
        const make = (check: string, indent: string): string[] =>
            [
                `(value) => {`,
                `    const [invariant] = ${check}(value);`,
                `    if (invariant === undefined) return ok(value as ${type});`,
                `    return err({ type: '${this.env.ctx}.${invalidTypeName(p)}', value, invariant });`,
                `}`,
            ].map((l, i) => (i === 0 ? l : `${indent}${l}`));
        if (!declared) {
            out.push(
                ...this.env.jsdoc(
                    [`Creates a ${p.name}, checking its invariants with \`${checkName(type)}\`: the first one violated is reported.`],
                    p.location,
                ),
                `export const ${makeName(p)}: ${makeTypeName(p)} = ${make(checkName(type), '').join('\n')};`,
            );
        } else {
            out.push(
                ...this.env.jsdoc(
                    [`Creates a ${p.name} constructor from the invariants the DSL does not express; the first invariant violated is reported.`],
                    p.location,
                ),
                `export const ${makeWithName(p)} = (checks: ${declaredChecksName(type)}): ${makeTypeName(p)} => {`,
                `    const check = ${checkWithName(type)}(checks);`,
                `    return ${make('check', '    ').join('\n')};`,
                `};`,
            );
        }
        return out;
    }

    /** The equality of a value object or an owned entity (all fields) or of a union (discriminator and fields). */
    equality(el: Struct | UnionModel): string[] {
        const type = el.name;
        const c = this.compiler;
        let doc: string;
        let body: string[];
        if (el.kind === 'entity' || el.kind === 'valueObject') {
            // an owned entity compares by all its fields, `id` included, as a value object does (ADR 0042)
            doc = `Whether two ${type} values are equal: by all their fields (ADR ${el.kind === 'entity' ? '0042' : '0016'}).`;
            const parts = el.fields.map((f) => c.equal(fieldTy(this.env.model, f), `a.${f.name}`, `b.${f.name}`));
            body = [`return ${parts.length ? parts.join(' && ') : 'true'};`];
        } else {
            const tag = el.discriminator;
            doc = `Whether two ${type} values are equal: by \`${tag}\` and the fields of the variant (ADR 0016).`;
            body = [`if (a.${tag} !== b.${tag}) return false;`];
            for (const v of el.variants) {
                if (!v.fields.length) continue;
                const narrowed = `Extract<${type}, { readonly ${tag}: '${v.name}' }>`;
                const parts = v.fields.map((f) => c.equal(fieldTy(this.env.model, f), `a.${f.name}`, `y.${f.name}`));
                body.push(`if (a.${tag} === '${v.name}') {`, `    const y = b as ${narrowed};`, `    return ${parts.join(' && ')};`, '}');
            }
            body.push('return true;');
        }
        body.unshift('if (a === b) return true;');
        const text = body.join('\n');
        return [
            ...this.env.jsdoc([doc], el.location),
            `export function ${equalName(el)}(${params(
                [
                    { name: 'a', type },
                    { name: 'b', type },
                ],
                text,
            )}): boolean {`,
            ...body.map((l) => `    ${l}`),
            '}',
        ];
    }

    /** `function name(params): R { expr }` as a TypeScript function of its parameters. */
    fn(f: FunctionModel, probe: string | undefined, variants: readonly { body: ExprModel; token: string }[]): string[] {
        // an aggregate parameter is the aggregate in any of its states and kinds, which `match` tests
        const scope: Scope = new Map(
            f.params.map((p) => {
                const agg = p.type.kind === 'ref' ? elementOf(this.env.model, p.type.ref) : undefined;
                return [p.name, agg?.kind === 'aggregate' ? aggregateBinding(p.name, agg, anyPairs(agg)) : { js: p.name }];
            }),
        );
        const type = (x: { type: FieldModel['type']; cardinality: FieldModel['cardinality']; name: string }): string => {
            const t = this.env.fieldType({ ...x, kind: 'field', multiplicity: '' } as FieldModel);
            return x.cardinality === 'optional' ? `${t} | undefined` : t;
        };
        const params = f.params.map((p) => `${p.name}: ${type(p)}`).join(', ');
        const returns = type({ name: f.name, type: f.returns, cardinality: f.cardinality });
        const parameterNames = f.params.map((p) => p.name);
        const compile = (body: ExprModel): string => this.compiler.compileWithParameters(body, scope, parameterNames).js;
        return [
            ...this.env.jsdoc([...(f.label ? [f.label] : []), ...(f.doc ? f.doc.split('\n') : []), `@returns ${f.source}`], f.location),
            `export function ${f.name}(${params}): ${returns} {`,
            ...(probe === undefined ? [] : [`    $dtRecordCall(${JSON.stringify(probe)});`]),
            ...(variants.length
                ? [
                      '    switch ($dtGetActiveMutation()) {',
                      // Keep the variant in the original entry point. Every call resolves to that same entry point.
                      ...variants.map(({ body, token }) => `        case ${JSON.stringify(token)}: return ${compile(body)};`),
                      '    }',
                  ]
                : []),
            `    return ${compile(f.expr)};`,
            '}',
        ];
    }

    struct(el: Struct): string[] {
        const subject = subjectName(el.name);
        const scope = fieldScope(this.env.model, subject, el.fields);
        const checks = [...integerFields(el.fields, subject), ...items(this.compiler, el.invariants, scope, subject)];
        if (!checks.length) return [];
        const declared = hasDeclared(el.invariants);
        return [
            ...(declared
                ? this.declaredType(
                      el.name,
                      el.location,
                      el.invariants.filter((i) => !i.expr).map((i) => ({ name: i.name, args: `${subject}: ${el.name}` })),
                  )
                : []),
            ...this.checkFunction(
                [`The invariants of ${el.name} that a value violates, in declaration order; empty when it holds them all.`],
                el.location,
                el.name,
                { name: subject, type: el.name },
                namesType(checks.map((i) => i.name)),
                declared && el.name,
                collect(checks, ''),
            ),
        ];
    }

    /** The check of a union: the invariants of the variant a value is in. */
    union(u: UnionModel): string[] {
        const all = unionInvariants(u);
        const tag = u.discriminator;
        const subject = subjectName(u.name);
        const declared = hasDeclared(all);
        const body: CheckItem[] = [];
        const slots: { name: string; args: string }[] = [];
        for (const v of u.variants) {
            const guard = `${subject}.${tag} === '${v.name}'`;
            body.push(
                ...integerFields(v.fields, subject, guard),
                ...items(this.compiler, v.invariants, fieldScope(this.env.model, subject, v.fields), subject, guard),
            );
            for (const i of v.invariants.filter((x) => !x.expr))
                slots.push({ name: i.name, args: `${subject}: Extract<${u.name}, { readonly ${tag}: '${v.name}' }>` });
        }
        if (!body.length) return [];
        return [
            ...(declared ? this.declaredType(u.name, u.location, slots) : []),
            ...this.checkFunction(
                [`The invariants of ${u.name} (those of the variant a value is in) that a value violates; empty when it holds them all.`],
                u.location,
                u.name,
                { name: subject, type: u.name },
                namesType(body.map((i) => i.name)),
                declared && u.name,
                collect(body, ''),
            ),
        ];
    }

    /** The scope of the aggregate's own invariants: its common fields, and `this` in any state and kind it can be in. */
    private selfScope(agg: AggregateModel, subject: string): Scope {
        const scope = fieldScope(this.env.model, subject, agg.fields);
        scope.set('this', aggregateBinding(subject, agg, anyPairs(agg)));
        return scope;
    }

    /**
     * The type the check of the common invariants takes: the common fields (`<Agg>Common`), or the aggregate in any of
     * its states and kinds (`<Agg>`) when an invariant chooses by them with `match (this)`.
     */
    private commonSubjectType(agg: AggregateModel): string {
        return agg.invariants.some((i) => i.expr && this.compiler.readsSelf(i.expr)) ? agg.name : commonTypeName(agg);
    }

    /** The aggregate check to bind to a decision, when one of its targets has executable invariants. */
    decisionInvariants(agg: AggregateModel, command: CommandModel): string | undefined {
        const executable = (part: { fields: readonly FieldModel[]; invariants: readonly InvariantModel[] }): boolean =>
            hasIntegerFields(part.fields) || part.invariants.some((invariant) => invariant.expr !== undefined);
        if (
            !executable(agg) &&
            !ensuresBranches(agg, command).some(
                ({ kind, to }) =>
                    agg.kinds.some((part) => part.name === kind && executable(part)) || agg.states.some((part) => part.name === to && executable(part)),
            )
        )
            return undefined;

        // Use the public check and give its declared slots passing predicates. Decisions have no external checks.
        const declared = new Set(
            aggregateInvariants(agg)
                .filter((invariant) => !invariant.expr)
                .map((invariant) => invariant.name),
        );
        if (!declared.size) return checkName(agg.name);
        return `${checkWithName(agg.name)}({ ${[...declared].map((name) => `[${quote(name)}]: () => true`).join(', ')} })`;
    }

    /**
     * The checks of an aggregate. With states: of the common part (the aggregate's invariants, also without any), per
     * state (the common part's and the state's) and for any state.
     */
    aggregate(agg: AggregateModel): AggregateCheckBlock[] {
        if (agg.kinds.length) return this.kindsAggregate(agg);
        const all = aggregateInvariants(agg);
        const checked = all.length > 0 || aggregateHasIntegerFields(agg);
        if (!checked && !agg.states.length) return [];
        const subject = subjectName(agg.name);
        const commonItems = [...integerFields(agg.fields, subject), ...items(this.compiler, agg.invariants, this.selfScope(agg, subject), subject)];
        const allNames = namesType(
            [agg, ...agg.states, ...agg.kinds].flatMap((part) => [...integerFieldInvariants(part.fields), ...part.invariants].map((i) => i.name)),
        );
        const states = agg.states;
        const declared = hasDeclared(all);
        const model = this.env.model;
        const slotArgs = (stateType: string) => `${subject}: ${stateType}`;
        const out = new AggregateCheckBlocks();
        if (declared) {
            const slots = [
                ...agg.invariants.filter((i) => !i.expr).map((i) => ({ name: i.name, args: slotArgs(states.length ? commonTypeName(agg) : agg.name) })),
                ...states.flatMap((s) => s.invariants.filter((i) => !i.expr).map((i) => ({ name: i.name, args: slotArgs(stateTypeName(agg, s)) }))),
            ];
            out.push(...this.declaredType(agg.name, agg.location, slots));
        }
        if (!states.length) {
            out.push(
                ...this.checkFunction(
                    [`The invariants of ${agg.name} that an aggregate violates, in declaration order; empty when it holds them all.`],
                    agg.location,
                    agg.name,
                    { name: subject, type: agg.name },
                    allNames,
                    declared && agg.name,
                    collect(commonItems, ''),
                ),
            );
            return out.finish();
        }
        // An invariant of the aggregate holds in every state: it, and the slot of one without an expression, sees the common part.
        const common = commonTypeName(agg);
        const commonDeclared = hasDeclared(agg.invariants);
        out.push(
            ...this.checkFunction(
                [`The invariants of ${agg.name} (those of every state) that an aggregate violates, in declaration order; empty when it holds them all.`],
                agg.location,
                common,
                { name: subject, type: this.commonSubjectType(agg) },
                namesType(commonItems.map((i) => i.name)),
                commonDeclared && agg.name,
                collect(commonItems, ''),
            ),
        );
        if (!checked) return out.finish();
        out.push('');
        const commonCall = commonDeclared ? `${checkWithName(common)}(checks)(${subject})` : `${checkName(common)}(${subject})`;
        for (const s of states) {
            out.begin(s.name);
            const type = stateTypeName(agg, s);
            const scope = fieldScope(model, subject, [...agg.fields, ...s.fields]);
            const stateItems = [...integerFields(s.fields, subject), ...items(this.compiler, s.invariants, scope, subject)];
            out.push(
                ...this.checkFunction(
                    [
                        `The invariants of ${agg.name} in state ${s.name} (the aggregate's, by \`${commonDeclared ? checkWithName(common) : checkName(common)}\`, and the state's) that an aggregate violates, in declaration order.`,
                    ],
                    s.location,
                    type,
                    { name: subject, type },
                    namesType([...commonItems, ...stateItems].map((i) => i.name)),
                    declared && agg.name,
                    collect(stateItems, ''),
                    commonCall,
                ),
                '',
            );
        }
        out.begin();
        const call = (s: { name: string }): string =>
            declared ? `${checkWithName(stateTypeName(agg, s))}(checks)(${subject})` : `${checkName(stateTypeName(agg, s))}(${subject})`;
        out.push(
            ...this.checkFunction(
                [`The invariants of ${agg.name} in the state it is in that an aggregate violates (see the check of each state).`],
                agg.location,
                agg.name,
                { name: subject, type: agg.name },
                allNames,
                declared && agg.name,
                [`switch (${subject}.state) {`, ...states.map((s) => `    case '${s.name}': return ${call(s)};`), '}'],
            ),
        );
        return out.finish();
    }

    /**
     * The checks of an aggregate with kinds (ADR 0037): the common invariants (`check<Agg>Common`), those of a kind with
     * the common ones (`check<Kind><Agg>`), those of a state with the common ones (`check<State><Agg>`), and all that
     * apply to an aggregate in its kind and state (`check<Agg>`).
     */
    private kindsAggregate(agg: AggregateModel): AggregateCheckBlock[] {
        const all = aggregateInvariants(agg);
        const subject = subjectName(agg.name);
        const commonItems = [...integerFields(agg.fields, subject), ...items(this.compiler, agg.invariants, this.selfScope(agg, subject), subject)];
        const allNames = namesType(
            [agg, ...agg.states, ...agg.kinds].flatMap((part) => [...integerFieldInvariants(part.fields), ...part.invariants].map((i) => i.name)),
        );
        const states = agg.states;
        const declared = hasDeclared(all);
        const model = this.env.model;
        const common = commonTypeName(agg);
        const commonDeclared = hasDeclared(agg.invariants);
        const out = new AggregateCheckBlocks();
        if (declared) {
            const slot = (type: string) => `${subject}: ${type}`;
            out.push(
                ...this.declaredType(agg.name, agg.location, [
                    ...agg.invariants.filter((i) => !i.expr).map((i) => ({ name: i.name, args: slot(common) })),
                    ...states.flatMap((s) => s.invariants.filter((i) => !i.expr).map((i) => ({ name: i.name, args: slot(stateTypeName(agg, s)) }))),
                    ...agg.kinds.flatMap((k) => k.invariants.filter((i) => !i.expr).map((i) => ({ name: i.name, args: slot(kindTypeName(agg, k.name)) }))),
                ]),
            );
        }
        out.push(
            ...this.checkFunction(
                [`The invariants of ${agg.name} (those of every kind${states.length ? ' and state' : ''}) that an aggregate violates, in declaration order.`],
                agg.location,
                common,
                { name: subject, type: this.commonSubjectType(agg) },
                namesType(commonItems.map((i) => i.name)),
                commonDeclared && agg.name,
                collect(commonItems, ''),
            ),
            '',
        );
        const commonCall = commonDeclared ? `${checkWithName(common)}(checks)(${subject})` : `${checkName(common)}(${subject})`;
        const call = (type: string, own: boolean): string =>
            declared && own ? `${checkWithName(type)}(checks)(${subject})` : `${checkName(type)}(${subject})`;
        for (const k of agg.kinds.filter((x) => x.invariants.length || hasIntegerFields(x.fields))) {
            const type = kindTypeName(agg, k.name);
            const scope = fieldScope(model, subject, [...agg.fields, ...k.fields]);
            const kindItems = [...integerFields(k.fields, subject), ...items(this.compiler, k.invariants, scope, subject)];
            out.push(
                ...this.checkFunction(
                    [`The invariants of ${agg.name} of kind ${k.name} (the common ones and the kind's) that an aggregate violates, in declaration order.`],
                    k.location,
                    type,
                    { name: subject, type },
                    namesType([...commonItems, ...kindItems].map((i) => i.name)),
                    declared && agg.name,
                    collect(kindItems, ''),
                    commonCall,
                ),
                '',
            );
        }
        for (const s of states) {
            out.begin(s.name);
            const type = stateTypeName(agg, s);
            const scope = fieldScope(model, subject, [...agg.fields, ...s.fields]);
            const stateItems = [...integerFields(s.fields, subject), ...items(this.compiler, s.invariants, scope, subject)];
            out.push(
                ...this.checkFunction(
                    [`The invariants of ${agg.name} in state ${s.name} (the common ones and the state's) that an aggregate violates, in declaration order.`],
                    s.location,
                    type,
                    { name: subject, type },
                    namesType([...commonItems, ...stateItems].map((i) => i.name)),
                    declared && agg.name,
                    collect(stateItems, ''),
                    commonCall,
                ),
                '',
            );
        }
        out.begin();
        // the state's check (with the common invariants), then the invariants of the aggregate's kind
        const init = states.length
            ? `${states.map((s) => `${subject}.${STATE_TAG} === '${s.name}' ? ${call(stateTypeName(agg, s), true)}`).join(' : ')} : []`
            : commonCall;
        const kindItems = agg.kinds.flatMap((k) => {
            const guard = `${subject}.${KIND_TAG} === '${k.name}'`;
            const scope = fieldScope(model, subject, [...agg.fields, ...k.fields]);
            return [...integerFields(k.fields, subject, guard), ...items(this.compiler, k.invariants, scope, subject, guard)];
        });
        out.push(
            ...this.checkFunction(
                [`The invariants of ${agg.name} in its kind${states.length ? ' and state' : ''} that an aggregate violates.`],
                agg.location,
                agg.name,
                { name: subject, type: agg.name },
                allNames,
                declared && agg.name,
                collect(kindItems, ''),
                init,
            ),
        );
        return out.finish();
    }

    /**
     * The requirements of a command: the first that does not hold, in declaration order (ADR 0020, D2), or `undefined`.
     * `subject` is the aggregate parameter (absent for a factory), `ps` the parameters object (absent without parameters).
     */
    requires(agg: AggregateModel, c: CommandModel, typeName: string, subject: Param | undefined, ps: Param | undefined, scenarioChecks = false): string[] {
        if (!c.requires.length) return [];
        const scope = requirementScope(this.env.model, agg, c, subject?.name ?? '', ps?.name ?? '');
        const args = [...(subject ? [subject] : []), ...(ps ? [ps] : [])];
        const names = args.map((a) => a.name);
        const argNames = names.join(', ');
        const declared = hasDeclared(c.requires);
        const result = `${namesType(c.requires.map((r) => r.name))} | undefined`;
        const targeted = scenarioChecks && c.requires.length > 1;
        const body = [
            ...this.commandCheckProbe(c),
            ...c.requires.map((r) => {
                const violated = r.expr ? this.compiler.violated(r.expr, scope, names) : `!checks.${r.name}(${argNames})`;
                return requirementFailure(r.name, this.requirementViolation(c, r.name, undefined, violated), targeted);
            }),
            'return undefined;',
        ];
        const text = body.join('\n');
        const doc = [`The first requirement of ${agg.name}.${c.name} that does not hold, in declaration order; \`undefined\` when all hold.`];
        if (!declared) {
            return [
                ...this.env.jsdoc(doc, c.location),
                `export function ${requiresName(typeName)}(${requirementParams(params(args, text), targeted)}): ${result} {`,
                ...body.map((l) => `    ${l}`),
                '}',
            ];
        }
        const sig = args.map((a) => `${a.name}: ${a.type}`).join(', ');
        return [
            ...this.env.jsdoc(
                [
                    `The requirements of ${agg.name}.${c.name} that the DSL does not express: implement them in your code and pass them to \`${requiresWithName(typeName)}\`.`,
                ],
                c.location,
            ),
            `export type ${declaredRequiresName(typeName)} = { ${c.requires
                .filter((r) => !r.expr)
                .map((r) => `readonly ${r.name}: (${sig}) => boolean`)
                .join('; ')} };`,
            '',
            ...this.env.jsdoc(doc, c.location),
            `export function ${requiresWithName(typeName)}(checks: ${declaredRequiresName(typeName)}): (${requirementParams(sig, targeted)}) => ${result} {`,
            `    return (${requirementParams(
                params(
                    args.map((a) => ({ name: a.name, type: '' })),
                    text,
                ).replace(/: (?=,|$)/g, ''),
                targeted,
                '$onlyRequirements',
            )}) => {`,
            ...body.map((l) => `        ${l}`),
            '    };',
            '}',
        ];
    }
}
