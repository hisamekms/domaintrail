import { AstUtils, type AstNode } from 'langium';
import { methodForm, nullComparison, patternSource } from './methods.js';
import type { Location } from '@domaintrail/kernel';
import {
    isAggregate,
    isInitial,
    isKind,
    isCommandCase,
    isBinaryExpr,
    isBoolLiteral,
    isContainsExpr,
    isCountExpr,
    isDecimalLiteral,
    isEntity,
    isCallExpr,
    isConditionalExpr,
    isFirstExpr,
    isListLiteral,
    isMatchExpr,
    isExistsExpr,
    isNullLiteral,
    isIntLiteral,
    isLengthExpr,
    isMatchesExpr,
    isMemberAccess,
    isNameRef,
    isNotExpr,
    isQuantifierExpr,
    isRangeExpr,
    isStringLiteral,
    isUniqueExpr,
    isEnumDecl,
    isErrorDecl,
    isEventDecl,
    isEventRoleField,
    isFieldSet,
    isIdType,
    isInvariant,
    isOwnsField,
    isPolicy,
    isAllowClause,
    isRuleDecl,
    isUndecidedDecl,
    isRuleStateAtom,
    isRuleChangeAtom,
    isPrimitiveDecl,
    isReferenceField,
    isUnionDecl,
    isValueObject,
    isVerifiedDecl,
    type EventRoleField,
    type Command,
    type Change,
    type Outcome,
    type Kind,
    type ContextElement,
    type Expression,
    type Invariant,
    type Multiplicity,
    type Parameter,
    type Requirement,
    type State,
    type TypeRef,
} from './generated/ast.js';
import { LabelResolver, docComment } from './labels.js';
import { expressionText } from './format.js';
import { lowerFirst } from './first.js';
import { cardinality, multiplicityText } from '../../domain/types.js';
import type { FileResolver } from './site.js';
import { regexSource } from './regex-source.js';
import { undecidedModel } from './undecided.js';
import { clauseReading } from '../../domain/rules/rule-reading.js';
import type { SourceModel } from '../../domain/source-model.js';
import type { PolicyModel } from '../../domain/model.js';
import { lifecyclesOf } from '../../domain/lifecycle.js';
import {
    commandsOf,
    commonFields,
    discriminatorOf,
    fieldSetsOf,
    fieldsOf,
    includedFields,
    invariantsOf,
    kindsOf,
    primitiveInvariants,
    statesOf,
    type FieldLike,
    type ModelIndex,
    type WithFieldSets,
} from './model-index.js';
import { commandId, contextName, elementId, kindId, qualifiedName, stateId } from '../../domain/ids.js';
import type {
    BinaryOp,
    CommandModel,
    ContextModel,
    ElementId,
    Described,
    DomainModel,
    ElementKind,
    ElementModel,
    ExprModel,
    FieldModel,
    InvariantModel,
    QualifiedName,
    RequirementModel,
    StateModel,
    TypeExpr,
    VariantModel,
} from '../../domain/model.js';

/** Builds the Typed Model. Tolerates unresolved references so that the view can render models with semantic errors. */
export function buildModel(
    index: ModelIndex,
    fileOf: FileResolver,
    source: SourceModel,
    bindings: ReadonlyMap<string, Pick<PolicyModel, 'binding' | 'selection'>>,
): DomainModel {
    const elements = new Map<string, ElementModel>();
    const labels = new LabelResolver(index);
    const field = (f: FieldLike | EventRoleField | Parameter): FieldModel => fieldModel(f, labels);
    const loc = (node: AstNode): Location => ({
        file: fileOf(AstUtils.getDocument(node).uri.toString()),
        line: (node.$cstNode?.range.start.line ?? 0) + 1,
        endLine: (node.$cstNode?.range.end.line ?? 0) + 1,
    });

    /** Fields taken from the element's field sets, marked with the field set they come from. */
    const included = (el: WithFieldSets): FieldModel[] => includedFields(el).map(({ field: f, fieldSet }) => ({ ...field(f), fieldSet: qname(fieldSet) }));
    const fieldSets = (el: WithFieldSets): QualifiedName[] => fieldSetsOf(el).map(qname);

    for (const el of index.elements) {
        const id = elementId(el.$container.name, el.name);
        if (elements.has(id)) continue; // duplicate, reported by M002
        const head = { id, context: contextName(el.$container.name), name: el.name };
        const common = { location: loc(el), ...described(el) };
        elements.set(id, element(el));

        function element(el: ContextElement): ElementModel {
            if (isIdType(el) || isPrimitiveDecl(el)) {
                const invariants = primitiveInvariants(el).map((i): InvariantModel => ({
                    name: i.name,
                    ...optional('source', i.expr && sourceText(i.expr)),
                    ...(i.expr && { expr: exprModel(i.expr) }),
                    ...(isInvariant(i.node) && i.node.external && { externalReason: i.node.external.reason }),
                    ...optional('label', i.label),
                    ...optional('doc', i.node === i.expr ? undefined : docComment(i.node)),
                }));
                return {
                    ...head,
                    kind: isIdType(el) ? 'id' : 'primitive',
                    ...common,
                    base: el.base,
                    ...(el.scale !== undefined && { scale: el.scale }),
                    invariants,
                };
            }
            if (isVerifiedDecl(el)) {
                const verified = {
                    of: typeExpr(el.base),
                    ...(el.context && { for: { type: typeExpr(el.context), optional: el.contextOptional } }),
                    errors: [...new Set(el.errors.map(refName))],
                };
                return { ...head, kind: 'verified', ...common, verified };
            }
            if (isEnumDecl(el)) return { ...head, kind: 'enum', ...common, values: el.values.map((v) => ({ name: v.name, ...optional('label', v.label) })) };
            if (isUnionDecl(el)) {
                const bound = el.tagType?.ref;
                const variants = el.variants.map((v): VariantModel => {
                    // A variant without a label uses the label of the enum value it stands for.
                    const label = v.label ?? bound?.values.find((x) => x.name === v.name)?.label;
                    return {
                        name: v.name,
                        ...optional('label', label),
                        ...optional('doc', docComment(v)),
                        fields: fieldsOf(v.members).map(field),
                        invariants: invariantsOf(v.members).map(invariant),
                    };
                });
                return {
                    ...head,
                    kind: 'union',
                    ...common,
                    discriminator: discriminatorOf(el),
                    ...(bound && { tagType: qname(bound) }),
                    variants,
                };
            }
            if (isAggregate(el)) {
                return {
                    ...head,
                    kind: 'aggregate',
                    ...common,
                    fieldSets: fieldSets(el),
                    fields: [...included(el), ...commonFields(el).map(field)],
                    invariants: invariantsOf(el.members).map(invariant),
                    states: statesOf(el).map((s) => state(id, s, loc, field)),
                    commands: commandsOf(el).map((c) => command(id, c, loc, field)),
                    initials: [
                        ...el.members.filter(isInitial).map((i) => ({ state: i.state.$refText, kinds: [] })),
                        ...kindsOf(el).flatMap((k) => k.members.filter(isInitial).map((i) => ({ state: i.state.$refText, kinds: [k.name] }))),
                    ],
                    kinds: kindsOf(el).map((k) => kind(id, k, loc, field)),
                    validStates: validStatesOf(
                        source.elements.find(
                            (x): x is import('../../domain/source-model.js').AggregateDecl =>
                                x.kind === 'aggregate' && x.context === el.$container.name && x.name === el.name,
                        ),
                    ),
                };
            }
            if (isUndecidedDecl(el)) return { ...head, ...common, kind: 'undecided', undecided: undecidedModel(el) };
            if (isRuleDecl(el)) {
                const declaration = source.byName.get(id)?.find((entry) => entry.kind === 'rule');
                return {
                    ...head,
                    kind: 'rule',
                    ...common,
                    rule: {
                        participants: el.participants.map((p) => ({
                            name: p.name,
                            aggregate: refName(p.aggregate),
                            ...(p.join && { reference: p.join.$refText }),
                            optional: p.optional,
                            unique: p.join?.ref?.unique ?? false,
                        })),
                        clauses: el.clauses.map((clause, index) => {
                            const allow = isAllowClause(clause);
                            const expression = allow ? clause.guard : clause.body;
                            const text = sourceText(expression);
                            const resolved = declaration?.clauses[index];
                            return {
                                form: allow ? 'allow' : clause.form,
                                body: exprModel(expression),
                                source: allow ? `${clause.participant.$refText}.${clause.command.$refText} while ${text}` : text,
                                reading: declaration && resolved ? clauseReading(declaration, resolved, source) : text,
                                ...(allow && { participant: clause.participant.$refText, command: clause.command.$refText }),
                            };
                        }),
                    },
                };
            }
            if (isPolicy(el)) {
                return {
                    ...head,
                    kind: 'policy',
                    ...common,
                    policy: {
                        event: refName(el.event),
                        aggregate: refName(el.aggregate),
                        command: el.command.$refText,
                        ...(bindings.get(id) ?? { binding: { status: 'invalid' } }),
                    },
                };
            }
            if (isFieldSet(el)) return { ...head, kind: 'fieldSet', ...common, fields: fieldsOf(el.members).map(field) };
            if (isEventDecl(el))
                return {
                    ...head,
                    kind: 'event',
                    ...common,
                    fieldSets: fieldSets(el),
                    fields: [...included(el), ...el.members.map(field)],
                    persistent: el.persistent,
                };
            const fields = [...included(el), ...fieldsOf(el.members).map(field)];
            if (isErrorDecl(el)) return { ...head, kind: 'error', ...common, fieldSets: fieldSets(el), fields };
            const invariants = invariantsOf(el.members).map(invariant);
            return { ...head, kind: isEntity(el) ? 'entity' : 'valueObject', ...common, fieldSets: fieldSets(el), fields, invariants };
        }
    }
    const contexts = index.contextNames.map((ctx): ContextModel => ({
        name: contextName(ctx),
        ...optional('label', labels.contextLabel(ctx)),
        ...optional('doc', labels.contextDoc(ctx)),
        shared: index.sharedContexts.includes(ctx),
        terms: [...labels.termsOf(ctx).values()].map((t) => ({ name: t.name, label: t.label, ...optional('doc', docComment(t)) })),
        functions: index.fragments
            .filter((c) => c.name === ctx)
            .flatMap((c) => c.functions)
            .map((f) => ({
                name: f.name,
                ...optional('label', f.label),
                ...optional('doc', docComment(f)),
                params: f.params.map(field),
                returns: typeExpr(f.returns),
                cardinality: cardinality(f.multiplicity),
                expr: exprModel(f.body),
                source: sourceText(f.body),
                location: loc(f),
            })),
    }));
    return { contexts, elements: [...elements.values()] };
}

/** The qualified name of a declaration of a context. */
const qname = (decl: { name: string; $container: { name: string } }): QualifiedName => qualifiedName(`${decl.$container.name}.${decl.name}`);

/** A reference by qualified name: the target's, or as written when it does not resolve. */
const refName = (r: { ref?: ContextElement; $refText: string }): QualifiedName => (r.ref ? qname(r.ref) : qualifiedName(r.$refText));

/** Label and `///` description of a declaration, omitting absent values. */
function described(node: AstNode & { label?: string }): Described {
    return { ...optional('label', node.label), ...optional('doc', docComment(node)) };
}

const optional = <K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a computed key is typed as a string index
    (value ? { [key]: value } : {}) as Partial<Record<K, string>>;

function kindOf(el: ContextElement): ElementKind {
    if (isIdType(el)) return 'id';
    if (isPrimitiveDecl(el)) return 'primitive';
    if (isVerifiedDecl(el)) return 'verified';
    if (isEnumDecl(el)) return 'enum';
    if (isValueObject(el)) return 'valueObject';
    if (isUnionDecl(el)) return 'union';
    if (isEntity(el)) return 'entity';
    if (isAggregate(el)) return 'aggregate';
    if (isEventDecl(el)) return 'event';
    if (isErrorDecl(el)) return 'error';
    if (isFieldSet(el)) return 'fieldSet';
    if (isPolicy(el)) return 'policy';
    if (isRuleDecl(el)) return 'rule';
    if (isUndecidedDecl(el)) return 'undecided';
    throw new Error(`unknown element ${(el as AstNode).$type}`);
}

function typeExpr(ref: TypeRef | undefined): TypeExpr {
    if (ref?.primitive) return { kind: 'primitive', name: ref.primitive, ...(ref.scale !== undefined && { scale: ref.scale }) };
    const target = ref?.decl?.ref;
    const text = ref?.decl?.$refText ?? '';
    if (!target) return { kind: 'ref', ref: qualifiedName(text), text };
    return { kind: 'ref', ref: qname(target), text, target: kindOf(target) };
}

/** How many times a multiplicity allows: once without one, `?` at most once. */
function bounds(m: Multiplicity | undefined): { lower: number; upper?: number } {
    if (!m) return { lower: 1, upper: 1 };
    if (m.optional) return { lower: 0, upper: 1 };
    return m.unbounded ? { lower: m.lower ?? 0 } : { lower: m.lower ?? 0, upper: m.upper ?? 0 };
}

function fieldModel(f: FieldLike | EventRoleField | Parameter, labels: LabelResolver): FieldModel {
    const t = isReferenceField(f) || isEventRoleField(f) ? f.target : undefined;
    const target = t?.ref ? qname(t.ref) : t?.$refText !== undefined ? qualifiedName(t.$refText) : undefined;
    const label = labels.fieldLabel(f);
    const doc = labels.fieldDoc(f);
    return {
        name: f.name,
        kind: f.$type === 'Parameter' ? 'param' : isOwnsField(f) ? 'owns' : isReferenceField(f) || isEventRoleField(f) ? 'references' : 'field',
        type: typeExpr(f.type),
        cardinality: cardinality(f.multiplicity),
        multiplicity: multiplicityText(f.multiplicity),
        ...(target !== undefined && { target }),
        ...(isReferenceField(f) && f.unique && { unique: true }),
        ...(isEventRoleField(f) && {
            eventRole: {
                fromEmitter: f.fromEmitter,
                ...(f.emitterReference && { emitterReference: f.emitterReference.$refText }),
            },
        }),
        ...(label && { label: label.label, labelSource: label.source }),
        ...(doc && { doc }),
        readonly: 'readonly' in f && f.readonly === true,
    };
}

function invariant(inv: Invariant): InvariantModel {
    return {
        name: inv.name,
        ...optional('source', inv.expr && sourceText(inv.expr)),
        ...(inv.expr && { expr: exprModel(inv.expr) }),
        ...optional('externalReason', inv.external?.reason),
        ...described(inv),
    };
}

function requirement(r: Requirement): RequirementModel {
    return {
        name: r.name,
        ...optional('source', r.expr && sourceText(r.expr)),
        ...(r.expr && { expr: exprModel(r.expr) }),
        error: refName(r.error),
        ...optional('externalReason', r.external?.reason),
        ...described(r),
    };
}

/** The operators as the grammar writes them, as the model names them. */
const BINARY_OPS: Readonly<Record<string, BinaryOp>> = {
    implies: 'implies',
    or: 'or',
    '||': 'or',
    and: 'and',
    '&&': 'and',
    '==': 'eq',
    '!=': 'ne',
    '<': 'lt',
    '<=': 'le',
    '>': 'gt',
    '>=': 'ge',
    '??': 'coalesce',
    '+': 'add',
    '-': 'sub',
    '*': 'mul',
    '/': 'div',
};

// M3 (trial): the parameters of the `.with` handlers being read, each with the variant's fields it reads (build-source.ts)
const handlers: { readonly param: string; readonly fields: string[] }[] = [];

/** The tree of an expression (syntax only; the model has no errors when it is read for generated checks). */
type MatchCaseModel = Extract<ExprModel, { k: 'match' }>['cases'][number];

function exprModel(e: Expression): ExprModel {
    const handler = handlers.at(-1);
    if (handler && isMemberAccess(e) && !e.call && !e.optional && isNameRef(e.receiver) && e.receiver.name === handler.param) {
        if (!handler.fields.includes(e.member)) handler.fields.push(e.member);
        return { k: 'name', name: e.member };
    }
    if (isBoolLiteral(e)) return { k: 'bool', value: e.value === 'true' };
    if (isIntLiteral(e)) return { k: 'int', value: e.negative ? -e.value : e.value };
    if (isDecimalLiteral(e)) return { k: 'decimal', value: `${e.negative ? '-' : ''}${e.value}` };
    if (isStringLiteral(e)) return { k: 'string', value: e.value };
    if (isNameRef(e)) return { k: 'name', name: e.name };
    if (isMemberAccess(e)) {
        const m = methodForm(e);
        if (m.k === 'length') return { k: 'length', operand: exprModel(e.receiver) };
        if (m.k === 'quantifier')
            return { k: 'quantifier', quantifier: m.quantifier, collection: exprModel(e.receiver), param: m.param, body: exprModel(m.body) };
        if (m.k === 'contains') return { k: 'contains', collection: exprModel(e.receiver), element: exprModel(m.element) };
        if (m.k === 'unique')
            return { k: 'unique', collection: exprModel(e.receiver), ...(m.param !== undefined && { param: m.param }), keys: m.keys.map(exprModel) };
        if (m.k === 'matches') return { k: 'matches', operand: exprModel(e.receiver), pattern: patternSource(m.pattern) };
        if (m.k === 'round') return { k: 'round', operand: exprModel(e.receiver), scale: exprModel(m.scale) };
        if (m.k === 'listMethod')
            return {
                k: 'listMethod',
                method: m.method,
                collection: exprModel(e.receiver),
                ...(m.param !== undefined && { param: m.param }),
                ...(m.body && { body: exprModel(m.body) }),
            };
        return { k: 'member', receiver: exprModel(e.receiver), member: e.member, ...(e.optional && { optional: true }) };
    }
    if (isRuleStateAtom(e))
        return {
            k: 'ruleState',
            participant: e.subject.$refText,
            enters: e.operator === 'becomes',
            selectors: e.selectors.map((s) => s.$refText),
            byKind: e.selectors.every((s) => isKind(s.ref)),
        };
    if (isRuleChangeAtom(e)) return { k: 'ruleChange', participant: e.subject.$refText, field: e.field.$refText };
    if (isNotExpr(e)) return { k: 'not', operand: exprModel(e.operand) };
    const nullCompared = nullComparison(e);
    if (nullCompared) {
        const exists: ExprModel = { k: 'exists', operand: exprModel(nullCompared.operand) };
        return nullCompared.present ? exists : { k: 'not', operand: exists };
    }
    if (isNullLiteral(e)) return { k: 'bool', value: false }; // `null` alone is reported (parse.ts)
    if (isBinaryExpr(e)) return { k: 'binary', op: BINARY_OPS[e.op], left: exprModel(e.left), right: exprModel(e.right) };
    if (isMatchExpr(e))
        return {
            k: 'match',
            subject: exprModel(e.subject),
            cases: [
                ...e.cases.map((c): MatchCaseModel => ({ names: [c.variant, ...c.alternatives], bindings: [...c.bindings], body: exprModel(c.body) })),
                ...e.whenCases.map((c): MatchCaseModel => ({ names: [c.variant], bindings: [...c.bindings], body: exprModel(c.body) })),
                ...e.withCases.map((c): MatchCaseModel => {
                    const handler = { param: c.param.name, fields: [] as string[] };
                    handlers.push(handler);
                    try {
                        const body = exprModel(c.body);
                        return { names: [c.variant], bindings: handler.fields, body };
                    } finally {
                        handlers.pop();
                    }
                }),
            ],
        };
    if (isCallExpr(e)) return { k: 'call', name: e.function, args: e.args.map(exprModel) };
    if (isListLiteral(e)) return { k: 'list', items: e.items.map((i) => ({ spread: i.spread, value: exprModel(i.value) })) };
    if (isConditionalExpr(e)) return { k: 'conditional', test: exprModel(e.test), ifTrue: exprModel(e.ifTrue), ifFalse: exprModel(e.ifFalse) };
    if (isFirstExpr(e)) return lowerFirst(e, exprModel, (_branch, test, ifTrue, ifFalse) => ({ k: 'conditional', test, ifTrue, ifFalse }));
    if (isRangeExpr(e)) return { k: 'range', operand: exprModel(e.operand), lower: exprModel(e.lower), upper: exprModel(e.upper) };
    if (isCountExpr(e)) return { k: 'count', collection: exprModel(e.collection) };
    if (isExistsExpr(e)) return { k: 'exists', operand: exprModel(e.operand) };
    if (isLengthExpr(e)) return { k: 'length', operand: exprModel(e.operand) };
    if (isMatchesExpr(e)) return { k: 'matches', operand: exprModel(e.operand), pattern: regexSource(e) };
    if (isUniqueExpr(e)) return { k: 'unique', collection: exprModel(e.collection), ...(e.param && { param: e.param.name }), keys: e.keys.map(exprModel) };
    if (isContainsExpr(e)) return { k: 'contains', collection: exprModel(e.collection), element: exprModel(e.element) };
    if (isQuantifierExpr(e))
        return { k: 'quantifier', quantifier: e.quantifier, collection: exprModel(e.collection), param: e.param.name, body: exprModel(e.body) };
    return { k: 'bool', value: false }; // unreachable for a parsed expression
}

const sourceText = (e: AstNode | undefined): string => (e ? expressionText(e) : '');

function state(aggId: ElementId, s: State, loc: (n: AstNode) => Location, field: (f: FieldLike) => FieldModel): StateModel {
    return {
        id: stateId(aggId, s.name),
        name: s.name,
        ...described(s),
        fields: fieldsOf(s.members).map(field),
        invariants: invariantsOf(s.members).map(invariant),
        location: loc(s),
    };
}

function command(aggId: ElementId, c: Command, loc: (n: AstNode) => Location, field: (f: Parameter) => FieldModel): CommandModel {
    return {
        id: commandId(aggId, c.name),
        name: c.name,
        ...described(c),
        factory: c.factory,
        reaction: c.reaction,
        params: c.params.map(field),
        transitions: c.transitions.map((t) => ({ from: t.from.map((r) => r.$refText), to: t.to.map((r) => r.$refText) })),
        outcomes: c.outcomes.map(outcome),
        legacy: c.transitions.length > 0 || c.changes.length > 0 || c.emits.length > 0 || (c.outcomes.length === 0 && !kindCases(c).length),
        ...(isKind(c.$container) && { kind: c.$container.name }),
        requires: c.requirements.map(requirement),
        changes: c.changes.map((ch) => ch.field),
        assignments: assignments(c.changes),
        ...(c.ensures && { ensures: { expr: exprModel(c.ensures), source: sourceText(c.ensures) } }),
        emits: c.emits.map((e) => ({
            event: refName(e.event),
            cardinality: cardinality(e.multiplicity),
            multiplicity: multiplicityText(e.multiplicity),
            ...bounds(e.multiplicity),
            ...(e.when && { when: { from: e.when.from.map((r) => r.$refText), to: e.when.to.map((r) => r.$refText) } }),
        })),
        errors: [...new Set([...c.errors, ...c.requirements.map((r) => r.error)].map(refName))],
        declaredErrors: [...new Set(c.errors.map(refName))],
        location: loc(c),
    };
}

/** `changes x = expr` entries, in order. */
const assignments = (changes: readonly Change[]) =>
    changes.flatMap((ch) => (ch.value ? [{ field: ch.field, expr: exprModel(ch.value), source: sourceText(ch.value) }] : []));

function outcome(o: Outcome): import('../../domain/model.js').OutcomeModel {
    return {
        name: o.name,
        from: o.from.map((r) => r.$refText),
        to: o.to.$refText,
        changes: o.changes.map((ch) => ch.field),
        assignments: assignments(o.changes),
        ...(o.ensures && { ensures: { expr: exprModel(o.ensures), source: sourceText(o.ensures) } }),
        emits: o.emits.map((e) => ({
            event: refName(e.event),
            cardinality: cardinality(e.multiplicity),
            multiplicity: multiplicityText(e.multiplicity),
            ...bounds(e.multiplicity),
            ...(e.when && { when: { from: e.when.from.map((r) => r.$refText), to: e.when.to.map((r) => r.$refText) } }),
        })),
        ...(o.selectExpr
            ? { select: { kind: 'expression' as const, source: sourceText(o.selectExpr), expr: exprModel(o.selectExpr) } }
            : o.selectText !== undefined
              ? {
                    select: o.external
                        ? { kind: 'external' as const, text: o.selectText, reason: o.external.reason }
                        : { kind: 'declared' as const, text: o.selectText },
                }
              : {}),
    };
}

/** The `on` cases of the kinds of a command's aggregate for that command. */
function kindCases(c: Command): import('./generated/ast.js').CommandCase[] {
    const agg = AstUtils.getContainerOfType(c, isAggregate);
    return agg ? kindsOf(agg).flatMap((k) => k.members.filter(isCommandCase).filter((x) => x.command.$refText === c.name)) : [];
}

function kind(aggId: ElementId, k: Kind, loc: (n: AstNode) => Location, field: (f: FieldLike) => FieldModel): import('../../domain/model.js').KindModel {
    return {
        id: kindId(aggId, k.name),
        name: k.name,
        ...described(k),
        fields: k.members.filter((m): m is FieldLike => m.$type === 'Field' || m.$type === 'OwnsField' || m.$type === 'ReferenceField').map(field),
        invariants: invariantsOf(k.members).map(invariant),
        cases: k.members
            .filter(isCommandCase)
            .map((c) => ({ command: c.command.$refText, requires: c.requirements.map(requirement), outcomes: c.outcomes.map(outcome) })),
        location: loc(k),
    };
}

/**
 * The states each kind of an aggregate can be in (ADR 0037): from its initial states — those declared for every kind
 * and for it, and the targets of its create commands — through the outcomes and transitions of the commands it has.
 */
function validStatesOf(agg: import('../../domain/source-model.js').AggregateDecl | undefined): import('../../domain/model.js').ValidKindStatesModel[] {
    if (!agg) return [];
    return lifecyclesOf(agg, true)
        .filter((lifecycle) => lifecycle.kind !== '*')
        .map((lifecycle) => ({ kind: lifecycle.kind, states: lifecycle.validStates ?? [] }));
}
