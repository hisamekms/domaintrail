import {
    discriminatorOf,
    fieldsOf,
    includedFields,
    invariantsOf,
    kindFields,
    kindsOf,
    primitiveInvariants,
    statesOf,
    type AggregateDecl,
    type DomainPrimitiveDecl,
    type Expr,
    type FieldDecl,
    type FunctionDecl,
    type KindDecl,
    type ParamDecl,
    type Site,
    type StateDecl,
} from '../source-model.js';
import { basePrimitive, isBool, memberType, scaleOf, type AggregateFrame, type Ty } from '../types.js';
import {
    all,
    any,
    choose,
    chooseInSourceOrder,
    contradiction,
    contradictionInSourceOrder,
    EQUAL,
    GREATER,
    LESS,
    not,
    ProofBudget,
    ProofLimit,
    UNIT,
    type Condition,
    type Formula,
    type Scalar,
    type Term,
} from './condition-proof.js';
import { childExprs, predicateShape, type ExpressionFact } from './expressions.js';

type ExprOf<K extends Expr['k']> = Extract<Expr, { k: K }>;
type SymbolFact = NonNullable<ExpressionFact['symbol']>;
type Field = FieldDecl | ParamDecl;
export type Bindings = ReadonlyMap<string, Value>;
export type Value =
    | { k: 'absent'; id: number }
    | { k: 'term'; id: number; term: Term }
    | { k: 'bool'; id: number; formula: Formula }
    | { k: 'choice'; id: number; test: Formula; yes: Value; no: Value };

export interface InputValue {
    value: Value;
    type: Ty;
    allowsEmptyList: boolean;
    fields?: ReadonlyMap<string, InputValue>;
}

export interface Visit {
    expr: Expr;
    value: Value;
    children: Edge[];
    incomplete?: true;
}

interface Edge {
    visit: Visit;
    when?: Condition;
    invariants?: readonly Condition[];
}

interface ProofOptions {
    selfFields?: ReadonlySet<object>;
    command?: boolean;
    /** Share the lowering limit across all commands considered for one state value. */
    budget?: ProofBudget;
    constantFunctions?: ReadonlyMap<FunctionDecl, boolean>;
    /** Keep the lowering and search order that produced existing M061 diagnostics. */
    sourceOrder?: boolean;
    /** The revision comparison supplies shared inputs and checks its supported expression subset. */
    comparison?: {
        budget: ProofBudget;
        maxDepth: number;
        read: (expr: Expr, depth: number) => Value | undefined;
        field: (receiver: Value, name: string, variant?: string) => Value;
        typeKey: (type: Ty) => string;
    };
}

export interface InvariantGroup {
    name: string;
    at: Site;
    own: readonly Expr[];
    inherited: readonly Expr[];
    fields: readonly FieldDecl[];
    primitive?: DomainPrimitiveDecl;
    aggregate?: AggregateDecl;
    state?: StateDecl;
    kind?: KindDecl;
    combined?: true;
}

const ABSENT: Value = { k: 'absent', id: 0 };
const TRUE: Extract<Value, { k: 'term' }> = { k: 'term', id: 1, term: { id: 1, constant: true } };
const MAX_CALL_DEPTH = 5;
const MAX_EXPRESSION_DEPTH = 256;
const MASKS = { '==': EQUAL, '!=': LESS | GREATER, '<': LESS, '<=': LESS | EQUAL, '>': GREATER, '>=': GREATER | EQUAL } as const;
export const brief = ({ text }: Pick<Expr, 'text'>) => `'${text.length <= 100 ? text : `${text.slice(0, 97)}…`}'`;
export const holds = (formula: Formula, truth = true, reason?: string): Condition => ({ formula, holds: truth, reason });
const isFieldSymbol = (symbol: SymbolFact): symbol is SymbolFact & { declaration: Field } =>
    (symbol.kind === 'field' || symbol.kind === 'parameter') && !!symbol.declaration;
const pathReason = (expr: Expr, truth: boolean) => `the fact that ${brief(expr)} is ${truth}`;

/**
 * Lowers a typed expression to terms and Boolean conditions. Uninterpreted operations keep their identity
 * and can correlate with an identical operation over the same inputs. Each check starts with a fresh budget.
 */
export class ExpressionProof {
    private loweringBudget = new ProofBudget();
    private expansion?: { budget: ProofBudget; typed: number[] };
    private readonly assumptions: Condition[] = [];
    private readonly constantCalls = new Map<number, Condition>();
    private readonly objects = new Map<object, number>();
    private readonly values = new Map<string, Value>();
    private readonly formulaKeys = new Map<Formula, number>();
    private readonly formulas = new Map<string, number>();
    private readonly typed = new Set<number>();
    private readonly frames = new Map<number, { fields: ReadonlyMap<string, Value>; state?: string; kind?: string }>();
    hasOpaqueOperations = false;
    private next: number;
    private nesting = 0;

    constructor(
        private readonly facts: ReadonlyMap<Expr, ExpressionFact>,
        private readonly functions: ReadonlyMap<object, FunctionDecl>,
        private readonly options: ProofOptions = {},
    ) {
        this.next = options.sourceOrder ? 1 : 2;
    }

    private get budget(): ProofBudget {
        return this.options.comparison?.budget ?? this.options.budget ?? this.expansion?.budget ?? this.loweringBudget;
    }

    /** Expansion can revisit other declarations. Bound the entire expansion, including nested ones. */
    private expandDeclaration<T>(read: () => T): T | undefined {
        if (this.expansion || this.options.sourceOrder || this.options.comparison) return read();
        const scope = { budget: new ProofBudget(), typed: new Array<number>() };
        const assumptions = this.assumptions.length;
        this.expansion = scope;
        try {
            return read();
        } catch (error) {
            if (!(error instanceof ProofLimit)) throw error;
            this.assumptions.length = assumptions;
            for (const id of scope.typed) this.typed.delete(id);
            this.hasOpaqueOperations = true;
            return undefined;
        } finally {
            this.expansion = undefined;
        }
    }

    private constrain(id: number): void {
        this.typed.add(id);
        this.expansion?.typed.push(id);
    }

    /** Conjoin any number of tests in this expression environment. */
    refute(conditions: readonly Condition[], budget = this.budget): readonly string[] | undefined {
        const search = this.options.sourceOrder ? contradictionInSourceOrder : contradiction;
        return search(this.withAssumptions(conditions), budget);
    }

    withAssumptions(conditions: readonly Condition[], since?: number): Condition[] {
        return [...(since === undefined ? this.assumptions : this.assumptions.slice(since)), ...conditions];
    }

    comparisonInput(name: string, type: Ty): Value {
        return this.typedValue(['comparison', name], type, 0, false);
    }

    comparisonValue(expr: Expr, implicit?: Value): Value {
        return this.lower(expr, implicit ? new Map([['value', implicit]]) : undefined).value;
    }

    equalResults(left: Value, right: Value): Formula {
        return this.compare(left, right, EQUAL, 'the results agree');
    }

    comparisonTag(name: string): Value {
        return this.literal(name);
    }

    comparisonPresence(value: Value): Formula {
        return this.present(value);
    }

    /** Known calls still decide whether a written branch can run. */
    unreachable(conditions: readonly Condition[], budget: ProofBudget): boolean {
        return this.constantCalls.size > 0 && !!this.refute([...this.constantCalls.values(), ...conditions], budget);
    }

    private functionOf(expr: Expr): FunctionDecl | undefined {
        const declaration = this.facts.get(expr)?.symbol?.declaration;
        return declaration && this.functions.get(declaration);
    }

    isConstantCall(expr: Expr): boolean {
        if (expr.k !== 'call') return false;
        const f = this.functionOf(expr);
        return !expr.args.length || (f !== undefined && this.options.constantFunctions?.has(f) === true);
    }

    private objectId(object: object): number {
        const existing = this.objects.get(object);
        if (existing !== undefined) return existing;
        const id = this.next++;
        this.objects.set(object, id);
        return id;
    }

    private intern(key: unknown[], make: (id: number) => Value): Value {
        this.budget.spend();
        const serialized = JSON.stringify(key);
        const old = this.values.get(serialized);
        if (old) return old;
        const value = make(this.next++);
        this.values.set(serialized, value);
        return value;
    }

    private term(key: unknown[], properties: Omit<Term, 'id'> = {}): Value {
        return this.intern(key, (id) => ({ k: 'term', term: { id, ...properties }, id }));
    }

    /** A fresh value widens an operation whose lowering could not be completed. */
    private unknown(optional: boolean): Value {
        this.hasOpaqueOperations = true;
        const id = this.next++;
        const value: Value = { k: 'term', id, term: { id } };
        if (!optional) return value;
        const present: Formula = {
            k: 'relation',
            left: { id: this.next++, finite: [false, true] },
            right: TRUE.term,
            mask: EQUAL,
            reason: 'the optional value is present',
        };
        return { k: 'choice', id: this.next++, test: present, yes: value, no: ABSENT };
    }

    private literal(constant: Scalar): Value {
        return constant === true && !this.options.sourceOrder ? TRUE : this.term(['literal', typeof constant, String(constant)], { constant });
    }

    private formulaId(formula: Formula): number {
        const cached = this.formulaKeys.get(formula);
        if (cached !== undefined) return cached;
        this.budget.spend();
        const shape =
            typeof formula === 'boolean'
                ? [formula]
                : formula.k === 'relation'
                  ? [formula.k, formula.left.id, formula.right.id, formula.mask]
                  : formula.k === 'not'
                    ? [formula.k, this.formulaId(formula.inner)]
                    : formula.k === 'choice'
                      ? [formula.k, this.formulaId(formula.test), this.formulaId(formula.yes), this.formulaId(formula.no)]
                      : [formula.k, ...formula.parts.map((part) => this.formulaId(part))];
        const key = JSON.stringify(shape);
        const id = this.formulas.get(key) ?? this.next++;
        this.formulas.set(key, id);
        this.formulaKeys.set(formula, id);
        return id;
    }

    private bool(formula: Formula): Value {
        const { id } = this.intern(['bool', this.formulaId(formula)], (id) => ({ k: 'bool', formula, id }));
        return { k: 'bool', formula, id };
    }

    private choice(test: Formula, yes: Value, no: Value): Value {
        if (typeof test === 'boolean') return test ? yes : no;
        if (yes.id === no.id) return yes;
        return this.intern(['choice', this.formulaId(test), yes.id, no.id], (id) => ({ k: 'choice', test, yes, no, id }));
    }

    private select(test: Formula, yes: Formula, no: Formula): Formula {
        return this.options.sourceOrder ? chooseInSourceOrder(test, yes, no) : choose(test, yes, no);
    }

    private expand(value: Value, read: (value: Exclude<Value, { k: 'choice' }>) => Formula, budget = this.budget): Formula {
        budget.spend();
        return value.k === 'choice' ? this.select(value.test, this.expand(value.yes, read, budget), this.expand(value.no, read, budget)) : read(value);
    }

    private map(value: Value, read: (value: Exclude<Value, { k: 'choice' }>) => Value): Value {
        this.budget.spend();
        return value.k === 'choice' ? this.choice(value.test, this.map(value.yes, read), this.map(value.no, read)) : read(value);
    }

    truth(value: Value, reason: string, budget = this.budget): Formula {
        if (this.options.sourceOrder) return this.compare(value, this.literal(true), EQUAL, reason);
        return this.expand(
            value,
            (leaf) => {
                if (leaf.k === 'bool') return leaf.formula;
                if (leaf.k === 'absent') return false;
                return { k: 'relation', left: leaf.term, right: TRUE.term, mask: EQUAL, reason };
            },
            budget,
        );
    }

    private present(value: Value, budget = this.budget): Formula {
        return this.expand(value, (leaf) => leaf.k !== 'absent', budget);
    }

    /** A read that is typed as present here but shares its symbolic value with optional reads elsewhere. */
    narrowedPresence({ expr, value }: Visit, budget: ProofBudget): Formula | undefined {
        if (value.k !== 'choice' || (expr.k !== 'name' && expr.k !== 'member')) return undefined;
        const type = this.typeOf(expr);
        const declared = this.typeOf(expr, true);
        return type && type.k !== 'opt' && (declared?.k === 'opt' || expr.k === 'name') ? this.present(value, budget) : undefined;
    }

    private compare(left: Value, right: Value, mask: number, reason: string): Formula {
        return this.expand(left, (a) =>
            this.expand(right, (b) => {
                if (a.k === 'absent' || b.k === 'absent') {
                    return a.k === b.k ? !!(mask & EQUAL) : !(mask & EQUAL);
                }
                if (a.k === 'bool' || b.k === 'bool') {
                    const yes = this.literal(true);
                    const l = a.k === 'bool' ? a.formula : this.compare(a, yes, EQUAL, reason);
                    const r = b.k === 'bool' ? b.formula : this.compare(b, yes, EQUAL, reason);
                    const equal = this.select(l, r, not(r));
                    return mask & EQUAL ? equal : not(equal);
                }
                return { k: 'relation', left: a.term, right: b.term, mask, reason };
            }),
        );
    }

    private typedValue(key: unknown[], ty: Ty | undefined, depth: number, constrain: boolean): Value {
        const type = ty?.k === 'opt' ? ty.inner : ty;
        const base = type && basePrimitive(type);
        const finite =
            type?.k === 'enum'
                ? type.decl.values.map((v) => v.name)
                : type?.k === 'tag'
                  ? type.decl.variants.map((v) => v.name)
                  : base === 'Bool'
                    ? [false, true]
                    : undefined;
        const scale = type && scaleOf(type);
        const step = base === 'Int' ? UNIT : base === 'Decimal' && scale !== undefined && scale >= 0 && scale <= 60 ? 10n ** BigInt(60 - scale) : undefined;
        const raw = this.term(key, { integer: base === 'Int', step, finite });
        let present: Formula = true;
        if (ty?.k === 'opt') present = this.truth(this.term(['presence', raw.id], { finite: [false, true] }), 'the optional value is present');
        if (constrain && (type?.k === 'dp' || type?.k === 'id') && !this.typed.has(raw.id))
            this.expandDeclaration(() => this.primitiveConstraints(type.decl, raw, present, depth));
        return this.choice(present, raw, ABSENT);
    }

    private primitiveConstraints(decl: DomainPrimitiveDecl, raw: Value, present: Formula, depth: number): void {
        const invariants = primitiveInvariants(decl);
        if (depth >= MAX_CALL_DEPTH) {
            if (invariants.length) this.hasOpaqueOperations = true;
            return;
        }
        this.constrain(raw.id);
        const env = new Map([['value', raw]]);
        for (const { expr, name } of invariants) {
            const label = this.options.command && !decl.constraint ? `invariant '${name}'` : 'constraint';
            const reason = `${label}${expr ? ` ${brief(expr)}` : ''} of '${decl.name}'`;
            this.assumeInvariant(expr, env, present, depth, reason);
        }
    }

    private assumeInvariant(expr: Expr | undefined, env: Bindings, present: Formula, depth: number, reason: string): void {
        if (!expr || !this.valid(expr)) {
            if (this.options.command) this.hasOpaqueOperations = true;
            return;
        }
        const value = this.lower(expr, env, depth + 1).value;
        this.assumptions.push(holds(any(not(present), this.truth(value, reason)), true, reason));
    }

    private bindingKey(binding: object, name: string): string {
        return `${this.objectId(binding)}:${name}`;
    }

    private field(
        receiver: Value,
        name: string,
        type: Ty | undefined,
        depth: number,
        declaration?: object,
        options?: { variant?: string; constrain?: boolean },
    ): Value {
        return this.map(receiver, (leaf) => {
            if (leaf.k === 'absent') return ABSENT;
            if (this.options.comparison) return this.options.comparison.field(leaf, name, options?.variant);
            const frame = this.frames.get(leaf.id);
            return (
                frame?.fields.get(name) ??
                this.typedValue(['field', leaf.id, name, declaration && this.objectId(declaration)], type, depth, options?.constrain !== false && !frame)
            );
        });
    }

    fieldBinding(declaration: Field, self?: Value): Value {
        const type = memberType(declaration);
        if (self) return this.field(self, declaration.name, type, 0, declaration);
        return this.typedValue(['name', this.objectId(declaration)], type, 0, true);
    }

    /** Bind each input and its declared constraints to the same terms that command rules read. */
    commandInput(declaration: Field, scope?: object): InputValue {
        const type = memberType(declaration);
        const value = this.typedValue(['name', this.objectId(declaration), ...(scope ? [this.objectId(scope)] : [])], type, 0, false);
        const input = { type, value, allowsEmptyList: declaration.multiplicity?.lower === 0 };
        const base = type.k === 'opt' ? type.inner : type;
        if (base.k !== 'struct' && base.k !== 'id' && base.k !== 'dp' && base.k !== 'list') return input;
        return this.expandDeclaration(() => this.constrainInput(declaration, input, true, 0)) ?? input;
    }

    private constrainInput(declaration: Field, input: InputValue, parentPresent: Formula, depth: number): InputValue {
        if (depth >= MAX_CALL_DEPTH) throw new ProofLimit();
        const { value, type } = input;
        const base = type.k === 'opt' ? type.inner : type;
        const raw = value.k === 'choice' ? value.yes : value;
        const present = value.k === 'choice' ? all(parentPresent, value.test) : parentPresent;
        if (base.k === 'id' || base.k === 'dp') this.primitiveConstraints(base.decl, raw, present, depth);
        const multiplicity = declaration.multiplicity;
        if (base.k === 'list' && multiplicity && ((multiplicity.lower ?? 0) > 0 || !multiplicity.unbounded)) {
            const { lower = 0, upper } = multiplicity;
            const reason = `multiplicity of '${declaration.name}'`;
            const length = this.lengthTerm(raw);
            const bound = (point: number, mask: number) =>
                this.assumptions.push(holds(any(not(present), this.compare(length, this.literal(BigInt(point) * UNIT), mask, reason)), true, reason));
            if (lower > 0 && Number.isSafeInteger(lower)) bound(lower, GREATER | EQUAL);
            if (upper !== undefined && !multiplicity.unbounded && Number.isSafeInteger(upper)) bound(upper, LESS | EQUAL);
        }
        if (base.k !== 'struct') return input;

        const decl = base.decl;
        const fields = new Map<string, InputValue>();
        const env = new Map<string, Value>();
        for (const field of [...includedFields(decl).map(({ field }) => field), ...fieldsOf(decl.members)]) {
            const type = memberType(field);
            const value = this.field(raw, field.name, type, depth, field, { constrain: false });
            fields.set(field.name, this.constrainInput(field, { value, type, allowsEmptyList: field.multiplicity?.lower === 0 }, present, depth + 1));
            this.bindMember(env, field, value);
        }
        for (const { name, expr } of invariantsOf(decl.members)) {
            const reason = `invariant '${name}' of '${decl.name}'${expr ? ` (${brief(expr)})` : ''}`;
            this.assumeInvariant(expr, env, present, depth, reason);
        }
        return { ...input, fields };
    }

    commandFrame(fields: ReadonlyMap<string, Value>, state?: StateDecl, kind?: KindDecl): Value {
        const id = this.next++;
        this.frames.set(id, { fields, state: state?.name, kind: kind?.name });
        return { k: 'term', id, term: { id } };
    }

    /** Match a witnessed field, including the members of a record, to its declared transfer. */
    commandTransfer(input: InputValue, value: Value | undefined, reason: string): Formula {
        if (!value) return not(this.present(input.value));
        const type = input.type.k === 'opt' ? input.type.inner : input.type;
        if (type.k !== 'struct' || !input.fields) return this.compare(input.value, value, EQUAL, reason);

        const present = this.present(input.value);
        const otherPresent = this.present(value);
        const parts = [this.select(present, otherPresent, not(otherPresent))];
        for (const field of [...includedFields(type.decl).map(({ field }) => field), ...fieldsOf(type.decl.members)]) {
            const member = input.fields.get(field.name)!;
            const actual = this.field(value, field.name, member.type, 0, field, { constrain: false });
            parts.push(any(not(present), this.commandTransfer(member, actual, reason)));
        }
        return all(...parts);
    }

    bindMember(env: Map<string, Value>, declaration: Field, value: Value): void {
        env.set(this.bindingKey(declaration, declaration.name), value);
    }

    unsetField(field: FieldDecl): Value {
        return this.typedValue(['unset', this.next++], memberType(field), 0, false);
    }

    groupBindings(group: InvariantGroup): Bindings {
        if (group.primitive?.base) {
            const { base, scale } = group.primitive;
            return new Map([['value', this.typedValue(['value'], { k: 'prim', name: base, scale }, 0, false)]]);
        }
        const self = group.aggregate && this.term(['frame', 'this']);
        const result = new Map(group.fields.map((f) => [this.bindingKey(f, f.name), this.fieldBinding(f, self)]));
        if (self && group.aggregate) {
            result.set('this', self);
            for (const [by, declaration] of [
                ['state', group.state],
                ['kind', group.kind],
            ] as const) {
                if (!declaration) continue;
                const why = `being in ${by} '${declaration.name}' of '${group.aggregate.name}'`;
                const tag = this.frameTag(self, group.aggregate, by);
                this.assumptions.push(holds(this.compare(tag, this.literal(declaration.name), EQUAL, why), true, why));
            }
        }
        return result;
    }

    private readName(expr: ExprOf<'name'>, env: Bindings, depth: number): Value {
        const symbol = this.facts.get(expr)?.symbol;
        if (symbol?.binding) {
            const local = env.get(this.bindingKey(symbol.binding, symbol.name));
            if (local) return local;
        }
        if (symbol?.kind === 'value' && env.has('value')) return env.get('value')!;
        if (symbol && isFieldSymbol(symbol)) {
            const bound = env.get(this.bindingKey(symbol.declaration, symbol.name));
            if (bound) return bound;
            const declared = this.typeOf(expr, true);
            // A bare field shared by several states resolves to the first state's declaration.
            // A command proof has the actual source frame, whose field can come from another state.
            const frame = this.options.command && symbol.kind === 'field' ? env.get('this') : undefined;
            if (frame) return this.field(frame, symbol.name, declared, depth, symbol.declaration);
            if (this.options.selfFields?.has(symbol.declaration))
                return this.field(this.term(['frame', 'this']), symbol.name, declared, depth, symbol.declaration);
            return this.typedValue(['name', this.objectId(symbol.declaration)], declared, depth, true);
        }
        if (symbol?.kind === 'lambdaVariable' && symbol.binding) {
            return (
                env.get(this.bindingKey(symbol.binding, symbol.name)) ??
                (this.options.sourceOrder ? this.term(['unbound', this.objectId(expr)]) : this.unknown(true))
            );
        }
        if (symbol?.kind === 'frame') return env.get(expr.name) ?? this.term(['frame', expr.name]);
        if (symbol?.declaration) return this.term(['declaration', this.objectId(symbol.declaration)]);
        return this.term(['name', expr.name]);
    }

    private typeOf(expr: Expr, declared = false): Ty | undefined {
        const fact = this.facts.get(expr);
        const symbol = fact?.symbol;
        if (!declared || !symbol) return fact?.type;
        if (isFieldSymbol(symbol)) {
            if (fact?.type?.k === 'frame') return fact.type;
            return memberType(symbol.declaration);
        }
        if (symbol.bindingDeclaration) return memberType(symbol.bindingDeclaration);
        return fact?.type;
    }

    private valid(expr: Expr): boolean {
        return this.facts.has(expr) && this.facts.get(expr)?.type?.k !== 'error';
    }

    private numeric(expr: ExprOf<'int'> | ExprOf<'decimal'>): Value {
        if (expr.k === 'int' && Number.isSafeInteger(expr.value)) return this.literal(BigInt(expr.negative ? -expr.value : expr.value) * UNIT);
        if (expr.k === 'decimal' && expr.value.length <= 250) {
            const [whole, fraction = ''] = expr.value.split('.');
            if (fraction.length <= 60) {
                const value = this.literal(BigInt(whole + fraction.padEnd(60, '0')) * (expr.negative ? -1n : 1n));
                if (this.options.command && value.k === 'term') value.term.fractionalDigits = Math.max(value.term.fractionalDigits ?? 0, fraction.length);
                return value;
            }
        }
        this.hasOpaqueOperations = true;
        return this.term(['number', expr.k, expr.negative, expr.value]);
    }

    private lengthTerm(input: Value): Value {
        return this.term(['length', input.id], { integer: true, step: UNIT, lengthOf: input.k === 'term' ? input.term : undefined });
    }

    private readLength(input: Value, expr: Expr): Value {
        const actual = input.k === 'term' && input.term.constant;
        if (typeof actual === 'string' && actual.length <= 4096) return this.literal(BigInt(Array.from(actual).length) * UNIT);
        const value = this.lengthTerm(input);
        if (!this.typed.has(value.id)) {
            this.constrain(value.id);
            const reason = 'the fact that a length is at least 0';
            this.assumptions.push(holds(this.compare(value, this.literal(0n), GREATER | EQUAL, brief(expr)), true, reason));
        }
        return value;
    }

    private arithmetic(expr: ExprOf<'binary'>, left: Value, right: Value): Value {
        if (this.options.command && (left.k === 'choice' || right.k === 'choice')) {
            return this.map(left, (a) => this.map(right, (b) => this.arithmetic(expr, a, b)));
        }
        const op = expr.op;
        const a = left.k === 'term' ? left.term : undefined;
        const b = right.k === 'term' ? right.term : undefined;
        const type = this.typeOf(expr);
        const integer = type?.k === 'prim' && type.name === 'Int';
        if (integer && a && b && (op === '+' || op === '-')) {
            if (typeof a.constant === 'bigint' && typeof b.constant === 'bigint') {
                const result = op === '+' ? a.constant + b.constant : a.constant - b.constant;
                if (result >= -BigInt(Number.MAX_SAFE_INTEGER) * UNIT && result <= BigInt(Number.MAX_SAFE_INTEGER) * UNIT) return this.literal(result);
            }
            const [base, c] = typeof a.constant === 'bigint' && op === '+' ? [b, a] : [a, b];
            if (base.integer && !base.shift && base.constant === undefined && typeof c.constant === 'bigint') {
                const offset = op === '+' ? c.constant : -c.constant;
                return this.term(['shift', base.id, String(offset)], { integer: true, step: UNIT, shift: { base, offset } });
            }
        }
        this.hasOpaqueOperations = true;
        return this.typedValue(['arithmetic', op, left.id, right.id], type, 0, false);
    }

    private temporal(expr: Expr): boolean {
        const declared = this.typeOf(expr, true);
        const base = declared && basePrimitive(declared.k === 'opt' ? declared.inner : declared);
        return (
            ['Date', 'Time', 'Timestamp', 'YearMonth', 'TimeZone'].some((name) => base === name) ||
            (this.options.command === true && (base === 'DateTime' || base === 'ZonedDateTime'))
        );
    }

    private opaque(expr: Expr, inputs: readonly Value[], depth: number, shape?: string): Value {
        this.hasOpaqueOperations = true;
        return this.typedValue(['opaque', shape ?? expr.k, inputs.map((x) => x.id)], this.typeOf(expr), depth, false);
    }

    private opaqueLambda(expr: Expr, env: Bindings, depth: number): Value {
        // The syntax shape binds local names. Attach resolved identities only for the free reads.
        const captures: Value[] = [];
        const local = new Set<Expr>();
        const collect = (node: Expr): void => {
            this.budget.spend();
            const symbol = this.facts.get(node)?.symbol;
            if (node.k === 'name' && !(symbol?.binding && local.has(symbol.binding))) captures.push(this.readName(node, env, depth));
            if (node.k === 'call' && symbol?.declaration) captures.push(this.term(['function', this.objectId(symbol.declaration)]));
            local.add(node);
            childExprs(node).forEach(collect);
        };
        collect(expr);
        return this.opaque(expr, captures, depth, predicateShape(expr));
    }

    private comparisonShape(expr: Expr): string | undefined {
        switch (expr.k) {
            case 'contains':
                return expr.k;
            case 'matches':
                return JSON.stringify([expr.k, expr.pattern]);
            case 'list':
                return JSON.stringify([expr.k, expr.items.map(({ spread }) => spread)]);
            default:
                return undefined;
        }
    }

    private walkComparison(expr: Expr, visit: (expr: Expr) => void, depth = 0): void {
        this.budget.spend();
        if (depth >= (this.options.comparison?.maxDepth ?? MAX_EXPRESSION_DEPTH)) throw new ProofLimit();
        visit(expr);
        for (const child of childExprs(expr)) this.walkComparison(child, visit, depth + 1);
    }

    private comparisonLambda(expr: ExprOf<'listMethod' | 'quantifier' | 'unique'>, env: Bindings, depth: number): Value {
        const collection = this.lower(expr.collection, env, depth).value;
        const captures = [collection];
        const names = new Map<string, string>();
        const local = new Set<Expr>([expr]);
        const types: (string | undefined)[] = [];
        const collect = (node: Expr): void => {
            const symbol = this.facts.get(node)?.symbol;
            const type = this.typeOf(node, true);
            const typeKey = type && this.options.comparison?.typeKey(type);
            types.push(typeKey);
            if (node.k === 'name' && !(symbol?.binding && local.has(symbol.binding))) {
                const value =
                    symbol?.kind === 'type' || symbol?.kind === 'context' ? this.term(['type-reference', typeKey]) : this.lower(node, env, depth).value;
                names.set(node.name, `capture:${value.id}`);
                captures.push(value);
            }
            // Functions inside an uninterpreted lambda can have changed bodies.
            if (node.k === 'call' && symbol?.declaration) captures.push(this.term(['function', this.objectId(symbol.declaration)]));
            local.add(node);
        };
        if (expr.k === 'unique') for (const key of expr.keys) this.walkComparison(key, collect);
        else if (expr.body) this.walkComparison(expr.body, collect);
        const placeholder: Expr = { k: 'name', name: '@collection', at: expr.collectionAt, text: '' };
        return this.opaque(expr, captures, depth, JSON.stringify([predicateShape({ ...expr, collection: placeholder }, names), types]));
    }

    private usedMatchBindings(body: Expr): Set<string> {
        const names = new Set<string>();
        this.walkComparison(body, (expr) => {
            const symbol = this.facts.get(expr)?.symbol;
            if (symbol?.binding === body) names.add(symbol.name);
        });
        return names;
    }

    private frameTag(subject: Value, agg: AggregateDecl, by: 'state' | 'kind'): Value {
        const actual = this.frames.get(subject.id)?.[by];
        if (actual !== undefined) return this.literal(actual);
        const alternatives = by === 'state' ? statesOf(agg) : kindsOf(agg);
        return this.term(['discriminator', subject.id, by], { finite: alternatives.map((d) => d.name) });
    }

    private match(expr: ExprOf<'match'>, subject: Value, env: Bindings, depth: number, children: Edge[]): Value {
        const type = this.typeOf(expr.subject);
        const frame = type?.k === 'frame' ? type.aggregate : undefined;
        const byState = frame && expr.cases.some((c) => c.names.some((n) => statesOf(frame.agg).some((s) => s.name === n.name)));
        const tag = frame
            ? this.frameTag(subject, frame.agg, byState ? 'state' : 'kind')
            : type?.k === 'union'
              ? this.field(
                    subject,
                    discriminatorOf(type.decl),
                    type.decl.tagType?.target ? { k: 'enum', decl: type.decl.tagType.target } : { k: 'tag', decl: type.decl },
                    depth,
                )
              : subject;
        const arms: { test: Formula; value: Value }[] = [];
        for (const arm of expr.cases) {
            const reason = `the '${arm.names.map((n) => n.name).join(' | ')}' case of 'match (${expr.subject.text})'`;
            const test = any(...arm.names.map(({ name }) => this.compare(tag, this.literal(name), EQUAL, reason)));
            const bindings = new Map(env);
            const used = this.options.comparison && arm.bindings.length ? this.usedMatchBindings(arm.body) : undefined;
            for (const name of arm.bindings) {
                if (used && !used.has(name)) continue;
                const member = this.matchField(type, arm.names[0].name, name);
                bindings.set(
                    this.bindingKey(arm.body, name),
                    this.field(subject, name, member && memberType(member), depth, member, { variant: arm.names[0].name }),
                );
            }
            const visit = this.lower(arm.body, bindings, depth);
            const invariants =
                frame && type?.k === 'frame' && type.param && depth === 0
                    ? this.expandDeclaration(() => this.caseInvariants(frame, subject, tag, byState ? 'state' : 'kind', arm.names))
                    : undefined;
            children.push({ visit, when: holds(test, true, reason), invariants });
            arms.push({ test, value: visit.value });
        }
        // The type checker enforces exhaustiveness.
        let result = arms.pop()?.value ?? this.opaque(expr, [subject], depth);
        for (const { test, value } of arms.reverse()) result = this.choice(test, value, result);
        return result;
    }

    /** A case on a function's aggregate input can use the invariants declared for that alternative. */
    private caseInvariants(frame: AggregateFrame, subject: Value, tag: Value, by: 'state' | 'kind', names: readonly { name: string }[]): Condition[] {
        const alternatives = by === 'state' ? statesOf(frame.agg) : kindsOf(frame.agg);
        const out: Condition[] = [];
        for (const alternative of alternatives) {
            if (!names.some(({ name }) => name === alternative.name)) continue;
            const env = new Map<string, Value>();
            for (const field of [...frame.common.values(), ...fieldsOf(alternative.members)]) {
                env.set(this.bindingKey(field, field.name), this.field(subject, field.name, memberType(field), 0, field));
            }
            for (const { name, expr } of invariantsOf(alternative.members)) {
                if (!expr || !this.valid(expr)) continue;
                const reason = `invariant '${name}' of ${by} '${alternative.name}' (${brief(expr)})`;
                const test = this.compare(tag, this.literal(alternative.name), EQUAL, reason);
                const value = this.lower(expr, env, 1).value;
                out.push(holds(any(not(test), this.truth(value, reason)), true, reason));
            }
        }
        return out;
    }

    private matchField(type: Ty | undefined, alternative: string, name: string): Field | undefined {
        if (type?.k === 'union') return fieldsOf(type.decl.variants.find((v) => v.name === alternative)?.members ?? []).find((f) => f.name === name);
        if (type?.k !== 'frame' || !type.aggregate) return undefined;
        const { agg } = type.aggregate;
        const state = statesOf(agg).find((s) => s.name === alternative);
        const kind = kindsOf(agg).find((k) => k.name === alternative);
        return (
            (state && fieldsOf(state.members).find((f) => f.name === name)) || (kind && kindFields(kind).find((f) => f.name === name)) || type.fields.get(name)
        );
    }

    lower(expr: Expr, env: Bindings = new Map(), depth = 0): Visit {
        if (this.nesting >= (this.options.comparison?.maxDepth ?? MAX_EXPRESSION_DEPTH)) {
            if (this.expansion || this.options.sourceOrder || this.options.comparison || this.options.budget) throw new ProofLimit();
            return { expr, value: this.unknown(this.typeOf(expr)?.k === 'opt'), children: [], incomplete: true };
        }
        const parent = this.loweringBudget;
        if (!this.expansion && !this.options.sourceOrder && !this.options.comparison && !this.options.budget) this.loweringBudget = new ProofBudget();
        this.nesting++;
        try {
            this.budget.spend();
            return this.lowerNode(expr, env, depth);
        } finally {
            this.nesting--;
            this.loweringBudget = parent;
        }
    }

    private lowerNode(expr: Expr, env: Bindings, depth: number): Visit {
        const children: Edge[] = [];
        const child = (node: Expr, when?: Condition, bindings = env) => {
            const visit = this.lower(node, bindings, depth);
            children.push({ visit, when });
            return visit.value;
        };
        const context = (node: Expr, value: Value, truth: boolean, earlier = false): Condition => ({
            ...holds(this.truth(value, brief(node)), truth, earlier ? `the fact that ${brief(node)} comes first and is false here` : pathReason(node, truth)),
            branch: { test: brief(node), earlier },
        });
        const evaluate = (): Value => {
            const input = this.options.comparison?.read(expr, depth);
            if (input) return input;
            switch (expr.k) {
                case 'name':
                    return this.readName(expr, env, depth);
                case 'null':
                    return ABSENT;
                case 'int':
                case 'decimal':
                    return this.numeric(expr);
                case 'bool':
                case 'string':
                    return this.literal(expr.value);
                case 'member': {
                    const symbol = this.facts.get(expr)?.symbol;
                    if (this.options.comparison && (symbol?.kind === 'enumValue' || symbol?.kind === 'unionTag')) return this.literal(symbol.name);
                    const receiver = child(expr.receiver);
                    if (symbol?.kind === 'enumValue' || symbol?.kind === 'unionTag') return this.literal(symbol.name);
                    const declared = this.typeOf(expr, true);
                    const type = expr.optional && symbol?.kind === 'discriminator' && declared?.k === 'opt' ? declared.inner : declared;
                    return this.field(receiver, expr.member, type, depth, symbol?.kind === 'field' ? symbol.declaration : undefined);
                }
                case 'not':
                    return this.bool(not(this.truth(child(expr.operand), brief(expr.operand))));
                case 'exists':
                    return this.bool(this.present(child(expr.operand)));
                case 'length':
                    return this.readLength(child(expr.operand), expr);
                case 'count':
                    return this.readLength(child(expr.collection), expr);
                case 'conditional': {
                    const test = child(expr.test);
                    const ifTrue = child(expr.ifTrue, context(expr.test, test, true));
                    const ifFalse = child(expr.ifFalse, context(expr.test, test, false, !!expr.firstBranch));
                    return this.choice(this.truth(test, brief(expr.test)), ifTrue, ifFalse);
                }
                case 'match':
                    return this.match(expr, child(expr.subject), env, depth, children);
                case 'range': {
                    const value = child(expr.operand);
                    const lower = child(expr.lower);
                    const upper = child(expr.upper);
                    if ([expr.operand, expr.lower, expr.upper].some((e) => this.temporal(e))) return this.opaque(expr, [value, lower, upper], depth);
                    return this.bool(all(this.compare(value, lower, GREATER | EQUAL, brief(expr)), this.compare(value, upper, LESS | EQUAL, brief(expr))));
                }
                case 'binary': {
                    const left = child(expr.left);
                    const { op } = expr;
                    if (op === 'and' || op === 'or' || op === 'implies') {
                        const right = child(expr.right, context(expr.left, left, op !== 'or'));
                        const a = this.truth(left, brief(expr.left));
                        const b = this.truth(right, brief(expr.right));
                        return this.bool(op === 'and' ? all(a, b) : any(op === 'implies' ? not(a) : a, b));
                    }
                    if (op === '??') {
                        const present = this.present(left);
                        const fallback = child(expr.right, holds(present, false, `${brief(expr.left)} is absent`));
                        return this.map(left, (leaf) => (leaf.k === 'absent' ? fallback : leaf));
                    }
                    const right = child(expr.right);
                    if (op === '+' || op === '-' || op === '*' || op === '/') return this.arithmetic(expr, left, right);
                    if (left.id !== right.id && [expr.left, expr.right].some((e) => this.temporal(e))) return this.opaque(expr, [left, right], depth, op);
                    return this.bool(this.compare(left, right, MASKS[op], brief(expr)));
                }
                case 'call': {
                    const args = expr.args.map((arg) => child(arg));
                    const f = this.functionOf(expr);
                    if (!f || !this.valid(f.expr) || depth >= MAX_CALL_DEPTH) {
                        if (this.options.comparison) throw new ProofLimit();
                        return this.opaque(expr, args, depth, f ? f.id : expr.name);
                    }
                    const constant = this.options.constantFunctions?.get(f);
                    const type = this.typeOf(expr);
                    if (depth === 0 && this.options.constantFunctions && type && isBool(type) && (!f.params.length || constant !== undefined)) {
                        // A constant Boolean result can determine reachability without producing a warning at the call site.
                        const call = this.opaque(expr, args, depth, f.id);
                        if (!this.constantCalls.has(call.id)) {
                            const equality =
                                constant !== undefined
                                    ? this.compare(call, this.literal(constant), EQUAL, brief(expr))
                                    : this.expandDeclaration(() => this.compare(call, this.lower(f.expr, new Map(), depth + 1).value, EQUAL, brief(expr)));
                            if (equality !== undefined) this.constantCalls.set(call.id, holds(equality));
                        }
                        return call;
                    }
                    const values = new Map(f.params.map((param, i) => [this.bindingKey(param, param.name), args[i]!]));
                    return this.expandDeclaration(() => this.lower(f.expr, values, depth + 1).value) ?? this.opaque(expr, args, depth, f.id);
                }
                case 'quantifier':
                case 'listMethod':
                case 'unique': {
                    if (this.options.comparison) return this.comparisonLambda(expr, env, depth);
                    child(expr.collection);
                    const collection = this.typeOf(expr.collection);
                    const bindings = new Map(env);
                    if (expr.param)
                        bindings.set(
                            this.bindingKey(expr, expr.param),
                            this.typedValue(['lambda', this.objectId(expr)], collection?.k === 'list' ? collection.elem : undefined, depth, true),
                        );
                    if (expr.k === 'unique') expr.keys.forEach((key) => child(key, undefined, bindings));
                    else if (expr.body) child(expr.body, undefined, bindings);
                    return this.opaqueLambda(expr, env, depth);
                }
                default: {
                    const inputs = childExprs(expr).map((node) => child(node));
                    const comparisonShape = this.options.comparison && this.comparisonShape(expr);
                    return this.opaque(expr, inputs, depth, comparisonShape || predicateShape(expr));
                }
            }
        };
        try {
            return { expr, value: evaluate(), children };
        } catch (error) {
            if (!(error instanceof ProofLimit) || this.expansion || this.options.sourceOrder || this.options.comparison || this.options.budget) throw error;
            // Preserve lowered children and visit any remaining written operands with weaker facts.
            const visited = new Set(children.map(({ visit }) => visit.expr));
            for (const pending of childExprs(expr)) if (!visited.has(pending)) child(pending);
            return { expr, value: this.unknown(this.typeOf(expr)?.k === 'opt'), children, incomplete: true };
        }
    }
}
