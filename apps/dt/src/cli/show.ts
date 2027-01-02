import {
    ruleReading,
    type AggregateModel,
    type CommandModel,
    commandsOf,
    commandsWithOutcome,
    contextNames,
    contextOf,
    displayWidth,
    type UndecidedRuleModel,
    type DomainModel,
    type ElementKind,
    type ElementModel,
    elementOf,
    elementsIn,
    emitApplies,
    type EmitModel,
    type EnumModel,
    type EnumValueModel,
    type ExprModel,
    type FieldModel,
    fieldSetsOf,
    fieldsOf,
    fieldSetUsers,
    fieldUses,
    fieldUseText,
    type FunctionModel,
    type FunctionUse,
    identityOf,
    type InvariantModel,
    type OutcomeModel,
    invariantsOf,
    kindCase,
    emittedEventsInAggregate,
    outcomeFields,
    outcomePatternText,
    policiesReactingTo,
    policiesRunning,
    type PolicyElement,
    statesOf,
    type StateModel,
    type TermModel,
    type TypeExpr,
    valuesOf,
    variantsOf,
} from '@domaintrail/modeling';
import { aggregateParamName } from '@domaintrail/generation';
import { type Candidate, closest, didYouMean, type Location } from '@domaintrail/kernel';
import { version } from '../version.js';

/**
 * `dt show`: the resolved model of one element (or a context, a state, a command, a function), from the Typed Model.
 * Names are dotted: `Sales`, `Sales.Order`, `Sales.Order.Confirmed` (a state), `Sales.Order.confirm` (a command); any
 * trailing part of one (`Order`, `Order.confirm`) is accepted when it names one thing only.
 */

export type ShowTarget =
    | { kind: 'context'; name: string }
    | { kind: 'function'; context: string; fn: FunctionModel }
    | { kind: 'element'; el: ElementModel }
    | { kind: 'state'; agg: AggregateModel; state: StateModel }
    | { kind: 'command'; agg: AggregateModel; command: CommandModel };

export type Lookup = { found: ShowTarget } | { ambiguous: string[] } | { unknown: true; suggestions: string[]; hint?: string };

export type OpenRuleQuestion = UndecidedRuleModel & { id: string; label: string };

export function openRuleQuestions(model: DomainModel | undefined): OpenRuleQuestion[] {
    return (
        model?.elements.flatMap((el) => (el.kind === 'undecidedRule' ? [{ id: el.id, label: el.label?.trim() ? el.label : el.name, ...el.undecided }] : [])) ??
        []
    );
}

function ruleQuestionsFor(model: DomainModel, target: string, aggregate = false): OpenRuleQuestion[] {
    return openRuleQuestions(model).filter((question) =>
        aggregate ? question.target.split(/[:#]/, 1)[0] === target && question.targetKind !== 'function' : question.target === target,
    );
}

function withRuleQuestions(undecidedRules: OpenRuleQuestion[]) {
    return undecidedRules.length ? { undecidedRules } : {};
}

function ruleQuestionLines(questions: OpenRuleQuestion[], indent: string): string[] {
    return questions.map(({ id, label, said, on }) => `${indent}undecided ${id} ${JSON.stringify(label)} · ${JSON.stringify(said)} on ${on}`);
}

/** Every showable thing by its dotted name, in declaration order. */
function entries(model: DomainModel): { name: string; target: ShowTarget }[] {
    const out: { name: string; target: ShowTarget }[] = contextNames(model).map((name) => ({ name, target: { kind: 'context', name } }));
    for (const context of model.contexts) {
        for (const fn of context.functions) out.push({ name: `${context.name}.${fn.name}`, target: { kind: 'function', context: context.name, fn } });
    }
    for (const el of model.elements) {
        out.push({ name: el.id, target: { kind: 'element', el } });
        if (el.kind !== 'aggregate') continue;
        for (const state of el.states) out.push({ name: `${el.id}.${state.name}`, target: { kind: 'state', agg: el, state } });
        for (const command of el.commands) out.push({ name: `${el.id}.${command.name}`, target: { kind: 'command', agg: el, command } });
    }
    return out;
}

/** Finds `name`: a full dotted name wins, else every entry whose name ends with it (by whole parts). */
export function lookup(model: DomainModel, name: string): Lookup {
    const all = entries(model);
    const exact = all.filter((e) => e.name === name);
    const matches = exact.length ? exact : all.filter((e) => e.name.endsWith(`.${name}`));
    if (matches.length === 1) return { found: matches[0].target };
    if (matches.length > 1) return { ambiguous: matches.map((e) => e.name) };
    // compared with every trailing part, so that `Ordr` suggests `Sales.Order`
    const candidates: Candidate[] = all.flatMap((e) => {
        const parts = e.name.split('.');
        return parts.map((_, i) => ({ name: e.name, key: parts.slice(i).join('.') }));
    });
    return { unknown: true, suggestions: closest(name, candidates), hint: didYouMean(name, candidates) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Resolved views shared by the text and the JSON output

/** One outcome of a command: from a source state to a target state (none for a factory / an aggregate without states). */
export interface Outcome {
    name?: string;
    /** Kinds admitted by a group; absent for a common outcome. */
    kinds?: readonly string[];
    selection?: 'expression' | 'external' | 'declared' | 'single';
    selectionText?: string;
    from?: string;
    to?: string;
    /** The events emitted for this outcome (`when` resolved), with their multiplicity. */
    emits: { event: string; multiplicity: string; lower: number; upper?: number }[];
    /** Field names the decision gives, takes over unchanged, and drops (see `outcomeFields`). */
    sets: string[];
    carries: string[];
    drops: string[];
}

export function outcomesOf(agg: AggregateModel, c: CommandModel): Outcome[] {
    return resolvedOutcomes(agg, c).map(({ valuesNotStated: _, ...outcome }) => outcome);
}

function resolvedOutcomes(agg: AggregateModel, c: CommandModel): (Outcome & { valuesNotStated: Set<string> })[] {
    const valuesNotStated = ({ changes, assignments }: Pick<CommandModel, 'changes' | 'assignments'>) => {
        const stated = new Set(assignments.map(({ field }) => field));
        return new Set(changes.filter((field) => !stated.has(field)));
    };
    const pairs: [string | undefined, string | undefined][] = [];
    for (const t of c.transitions) {
        for (const from of t.from.length ? t.from : [undefined]) {
            for (const to of t.to) if (!pairs.some(([f, g]) => f === from && g === to)) pairs.push([from, to]);
        }
    }
    if (!pairs.length && !c.outcomes.length && !agg.kinds.some((k) => kindCase(agg, k.name, c.name))) pairs.push([undefined, undefined]);
    const legacy = pairs.map(([from, to]) => {
        const fields = outcomeFields(agg, c, from, to);
        return {
            ...(from !== undefined && { from }),
            ...(to !== undefined && { to }),
            emits: c.emits
                .filter((e) => emitApplies(e, from, to))
                .map(({ event, multiplicity, lower, upper }: EmitModel) => ({ event, multiplicity, lower, ...(upper !== undefined && { upper }) })),
            sets: fields.set.map((f) => f.name),
            valuesNotStated: valuesNotStated(c),
            carries: fields.carried.map((f) => f.name),
            drops: fields.dropped.map((f) => f.name),
        };
    });
    const named = (outcome: OutcomeModel, kinds?: readonly string[]) =>
        (c.factory ? [undefined] : outcome.from).map((from) => {
            const fields = outcomeFields(agg, c, from, outcome.to, outcome, kinds?.length === 1 ? kinds[0] : undefined);
            return {
                name: outcome.name,
                ...(kinds && { kinds }),
                selection: outcome.select?.kind ?? 'single',
                ...(outcome.select && { selectionText: outcome.select.kind === 'expression' ? outcome.select.source : outcome.select.text }),
                ...(from && { from }),
                to: outcome.to,
                emits: outcome.emits.map(({ event, multiplicity, lower, upper }) => ({ event, multiplicity, lower, ...(upper !== undefined && { upper }) })),
                sets: fields.set.map((f) => f.name),
                valuesNotStated: valuesNotStated(outcome),
                carries: fields.carried.map((f) => f.name),
                drops: fields.dropped.map((f) => f.name),
            };
        });
    return [
        ...legacy,
        ...c.outcomes.flatMap((o) => named(o, c.kind ? [c.kind] : undefined)),
        ...agg.kinds.flatMap((k) => (kindCase(agg, k.name, c.name)?.outcomes ?? []).flatMap((o) => named(o, [k.name]))),
    ];
}

/** Who uses an element, as dotted paths: `Sales.Order.items`, `Sales.Order.Cancelled.reason`, `Sales.Order.addItem(item)`. */
export interface UsedBy {
    /** Elements that take on the field set (`with`). */
    takenOnBy: string[];
    /** Fields that own it (`owns`). */
    ownedBy: string[];
    /** Other fields and parameters of its type. */
    typeOf: string[];
    /** `references` fields that point to the aggregate. */
    referencedBy: string[];
    /** Other fields and parameters of the aggregate's or entity's ID type. */
    idUsedBy: string[];
    /** Commands that emit the event / return the error; an error also by the verified types whose factory returns it. */
    emittedBy: string[];
    returnedBy: string[];
    /** Verified types that verify a value of it (`of`). */
    verifiedAs: string[];
    /** Verified types whose check needs it (`for`). */
    contextOf: string[];
    /** Unions whose discriminator is bound to the enum. */
    discriminatorOf: string[];
    /** Policies that react to the event. */
    reactedToBy: string[];
}

export function usedBy(model: DomainModel, el: ElementModel): UsedBy {
    const path = (u: ReturnType<typeof fieldUses>[number]): string => `${u.context}.${fieldUseText(u, (x) => x.name)}`;
    const uses = fieldUses(model, el.id);
    const identity = el.kind === 'aggregate' || el.kind === 'entity' ? identityOf(el) : undefined;
    const idUses = identity ? fieldUses(model, identity).filter((u) => u.target !== el.id) : [];
    // a qualified name names the element whose stable ID is the same text
    const isEl = (qname: string | undefined): boolean => qname === el.id;
    const references = (u: (typeof idUses)[number]): boolean => u.field.kind === 'references' && isEl(u.field.target);
    const commands = commandsWithOutcome(model, el.id);
    const verifiedTypes = model.elements.filter((v) => v.kind === 'verified');
    const isRef = (t: TypeExpr, id: string): boolean => t.kind === 'ref' && t.ref === id;
    return {
        takenOnBy: el.kind === 'fieldSet' ? fieldSetUsers(model, el.id).map((e) => e.id) : [],
        ownedBy: uses.filter((u) => u.field.kind === 'owns').map(path),
        typeOf: uses.filter((u) => u.field.kind !== 'owns').map(path),
        referencedBy: idUses.filter(references).map(path),
        idUsedBy: idUses.filter((u) => !references(u)).map(path),
        emittedBy: commands
            .filter(({ agg, command }) => outcomesOf(agg, command).some((o) => o.emits.some((e) => isEl(e.event))))
            .map(({ command }) => dotted(command.id)),
        returnedBy: [
            ...commands.filter(({ command }) => command.errors.some(isEl)).map(({ command }) => dotted(command.id)),
            ...verifiedTypes.filter((v) => v.verified.errors.some(isEl)).map((v) => v.id),
        ],
        verifiedAs: verifiedTypes.filter((v) => isRef(v.verified.of, el.id)).map((v) => v.id),
        contextOf: verifiedTypes.filter((v) => v.verified.for && isRef(v.verified.for.type, el.id)).map((v) => v.id),
        discriminatorOf: model.elements.filter((u) => u.kind === 'union' && isEl(u.tagType)).map((u) => u.id),
        reactedToBy: el.kind === 'event' ? policiesReactingTo(model, el.id).map((p) => p.id) : [],
    };
}

/** `Sales.Order:confirm` / `Sales.Order#Draft` → `Sales.Order.confirm` / `Sales.Order.Draft`. */
const dotted = (id: string): string => id.replace(/[#:]/g, '.');

// ---------------------------------------------------------------------------------------------------------------------
// JSON

type FunctionSummary = Omit<FunctionModel, 'expr'> & { value?: FunctionValue };
type NamedResult = { name: string; label?: string };
type FunctionValue = { source: string; label?: string };
type LabeledFunctionUse = FunctionUse & { ownerLabel?: string };

export interface ContextSummary {
    name: string;
    label?: string;
    doc?: string;
    shared: boolean;
    terms: readonly TermModel[];
    functions: readonly FunctionSummary[];
    elements: { id: string; kind: ElementKind; name: string; label?: string; location: Location }[];
}

/** What `dt show --format json` prints (besides `{"error": …}`), keyed by `show`. */
export type ShowJson =
    | { show: 'overview'; contexts: ContextSummary[] }
    | { show: 'context'; context: ContextSummary }
    | {
          show: 'function';
          context: string;
          function: FunctionSummary;
          resultChoices?: NamedResult[];
          usedBy: readonly LabeledFunctionUse[];
          undecidedRules?: OpenRuleQuestion[];
      }
    | { show: 'element'; element: ElementJson; usedBy: UsedBy; undecidedRules?: OpenRuleQuestion[] }
    | { show: 'state'; aggregate: string; state: StateModel; enteredBy: Move[]; leftBy: Move[]; undecidedRules?: OpenRuleQuestion[] }
    | { show: 'command'; aggregate: string; command: CommandJson; undecidedRules?: OpenRuleQuestion[] };

/** A command with its outcomes, and the policies that run it (`triggeredBy`, their IDs). */
export type CommandJson = Omit<CommandModel, 'outcomes'> & { outcomes: Outcome[]; namedOutcomes: CommandModel['outcomes']; triggeredBy: string[] };
/** An element; an aggregate with its commands as `CommandJson`. */
export type ElementJson = Exclude<ElementModel, AggregateModel> | (Omit<AggregateModel, 'commands'> & { commands: CommandJson[] });

type ElementDetail = Extract<ShowJson, { show: 'element' }>;
type StateDetail = Extract<ShowJson, { show: 'state' }>;
type ContextDetails = Omit<ContextSummary, 'elements' | 'functions'> & { functions: readonly FunctionModel[] };

export const WHOLE_MODEL_SCHEMA_VERSION = 2;

interface WholeModelDocument {
    show: 'all';
    schemaVersion: typeof WHOLE_MODEL_SCHEMA_VERSION;
    domaintrailVersion: string;
    contexts: (ContextDetails & { elements: (ElementDetail & { states?: StateDetail[] })[] })[];
    modelErrors?: number;
}

type OmitExpressions<T> = T extends readonly unknown[]
    ? { [K in keyof T]: OmitExpressions<T[K]> }
    : T extends object
      ? { [K in keyof T as Exclude<K, 'expr'>]: OmitExpressions<T[K]> }
      : T;

/** The serialized whole-model view. Fields named `expr` are omitted at every depth. Rule clauses keep their `body`. */
export type WholeModelJson = OmitExpressions<WholeModelDocument>;

/** A command's outcome that enters or leaves a state. */
export interface Move {
    command: string;
    outcome?: string;
    kinds?: readonly string[];
    from?: string;
    to?: string;
}

function contextDetails(model: DomainModel, name: string): ContextDetails {
    const context = contextOf(model, name);
    return {
        name,
        ...(context?.label && { label: context.label }),
        ...(context?.doc && { doc: context.doc }),
        shared: context?.shared ?? false,
        terms: context?.terms ?? [],
        functions: context?.functions ?? [],
    };
}

function contextSummary(model: DomainModel, name: string): ContextSummary {
    const details = contextDetails(model, name);
    return {
        ...details,
        functions: details.functions.map((fn) => functionSummary(model, fn)),
        elements: elementsIn(model, name).map((e) => ({ id: e.id, kind: e.kind, name: e.name, ...(e.label && { label: e.label }), location: e.location })),
    };
}

const commandJson = (model: DomainModel, agg: AggregateModel, c: CommandModel): CommandJson => ({
    ...c,
    outcomes: outcomesOf(agg, c),
    namedOutcomes: c.outcomes,
    triggeredBy: policiesRunning(model, agg.id, c.name).map((p) => p.id),
});

function moves(agg: AggregateModel, state: string): { enteredBy: Move[]; leftBy: Move[] } {
    const all = agg.commands.flatMap((c) =>
        outcomesOf(agg, c).map((o) => ({
            command: c.name,
            ...(o.name && { outcome: o.name }),
            ...(o.kinds && { kinds: o.kinds }),
            ...(o.from && { from: o.from }),
            ...(o.to && { to: o.to }),
        })),
    );
    return { enteredBy: all.filter((m) => m.to === state), leftBy: all.filter((m) => m.from === state) };
}

function elementDetail(model: DomainModel, el: ElementModel): ElementDetail {
    let element: ElementJson;
    if (el.kind === 'aggregate') {
        const { commands, ...rest } = el;
        element = { ...rest, commands: commands.map((c) => commandJson(model, el, c)) };
    } else element = el;
    return { show: 'element', element, usedBy: usedBy(model, el), ...(el.kind === 'aggregate' && withRuleQuestions(ruleQuestionsFor(model, el.id, true))) };
}

function stateDetail(model: DomainModel, agg: AggregateModel, state: StateModel): StateDetail {
    return { show: 'state', aggregate: agg.id, state, ...moves(agg, state.name), ...withRuleQuestions(ruleQuestionsFor(model, state.id)) };
}

const omitExpressions = (key: string, value: unknown): unknown => (key === 'expr' ? undefined : value);

/** The beta whole-model format. Increment schemaVersion for incompatible changes. */
export function showAllJson(model: DomainModel, errors: number): string {
    const document: WholeModelDocument = {
        show: 'all',
        schemaVersion: WHOLE_MODEL_SCHEMA_VERSION,
        domaintrailVersion: version,
        contexts: contextNames(model).map((name) => ({
            ...contextDetails(model, name),
            elements: elementsIn(model, name).map((el) => ({
                ...elementDetail(model, el),
                ...(el.kind === 'aggregate' && { states: el.states.map((state) => stateDetail(model, el, state)) }),
            })),
        })),
        ...(errors && { modelErrors: errors }),
    };
    return JSON.stringify(document, omitExpressions, 2);
}

/**
 * The JSON of `dt show`. Fields named `expr` are omitted. Invariants and requirements keep their `source`,
 * and rule clauses keep their expression tree in `body`.
 */
export function showJson(model: DomainModel, target: ShowTarget | undefined, uses: readonly FunctionUse[] = []): ShowJson {
    return JSON.parse(JSON.stringify(showJsonOf(model, target, uses), omitExpressions));
}

function showJsonOf(model: DomainModel, target: ShowTarget | undefined, uses: readonly FunctionUse[]): ShowJson {
    if (!target) return { show: 'overview', contexts: contextNames(model).map((c) => contextSummary(model, c)) };
    switch (target.kind) {
        case 'context':
            return { show: 'context', context: contextSummary(model, target.name) };
        case 'function': {
            const resultChoices = functionResultChoices(model, target.fn);
            return {
                show: 'function',
                context: target.context,
                function: functionSummary(model, target.fn),
                ...(resultChoices && { resultChoices }),
                usedBy: labelFunctionUses(model, uses),
                ...withRuleQuestions(ruleQuestionsFor(model, `${target.context}.${target.fn.name}`)),
            };
        }
        case 'element':
            return elementDetail(model, target.el);
        case 'state':
            return stateDetail(model, target.agg, target.state);
        case 'command':
            return {
                show: 'command',
                aggregate: target.agg.id,
                command: commandJson(model, target.agg, target.command),
                ...withRuleQuestions(ruleQuestionsFor(model, target.command.id)),
            };
    }
}

function functionResultChoices(model: DomainModel, fn: FunctionModel): NamedResult[] | undefined {
    const el = fn.returns.kind === 'ref' && fn.returns.target ? elementOf(model, fn.returns.ref) : undefined;
    const choices = el?.kind === 'enum' ? valuesOf(el) : el?.kind === 'union' ? variantsOf(el) : undefined;
    return choices?.map(({ name, label }) => ({ name, ...(label && { label }) }));
}

function enumValueOf(expr: Extract<ExprModel, { k: 'member' }>, resultEnum: EnumModel | undefined): EnumValueModel | undefined {
    if (!resultEnum || expr.optional) return undefined;
    const { receiver } = expr;
    const enumName =
        receiver.k === 'name'
            ? receiver.name
            : receiver.k === 'member' && !receiver.optional && receiver.receiver.k === 'name'
              ? `${receiver.receiver.name}.${receiver.member}`
              : undefined;
    if (enumName !== resultEnum.name && enumName !== resultEnum.id) return undefined;
    return resultEnum.values.find((v) => v.name === expr.member);
}

function isFixedExpression(expr: ExprModel, resultEnum: EnumModel | undefined): boolean {
    switch (expr.k) {
        case 'bool':
        case 'int':
        case 'decimal':
        case 'string':
        case 'null':
            return true;
        case 'list':
            return expr.items.every((item) => !item.spread && isFixedExpression(item.value, resultEnum));
        case 'member':
            return enumValueOf(expr, resultEnum) !== undefined;
        default:
            return false;
    }
}

function functionValue(model: DomainModel, fn: FunctionModel): FunctionValue | undefined {
    if (fn.params.length || !fn.source) return undefined;
    const { expr, source, returns } = fn;
    const el = returns.kind === 'ref' && returns.target === 'enum' ? elementOf(model, returns.ref) : undefined;
    const resultEnum = el?.kind === 'enum' ? el : undefined;
    if (expr.k === 'member') {
        const value = enumValueOf(expr, resultEnum);
        return value && { source, ...(value.label && { label: value.label }) };
    }
    return isFixedExpression(expr, resultEnum) ? { source } : undefined;
}

function functionSummary(model: DomainModel, fn: FunctionModel): FunctionSummary {
    const value = functionValue(model, fn);
    return value ? { ...fn, value } : fn;
}

function labelFunctionUses(model: DomainModel, uses: readonly FunctionUse[]): LabeledFunctionUse[] {
    return uses.map((use) => {
        if (use.kind === 'invariant' || use.kind === 'rule') return use;
        const split = use.owner.lastIndexOf('.');
        const parent = use.owner.slice(0, split);
        const name = use.owner.slice(split + 1);
        if (use.kind === 'function') {
            const ownerLabel = contextOf(model, parent)?.functions.find((fn) => fn.name === name)?.label;
            return ownerLabel ? { ...use, ownerLabel } : use;
        }
        const aggregate = elementOf(model, parent);
        if (aggregate?.kind !== 'aggregate') return use;
        const commands = commandsOf(aggregate);
        const command =
            commands.find((c) => c.name === name && c.kind && use.name.startsWith(`${c.kind}.`)) ?? commands.find((c) => c.name === name && !c.kind);
        return command?.label ? { ...use, ownerLabel: command.label } : use;
    });
}

// ---------------------------------------------------------------------------------------------------------------------
// Text

const KEYWORDS: Record<ElementKind, string> = {
    id: 'id',
    primitive: 'primitive',
    verified: 'verified',
    enum: 'enum',
    valueObject: 'value',
    union: 'union',
    entity: 'entity',
    aggregate: 'aggregate',
    event: 'event',
    error: 'error',
    fieldSet: 'fields',
    policy: 'policy',
    rule: 'rule',
    undecided: 'undecided',
    undecidedRule: 'undecided',
};

const KIND_ORDER: ElementKind[] = [
    'aggregate',
    'entity',
    'valueObject',
    'union',
    'primitive',
    'verified',
    'id',
    'enum',
    'fieldSet',
    'event',
    'error',
    'policy',
    'rule',
    'undecided',
    'undecidedRule',
];

/** A qualified name as written from `ctx`: without the context when it is `ctx`. */
const nameFrom = (ctx: string, qname: string): string => (qname.startsWith(`${ctx}.`) ? qname.slice(ctx.length + 1) : qname);

const quoted = (label: string | undefined): string => (label ? ` "${label}"` : '');
const at = (loc: Location): string => `  // ${loc.file}:${loc.line}`;
const docLines = (doc: string | undefined, indent: string): string[] => (doc ? doc.split('\n').map((l) => `${indent}/// ${l}`) : []);

function typeText(f: FieldModel, ctx: string): string {
    return typeExprText(f.type, ctx);
}

function typeExprText(t: TypeExpr, ctx: string): string {
    if (t.kind === 'primitive') return t.scale === undefined ? t.name : `${t.name}(${t.scale})`;
    return t.target ? nameFrom(ctx, t.ref) : `${t.text} (unresolved)`;
}

/** ` of EmailAddress for CustomerId? errors EmailTaken` of a verified type. */
function verifiedText(el: ElementModel): string {
    if (el.kind !== 'verified') return '';
    const v = el.verified;
    const ctx = el.context;
    return [
        ` of ${typeExprText(v.of, ctx)}`,
        v.for ? ` for ${typeExprText(v.for.type, ctx)}${v.for.optional ? '?' : ''}` : '',
        v.errors.length ? ` errors ${v.errors.map((e) => nameFrom(ctx, e)).join(', ')}` : '',
    ].join('');
}

/** `owns items: OrderItem[0..*] "明細"`, with where an inherited label comes from. */
function fieldText(f: FieldModel, ctx: string): string {
    const prefix = f.kind === 'owns' || f.kind === 'references' ? `${f.kind} ` : '';
    const target = f.kind === 'references' && f.target ? ` -> ${nameFrom(ctx, f.target)}` : '';
    const role = f.eventRole?.fromEmitter ? ` from emitter${f.eventRole.emitterReference ? `.${f.eventRole.emitterReference}` : ''}` : '';
    const unique = f.unique ? ' unique' : '';
    const source = f.label && f.labelSource && f.labelSource !== 'inline' ? ` (from ${f.labelSource})` : '';
    return `${prefix}${f.name}: ${typeText(f, ctx)}${f.multiplicity}${target}${unique}${role}${quoted(f.label)}${source}`;
}

function fieldLines(fields: readonly FieldModel[], ctx: string, indent: string): string[] {
    return fields.flatMap((f) => [...docLines(f.doc, indent), `${indent}${fieldText(f, ctx)}${f.fieldSet ? `  // with ${nameFrom(ctx, f.fieldSet)}` : ''}`]);
}

function invariantLines(invs: readonly InvariantModel[], indent: string): string[] {
    return invs.flatMap((i) => [
        ...docLines(i.doc, indent),
        `${indent}invariant ${i.name}${quoted(i.label)} ${i.source ? `{ ${i.source} }` : '(not expressed in the DSL)'}`,
    ]);
}

/** One line per element: `aggregate Order "注文"  // sales/order.dt:12`, with its base, values or states. */
function elementLine(el: ElementModel, indent: string): string {
    const detail =
        el.kind === 'id' || el.kind === 'primitive'
            ? `: ${el.base}`
            : el.kind === 'enum'
              ? ` { ${el.values.map((v) => v.name).join(' ')} }`
              : statesOf(el).length
                ? ` (states ${statesOf(el)
                      .map((s) => s.name)
                      .join(', ')})`
                : el.kind === 'policy'
                  ? ` ${reactionText(el)}`
                  : verifiedText(el);
    return `${indent}${el.kind === 'event' && el.persistent ? 'persistent ' : ''}${KEYWORDS[el.kind]} ${el.name}${quoted(el.label)}${detail}${at(el.location)}`;
}

function contextHeader(model: DomainModel, name: string): string {
    const context = contextOf(model, name);
    return `${context?.shared ? 'shared ' : ''}context ${name}${quoted(context?.label)}`;
}

function overviewText(model: DomainModel): string[] {
    return contextNames(model).flatMap((ctx) => {
        const els = elementsIn(model, ctx);
        const groups = KIND_ORDER.map((k) => [k, els.filter((e) => e.kind === k)] as const).filter(([, es]) => es.length);
        const fixedValues = (contextOf(model, ctx)?.functions ?? []).flatMap((fn) => {
            const value = functionValue(model, fn);
            return value ? [`  function ${functionName(fn)} = ${valueText(value)}`] : [];
        });
        return [contextHeader(model, ctx), ...fixedValues, ...groups.map(([k, es]) => `  ${KEYWORDS[k]} ${es.map((e) => e.name).join(', ')}`)];
    });
}

function contextText(model: DomainModel, ctx: string): string[] {
    const context = contextOf(model, ctx);
    const terms = context?.terms ?? [];
    return [
        contextHeader(model, ctx),
        ...docLines(context?.doc, '  '),
        ...(terms.length ? [`  terms ${terms.map((t) => `${t.name}${quoted(t.label)}`).join(', ')}`] : []),
        ...(context?.functions ?? []).map((fn) => `  ${functionLine(model, fn, ctx)}`),
        ...elementsIn(model, ctx).map((e) => elementLine(e, '  ')),
    ];
}

/** `when Sales.OrderConfirmed -> Invoice.issue`, the event as written from the policy's context. */
function reactionText(p: PolicyElement): string {
    const { event, aggregate, command, selection } = p.policy;
    const clause = selection ? ` by ${selection.targetField}${selection.eventField ? ` = ${selection.eventField}` : ''}${selection.all ? ' all' : ''}` : '';
    return `when ${nameFrom(p.context, event)} -> ${nameFrom(p.context, aggregate)}.${command}${clause}`;
}

/** `place(id: OrderId, customer: CustomerId)` with the parameters' labels. */
const signature = (c: CommandModel, ctx: string): string => `${c.name}${parameters(c.params, ctx)}`;

const parameters = (params: readonly FieldModel[], ctx: string): string => `(${params.map((p) => fieldText(p, ctx)).join(', ')})`;

const RETURN_SUFFIX = { one: '', optional: '?', many: '[0..*]', nonEmpty: '[1..*]' };

const returnText = (fn: FunctionModel, ctx: string): string => `${typeExprText(fn.returns, ctx)}${RETURN_SUFFIX[fn.cardinality]}`;
const valueText = (value: FunctionValue): string => `${value.source}${quoted(value.label)}`;
const functionName = (fn: FunctionModel): string => `${fn.name}${quoted(fn.label)}`;
function functionLine(model: DomainModel, fn: FunctionModel, ctx: string): string {
    const value = functionValue(model, fn);
    const detail = value ? ` = ${valueText(value)}` : `${parameters(fn.params, ctx)}: ${returnText(fn, ctx)}`;
    return `function ${functionName(fn)}${detail}${at(fn.location)}`;
}

const compactListLimit = 5;
const compactUseWidth = 100;
const moreLine = (indent: string, remaining: number): string => `${indent}+${remaining} more (use --full)`;

function functionText(model: DomainModel, fn: FunctionModel, ctx: string, full: boolean): string[] {
    const id = `${ctx}.${fn.name}`;
    const head = fn.label ? `"${fn.label}" · ${id}` : `function ${id}`;
    const lines = [`${head}${at(fn.location)}`, ...docLines(fn.doc, '  ')];
    if (fn.params.length) lines.push('  inputs', ...fieldLines(fn.params, ctx, '    '));
    else lines.push('  inputs: none');

    const value = functionValue(model, fn);
    if (value) lines.push(`  value: ${valueText(value)}`);
    else {
        lines.push(`  results: ${returnText(fn, ctx)}`);
        const choices = functionResultChoices(model, fn) ?? [];
        const shown = full ? choices : choices.slice(0, compactListLimit);
        for (const { name, label } of shown) lines.push(`    ${name}${quoted(label)}`);
        if (shown.length < choices.length) lines.push(moreLine('    ', choices.length - shown.length));
        if (full) lines.push(`  body: ${fn.source}`);
    }
    return lines;
}

const outcomeName = (o: { name?: string; outcome?: string; from?: string; to?: string }): string =>
    `${(o.name ?? o.outcome) ? `${o.name ?? o.outcome}: ` : ''}${o.to === undefined ? 'always' : `${o.from ?? ''} -> ${o.to}`.trim()}`;

const emitsText = (o: Outcome, ctx: string): string =>
    o.emits.length ? `emits ${o.emits.map((e) => `${nameFrom(ctx, e.event)}${e.multiplicity}`).join(', ')}` : 'emits nothing';

/**
 * The compact command contract focuses on requirements, writes, outcomes and error names.
 * Full detail adds the DSL clauses, carried and dropped fields, and event and error payloads.
 */
function commandLines(model: DomainModel, agg: AggregateModel, c: CommandModel, indent: string, detail: 'aggregate' | 'compact' | 'full'): string[] {
    const ctx = agg.context;
    const i2 = `${indent}  `;
    const lines = [
        ...(detail === 'compact' ? [] : docLines(c.doc, indent)),
        `${indent}${c.reaction ? 'reaction ' : ''}${c.factory ? 'create ' : ''}command ${signature(c, ctx)}${quoted(c.label)}${c.kind ? ` (kind ${c.kind})` : ''}${at(c.location)}`,
    ];
    const policies = policiesRunning(model, agg.id, c.name);
    if (detail !== 'compact' && c.reaction && policies.length)
        lines.push(
            `${i2}// ${c.label || c.name} runs only as the reaction of ${policies.map((p) => nameFrom(ctx, p.id)).join(', ')}; nobody starts it directly.`,
        );
    for (const p of policies)
        lines.push(`${i2}// triggered by policy ${nameFrom(ctx, p.id)}${quoted(p.label)} when ${nameFrom(ctx, p.policy.event)}`.trimEnd());
    if (detail !== 'compact') for (const t of c.transitions) lines.push(`${i2}${[t.from.join(' | '), '->', t.to.join(' | ')].filter(Boolean).join(' ')}`);
    for (const r of c.requires) {
        lines.push(
            ...(detail === 'compact' ? [] : docLines(r.doc, i2)),
            `${i2}requires ${r.name}${quoted(r.label)} ${r.source ? `{ ${r.source} }` : '(not expressed in the DSL)'} else ${nameFrom(ctx, r.error)}`,
        );
    }
    if (c.changes.length) lines.push(`${i2}changes ${c.changes.join(', ')}`);
    if (detail !== 'compact' && c.emits.length)
        lines.push(
            `${i2}emits ${c.emits.map((e) => `${nameFrom(ctx, e.event)}${e.multiplicity}${e.when ? ` when ${outcomePatternText(e.when)}` : ''}`).join(', ')}`,
        );
    const outcomes = resolvedOutcomes(agg, c);
    if (detail !== 'aggregate' || c.emits.some((e) => e.when) || outcomes.some((o) => o.name)) {
        lines.push(`${i2}outcomes`);
        for (const o of outcomes) {
            lines.push(
                `${i2}  ${outcomeName(o)}${o.kinds ? ` for ${o.kinds.join(' | ')}` : ''}: ${emitsText(o, ctx)}${o.selection && o.selection !== 'single' ? `; select ${o.selection}${o.selectionText ? ` (${o.selectionText})` : ''}` : ''}`,
            );
            if (detail === 'full') {
                const parts = [
                    `sets ${o.sets.map((field) => (o.valuesNotStated.has(field) ? `${field} (value not stated)` : field)).join(', ') || '-'}`,
                    `carries ${o.carries.join(', ') || '-'}`,
                    ...(o.drops.length ? [`drops ${o.drops.join(', ')}`] : []),
                ];
                lines.push(`${i2}    ${parts.join('; ')}`);
            } else if (detail === 'compact' && o.sets.length) lines.push(`${i2}    sets ${o.sets.join(', ')}`);
        }
    }
    if (detail !== 'full') {
        if (c.errors.length) lines.push(`${i2}errors ${c.errors.map((e) => nameFrom(ctx, e)).join(', ')}`);
        return lines;
    }
    const payload = (id: string): string => {
        const el = elementOf(model, id);
        if (!el) return `${nameFrom(ctx, id)} (unresolved)`;
        const fields = fieldsOf(el)
            .map((f) => fieldText(f, el.context))
            .join(', ');
        return `${nameFrom(ctx, id)}${quoted(el.label)}${fields ? ` { ${fields} }` : ''}${at(el.location)}`;
    };
    const events = emittedEventsInAggregate(agg, c);
    if (events.length) lines.push(`${i2}events`, ...events.map((e) => `${i2}  ${payload(e)}`));
    lines.push(c.errors.length ? `${i2}errors` : `${i2}errors none`, ...c.errors.map((e) => `${i2}  ${payload(e)}`));
    return lines;
}

function stateLines(s: StateModel, ctx: string, indent: string): string[] {
    return [
        ...docLines(s.doc, indent),
        `${indent}state ${s.name}${quoted(s.label)}${at(s.location)}`,
        ...fieldLines(s.fields, ctx, `${indent}  `),
        ...invariantLines(s.invariants, `${indent}  `),
    ];
}

const USED_BY: [keyof UsedBy, string][] = [
    ['takenOnBy', 'taken on by (with)'],
    ['ownedBy', 'owned by'],
    ['typeOf', 'type of'],
    ['referencedBy', 'referenced by'],
    ['idUsedBy', 'ID used by'],
    ['emittedBy', 'emitted by'],
    ['returnedBy', 'returned by'],
    ['verifiedAs', 'verified as'],
    ['contextOf', 'context of'],
    ['discriminatorOf', 'discriminator of'],
    ['reactedToBy', 'reacted to by (policy)'],
];

function usedByLines(model: DomainModel, el: ElementModel): string[] {
    const u = usedBy(model, el);
    const lines = USED_BY.filter(([k]) => u[k].length).map(([k, title]) => `  ${title}: ${u[k].join(', ')}`);
    return lines.length ? ['used by', ...lines] : ['used by: nothing'];
}

/**
 * A policy: its reaction, the event with its payload, and the command it runs, with what the application gives it (the
 * generated `…Input`: the parameters, and for a command that is not a factory the aggregate's ID).
 */
function policyText(model: DomainModel, el: PolicyElement, bindingHint?: string): string[] {
    const p = el.policy;
    const ctx = el.context;
    const lines = [...docLines(el.doc, ''), `policy ${el.id}${quoted(el.label)} ${reactionText(el)}${at(el.location)}`];
    const { status, route } = p.binding;
    lines.push(
        route
            ? `  binding ${status === 'fanOut' ? 'fan-out' : status}: target.${route.targetField} = event.${route.eventField}${route.fromEmitter ? ' (from emitter)' : ''}`
            : `  binding ${status === 'application' ? 'application-selected' : status}`,
    );
    if (bindingHint) lines.push(`  ${bindingHint}`);
    const event = elementOf(model, p.event);
    const fields =
        event &&
        fieldsOf(event)
            .map((f) => fieldText(f, event.context))
            .join(', ');
    lines.push(
        event
            ? `  event ${nameFrom(ctx, event.id)}${quoted(event.label)}${fields ? ` { ${fields} }` : ''}${at(event.location)}`
            : `  event ${p.event} (unresolved)`,
    );
    const agg = elementOf(model, p.aggregate);
    const c = agg && commandsOf(agg).find((x) => x.name === p.command);
    if (!agg || !c) return [...lines, `  command ${nameFrom(ctx, p.aggregate)}.${p.command} (unresolved)`];
    const id = fieldsOf(agg).find((f) => f.name === 'id');
    const input = [
        ...(c.factory || !id ? [] : [`${aggregateParamName(agg)}: ${typeText(id, ctx)}`]),
        ...c.params.map((f) => `${f.name}: ${typeText(f, ctx)}${f.multiplicity}`),
    ];
    lines.push(
        `  ${c.reaction ? 'reaction ' : ''}${c.factory ? 'create ' : ''}command ${nameFrom(ctx, agg.id)}.${signature(c, ctx)}${quoted(c.label)}${at(c.location)}`,
    );
    lines.push(`  input { ${input.join(', ')} }  // what the application needs to run it, eventually (any mechanism)`);
    return lines;
}

function elementText(model: DomainModel, el: ElementModel, bindingHint?: string): string[] {
    if (el.kind === 'policy') return policyText(model, el, bindingHint);
    if (el.kind === 'undecidedRule') {
        const { targetKind, target, said, on } = el.undecided;
        return [
            ...docLines(el.doc, ''),
            `undecided ${el.id}${quoted(el.label)}${at(el.location)}`,
            `  about ${targetKind} ${dotted(target)}`,
            `  said ${JSON.stringify(said)} on ${on}`,
        ];
    }
    if (el.kind === 'undecided') {
        const { first, second, about, said, on } = el.undecided;
        return [
            ...docLines(el.doc, ''),
            `undecided ${el.id}${quoted(el.label)}${at(el.location)}`,
            `  between ${first.replace(':', '.')} -> ${second.replace(':', '.')}`,
            `  about ${about.map(({ aspect, step, target }) => [aspect, step && `step ${step}`, target && `target ${target}`].filter(Boolean).join(' ')).join(', ')}`,
            `  said ${JSON.stringify(said)} on ${on}`,
        ];
    }
    if (el.kind === 'rule') {
        const { participants, clauses } = el.rule;
        const reading = ruleReading(el.rule).replaceAll('\n', '\n           ');
        const bindings = participants.map(
            (p) => `${p.name}: ${nameFrom(el.context, p.aggregate)}${p.optional ? '?' : ''}${p.reference ? ` by ${p.reference}` : ''}`,
        );
        return [
            ...docLines(el.doc, ''),
            `rule ${el.id}${quoted(el.label)}${at(el.location)}`,
            `  Reading: ${reading}`,
            `  for ${bindings.join(', ')}`,
            ...clauses.map(({ form, source }) => `  ${form} ${source}`),
        ];
    }
    const ctx = el.context;
    const head = [
        el.kind === 'event' && el.persistent ? 'persistent ' : '',
        `${KEYWORDS[el.kind]} ${el.id}${quoted(el.label)}`,
        el.kind === 'id' || el.kind === 'primitive' ? `: ${el.base}` : '',
        verifiedText(el),
        el.kind === 'union' ? ` by ${el.discriminator}${el.tagType ? `: ${nameFrom(ctx, el.tagType)}` : ''}` : '',
        fieldSetsOf(el).length
            ? ` with ${fieldSetsOf(el)
                  .map((f) => nameFrom(ctx, f))
                  .join(', ')}`
            : '',
    ].join('');
    const lines = [...docLines(el.doc, ''), `${head}${at(el.location)}`];
    for (const v of valuesOf(el)) lines.push(`  ${v.name}${quoted(v.label)}`);
    lines.push(...fieldLines(fieldsOf(el), ctx, '  '), ...invariantLines(invariantsOf(el), '  '));
    for (const v of variantsOf(el)) {
        lines.push(...docLines(v.doc, '  '), `  ${v.name}${quoted(v.label)}`, ...fieldLines(v.fields, ctx, '    '), ...invariantLines(v.invariants, '    '));
    }
    if (el.kind === 'aggregate' && el.kinds.length)
        lines.push(
            '',
            ...el.kinds.flatMap((k) => [
                ...docLines(k.doc, '  '),
                `  kind ${k.name}${quoted(k.label)}${at(k.location)}`,
                ...fieldLines(k.fields, ctx, '    '),
                ...invariantLines(k.invariants, '    '),
                ...k.cases.map((x) => `    on ${x.command}: ${x.outcomes.map((o) => `${o.name} (${o.from.join(' | ')} -> ${o.to})`).join(', ')}`),
            ]),
        );
    if (el.kind === 'aggregate' && el.states.length)
        lines.push('', ...el.states.flatMap((s) => [...stateLines(s, ctx, '  '), ...ruleQuestionLines(ruleQuestionsFor(model, s.id), '    ')]));
    if (el.kind === 'aggregate' && el.validStates.length)
        lines.push('', ...el.validStates.map((v) => `  kind ${v.kind}: valid states ${v.states.join(', ') || 'none'}`));
    if (el.kind === 'aggregate' && el.commands.length)
        lines.push(
            '',
            ...el.commands.flatMap((c) => [...commandLines(model, el, c, '  ', 'aggregate'), ...ruleQuestionLines(ruleQuestionsFor(model, c.id), '    ')]),
        );
    lines.push('', ...usedByLines(model, el));
    return lines;
}

function stateText(agg: AggregateModel, s: StateModel): string[] {
    const { enteredBy, leftBy } = moves(agg, s.name);
    const list = (ms: Move[]): string => ms.map((m) => `${m.command} (${outcomeName(m)})`).join(', ') || 'none';
    return [
        ...docLines(s.doc, ''),
        `state ${agg.id}.${s.name}${quoted(s.label)}${at(s.location)}`,
        ...fieldLines(s.fields, agg.context, '  '),
        ...invariantLines(s.invariants, '  '),
        `  common fields of ${agg.name}: ${agg.fields.map((f) => f.name).join(', ') || 'none'}`,
        `  entered by: ${list(enteredBy)}`,
        `  left by: ${list(leftBy)}`,
    ];
}

function functionUseLines(uses: readonly LabeledFunctionUse[], full: boolean): string[] {
    if (!uses.length) return ['used by: nothing in the model'];
    const kinds: FunctionUse['kind'][] = ['requires', 'select', 'changes', 'ensures', 'invariant', 'function', 'rule'];
    const lines = ['used by'];
    const direct = uses.filter((use) => !use.path.length);
    const indirect = uses.filter((use) => use.path.length);
    for (const group of [direct, indirect]) {
        if (group === indirect && group.length) lines.push('  indirectly');
        const indent = group === direct ? '  ' : '    ';
        for (const kind of kinds) {
            const entries = group.filter((use) => use.kind === kind);
            if (!entries.length) continue;
            lines.push(`${indent}${kind}`);
            const shown = full ? entries : entries.slice(0, compactListLimit);
            for (const { owner, ownerLabel, name, location, path } of shown) {
                const detail = kind === 'function' || (kind === 'ensures' && name === 'ensures') ? '' : ` (${name})`;
                const via = path.length ? ` via ${path.join(' -> ')}` : '';
                const prefix = `${indent}  ${owner}`;
                const suffix = `${detail}${via}${at(location)}`;
                const labeled = `${prefix}${quoted(ownerLabel)}${suffix}`;
                lines.push(full || displayWidth(labeled) <= compactUseWidth ? labeled : prefix + suffix);
            }
            if (shown.length < entries.length) lines.push(moreLine(`${indent}  `, entries.length - shown.length));
        }
    }
    return lines;
}

/** The text of `dt show`: compact, close to the DSL, with names, labels, field sets and outcomes resolved. */
export function showText(model: DomainModel, target: ShowTarget | undefined, bindingHint?: string, full = false, uses: readonly FunctionUse[] = []): string[] {
    const lines = currentModelText(model, target, bindingHint, full);
    if (target?.kind === 'command' || target?.kind === 'state' || target?.kind === 'function') {
        const id = target.kind === 'command' ? target.command.id : target.kind === 'state' ? target.state.id : `${target.context}.${target.fn.name}`;
        lines.push(...ruleQuestionLines(ruleQuestionsFor(model, id), '  '));
    }
    if (target?.kind === 'function') lines.push('', ...functionUseLines(labelFunctionUses(model, uses), full));
    return lines;
}

export function currentRuleText(model: DomainModel, question: OpenRuleQuestion): string[] {
    const { target, targetKind } = question;
    const name = dotted(target);
    const match = entries(model).find((entry) => entry.name === name && entry.target.kind === targetKind);
    return match ? currentModelText(model, match.target) : [];
}

function currentModelText(model: DomainModel, target: ShowTarget | undefined, bindingHint?: string, full = false): string[] {
    if (!target) return overviewText(model);
    switch (target.kind) {
        case 'context':
            return contextText(model, target.name);
        case 'function':
            return functionText(model, target.fn, target.context, full);
        case 'element':
            return elementText(model, target.el, bindingHint);
        case 'state':
            return stateText(target.agg, target.state);
        case 'command': {
            const docs = full ? docLines(target.command.doc, '') : [];
            const [first, ...rest] = commandLines(model, target.agg, target.command, '', full ? 'full' : 'compact').slice(docs.length);
            const qualified = first.replace(full ? /^(create )?command / : /^((?:reaction )?(?:create )?)command /, `$1command ${target.agg.id}.`);
            return [...docs, qualified, ...rest];
        }
    }
}
