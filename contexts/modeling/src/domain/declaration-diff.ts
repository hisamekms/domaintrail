import type { Expr, Site } from './source-model.js';
import type { RuleComparison } from './rules/rule-comparison.js';

/** ADR 0053. Only the CLI serializes this beta report. */
export type Target =
    | 'context'
    | 'aggregate'
    | 'entity'
    | 'valueObject'
    | 'idType'
    | 'field'
    | 'state'
    | 'transition'
    | 'command'
    | 'event'
    | 'function'
    | 'invariant'
    | 'requires'
    | 'ensures'
    | 'undecided';

type Item =
    | 'label'
    | 'description'
    | 'shared'
    | 'terms'
    | 'fieldSets'
    | 'initialStates'
    | 'lifecycleRules'
    | 'type'
    | 'multiplicity'
    | 'role'
    | 'target'
    | 'unique'
    | 'readonly'
    | 'fromEmitter'
    | 'emitterReference'
    | 'factory'
    | 'reaction'
    | 'scope'
    | 'parameters'
    | 'result'
    | 'errors'
    | 'writes'
    | 'emits'
    | 'from'
    | 'to'
    | 'selection'
    | 'persistent'
    | 'payload'
    | 'expression'
    | 'externalReason'
    | 'error'
    | 'said'
    | 'on';

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type Value = JsonValue | DeclarationReference | DeclarationExpression | Value[] | Set<Value> | { [key: string]: Value };

export class DeclarationReference {
    constructor(
        readonly id: string,
        readonly identity?: string,
    ) {}
}

type Bound = { coefficient: bigint; places: number };

export function compareBounds(a: Bound, b: Bound): number {
    const places = Math.max(a.places, b.places);
    const left = a.coefficient * 10n ** BigInt(places - a.places);
    const right = b.coefficient * 10n ** BigInt(places - b.places);
    return left < right ? -1 : left > right ? 1 : 0;
}

export class DeclarationExpression {
    constructor(
        readonly text: string,
        readonly tokens: Value[],
        readonly range?: { operand: string; lower: Bound; upper: Bound },
        readonly callees: readonly string[] = [],
        readonly source?: Expr,
    ) {}
}

export type Bounds = { form: 'single' | 'list'; lower: number; upper: number | null };
export type FieldShape = { type: string | DeclarationReference; multiplicity: Bounds };
type Parameter = FieldShape & { name: string; label?: string; description?: string };
type Write = { field: string; expression?: DeclarationExpression };
export type Emit = {
    event: DeclarationReference;
    multiplicity: Bounds;
    from?: Set<DeclarationReference>;
    to?: Set<DeclarationReference>;
};
type StructuredContent = {
    label?: string | string[];
    description?: string | string[];
    type?: FieldShape['type'];
    multiplicity?: Bounds;
    from?: Set<DeclarationReference>;
    to?: Set<DeclarationReference>;
    expression?: DeclarationExpression;
    selection?: DeclarationExpression | string;
    externalReason?: string;
    error?: DeclarationReference;
    parameters?: Parameter[];
    result?: FieldShape;
    writes?: Set<Write>;
    emits?: Set<Emit>;
    persistent?: boolean;
    payload?: Record<string, FieldShape>;
};
export type Content = StructuredContent & Partial<Record<Exclude<Item, keyof StructuredContent>, Value>>;

const parameterShape = (content: Content | undefined) => content?.parameters?.map(({ name, type, multiplicity }) => ({ name, type, multiplicity }));

export interface Declaration {
    id: string;
    identity: string;
    declarationKind: Target;
    content: Content;
    at: Site;
    /** Enclosing aggregate and command identities, outermost first. */
    owners: string[];
    /** Immediate owner of a requirement, postcondition or named outcome. */
    contractOwner?: string;
    selectionAt?: Site;
    writeSites?: ReadonlyMap<string, Site>;
    /** An accepted ADR 0050 pair, including moves that preserve the stable ID. */
    renamed?: boolean;
}

export type Compatibility = 'equivalent' | 'strengthened' | 'relaxed' | 'breaking' | 'unknown';
export type RulePartComparison = { id: string; rule: 'select' | 'changes'; comparison: RuleComparison };
export type CallerComparison = { id: string; rule: string; comparison: RuleComparison };
type DeclarationComparison = (RuleComparison & { callers?: CallerComparison[] }) | { kind: 'parts'; rules: RulePartComparison[] };
type Kind = 'added' | 'removed' | 'changed' | 'renamed';
type Change = { item: Item; before: JsonValue; after: JsonValue };
type Entry = {
    kind: Kind;
    declarationKind: Target;
    beforeId?: string;
    afterId?: string;
    before?: JsonValue;
    after?: JsonValue;
    changes: Change[];
    compatibility: Compatibility;
    basis: string;
    comparison?: DeclarationComparison;
    weakenedRules?: string[];
};

export interface DeclarationDiff {
    schemaVersion: 5;
    entries: Entry[];
    undecidedRules?: UndecidedRuleChange[];
}

export type UndecidedRuleChange = { id: string; target: string; kind: 'added' | 'removed' | 'targetChanged' };

function render(value: Value | undefined, compare: boolean): JsonValue {
    if (value instanceof DeclarationReference) return compare ? ['reference', value.identity ?? null, value.identity ? null : value.id] : value.id;
    if (value instanceof DeclarationExpression) return compare ? render(value.tokens, true) : value.text;
    if (value instanceof Set) {
        const items = new Map(
            [...value].map((item) => {
                const json = render(item, compare);
                return [JSON.stringify(json), json];
            }),
        );
        return [...items.keys()].sort().map((key) => items.get(key)!);
    }
    if (Array.isArray(value)) return value.map((item) => render(item, compare));
    if (value && typeof value === 'object')
        return Object.fromEntries(
            Object.keys(value)
                .sort()
                .map((key) => [key, render(value[key], compare)]),
        );
    return value ?? null;
}

export const comparisonKey = (value: Value | undefined) => JSON.stringify(render(value, true));
const identityOf = (d: Declaration) => JSON.stringify([d.declarationKind, d.identity]);
const knownType = (type: FieldShape['type'] | undefined) => typeof type === 'string' || !!type?.identity;
const required = (bounds: Bounds | undefined) => !!bounds && bounds.lower > 0;

function payloadIncompatible(before: Record<string, FieldShape>, after: Record<string, FieldShape>) {
    return (
        Object.entries(before).some(([name, old]) => {
            const next = Object.hasOwn(after, name) ? after[name] : undefined;
            if (!next) return true;
            return (
                (knownType(old.type) && knownType(next.type) && comparisonKey(old.type) !== comparisonKey(next.type)) ||
                old.multiplicity.form !== next.multiplicity.form ||
                next.multiplicity.lower > old.multiplicity.lower ||
                (next.multiplicity.upper !== null && (old.multiplicity.upper === null || next.multiplicity.upper < old.multiplicity.upper))
            );
        }) || Object.entries(after).some(([name, field]) => !Object.hasOwn(before, name) && required(field.multiplicity))
    );
}

function classify(kind: Kind, target: Target, before: Content, after: Content, changes: Change[], reliable: boolean): Pick<Entry, 'compatibility' | 'basis'> {
    const result = (compatibility: Compatibility, basis: string) => ({ compatibility, basis });
    if (!reliable) return result('unknown', 'invalid-snapshot');
    const changed = (item: Item) => changes.some((change) => change.item === item);
    const only = (item: Item) => changes.every((change) => [item, 'label', 'description'].includes(change.item));
    if (kind === 'removed') {
        if (target === 'field') return result('breaking', 'field-removed');
        if (target === 'state') return result('breaking', 'state-removed');
        if (target === 'command') return result('breaking', 'command-removed');
        if (target === 'event' && before.persistent) return result('breaking', 'persistent-event-removed');
    }
    if (kind === 'added' && target === 'command') return result('relaxed', 'command-added');
    if (target === 'function') {
        if (kind === 'added') return result('unknown', 'function-added');
        if (kind === 'removed') return result('breaking', 'function-removed');
        if (changed('result') || comparisonKey(parameterShape(before)) !== comparisonKey(parameterShape(after)))
            return result('unknown', 'function-signature-changed');
        if (changed('expression')) return result('unknown', 'expression-implication-undecided');
    }
    if (target === 'invariant' || target === 'requires') {
        if (kind === 'added') return result('strengthened', 'constraint-added');
        if (kind === 'removed') return result('relaxed', 'constraint-removed');
    }
    if (changed('type') && knownType(before.type) && knownType(after.type)) {
        if (target === 'field') return result('breaking', 'field-type-changed');
        if (target === 'idType') return result('breaking', 'id-type-changed');
    }
    if (target === 'field' && changed('multiplicity')) {
        if (before.multiplicity?.form !== after.multiplicity?.form) return result('breaking', 'field-multiplicity-form-changed');
        if (!required(before.multiplicity) && required(after.multiplicity)) return result('breaking', 'field-made-required');
    }
    if (target === 'event' && before.persistent) {
        if (changed('persistent') && !after.persistent) return result('breaking', 'event-persistence-removed');
        if (before.payload && after.payload && payloadIncompatible(before.payload, after.payload)) {
            return result('breaking', 'persistent-event-payload-incompatible');
        }
    }
    if (target === 'transition' && changed('from') && before.from && after.from) {
        const sourceKeys = (states: Set<DeclarationReference>) => new Set([...states].map((state) => state.identity));
        const old = sourceKeys(before.from);
        const next = sourceKeys(after.from);
        if (!old.has(undefined) && !next.has(undefined) && only('from')) {
            const removed = [...old].some((state) => !next.has(state));
            const added = [...next].some((state) => !old.has(state));
            if (removed && added) return result('unknown', 'mixed-source-changes');
            if (removed) return result('breaking', 'transition-source-removed');
            if (added) return result('relaxed', 'transition-source-added');
        }
    }
    if (changed('expression')) {
        const old = before.expression?.range;
        const next = after.expression?.range;
        if (old && next && old.operand === next.operand && only('expression')) {
            const lower = compareBounds(next.lower, old.lower);
            const upper = compareBounds(old.upper, next.upper);
            if (lower >= 0 && upper >= 0 && lower + upper > 0) return result('strengthened', 'range-narrowed');
            if (lower <= 0 && upper <= 0 && lower + upper < 0) return result('relaxed', 'range-widened');
            if (lower * upper < 0) return result('unknown', 'mixed-range-changes');
        }
        return result('unknown', 'expression-implication-undecided');
    }
    return result('unknown', 'no-decisive-rule');
}

function entry(before: Declaration | undefined, after: Declaration | undefined, reliable: boolean): Entry | undefined {
    const d = after ?? before!;
    const old = before?.content ?? {};
    const next = after?.content ?? {};
    const kind = before && after ? (after.renamed ? 'renamed' : 'changed') : before ? 'removed' : 'added';
    const changes: Change[] = [];
    if (before && after) {
        for (const item of [...new Set([...Object.keys(old), ...Object.keys(next)])].sort()) {
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- keys of the two Content records
            const key = item as Item;
            if (comparisonKey(old[key]) !== comparisonKey(next[key]))
                changes.push({ item: key, before: render(old[key], false), after: render(next[key], false) });
        }
    }
    if (kind === 'changed' && !changes.length) return undefined;
    return {
        kind,
        declarationKind: d.declarationKind,
        ...(before && { beforeId: before.id }),
        ...(after && { afterId: after.id }),
        ...(kind === 'removed' && { before: render(old, false) }),
        ...(kind === 'added' && { after: render(next, false) }),
        changes,
        ...classify(kind, d.declarationKind, old, next, changes, reliable),
    };
}

function index(declarations: Declaration[]) {
    const byIdentity = new Map<string, Declaration[]>();
    for (const d of declarations) {
        const key = identityOf(d);
        const group = byIdentity.get(key) ?? [];
        group.push(d);
        byIdentity.set(key, group);
    }
    return byIdentity;
}

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export type DeclarationPair = { before?: Declaration; after?: Declaration; change?: Entry };

export function recordRuleComparison(pair: DeclarationPair, comparison: DeclarationComparison): void {
    const entry = pair.change;
    if (!entry) return;
    entry.comparison = comparison;
    if (entry.kind === 'added' || entry.kind === 'removed' || entry.basis === 'invalid-snapshot') return;
    const semantic = entry.changes.filter(({ item }) => item !== 'label' && item !== 'description');
    let evidence: RuleComparison | undefined;
    if (comparison.kind === 'parts') {
        const selects = comparison.rules.some(({ rule }) => rule === 'select');
        const writes = comparison.rules.some(({ rule }) => rule === 'changes');
        if (!semantic.every(({ item }) => (item === 'selection' && selects) || (item === 'writes' && writes))) return;
        if (writes && !writeTargetsAgree(pair)) return;
        if (comparison.rules.length === 1) evidence = comparison.rules[0]!.comparison;
        else if (comparison.rules.every(({ comparison }) => comparison.kind === 'same' && !comparison.domain)) evidence = { kind: 'same' };
    } else {
        if (entry.declarationKind === 'function') {
            // A name-only change does not alter the positional calling contract.
            const shape = (content: Content | undefined) => content?.parameters?.map(({ type, multiplicity }) => ({ type, multiplicity }));
            const earlier = pair.before?.content.parameters?.map(({ name }) => name) ?? [];
            const later = pair.after?.content.parameters?.map(({ name }) => name) ?? [];
            if (earlier.some((name, index) => later.includes(name) && later[index] !== name)) return;
            if (
                comparisonKey(shape(pair.before?.content)) !== comparisonKey(shape(pair.after?.content)) ||
                semantic.some(({ item }) => item !== 'parameters' && item !== 'expression')
            )
                return;
        } else if (!semantic.every(({ item }) => item === 'expression')) return;
        evidence = comparison;
    }
    if (!evidence || evidence.kind === 'not-compared' || evidence.domain) return;
    if (evidence.kind === 'same') {
        entry.compatibility = 'equivalent';
        entry.basis = 'result-equivalence-proven';
    } else if (evidence.direction) {
        entry.compatibility = evidence.direction;
        entry.basis = 'condition-implication-proven';
    }
}

function writeTargetsAgree(pair: DeclarationPair): boolean {
    const targets = (d: Declaration | undefined) =>
        [...(d?.content.writes ?? [])].map(({ field, expression }) => [field, !!expression] as const).sort(([a], [b]) => order(a, b));
    return JSON.stringify(targets(pair.before)) === JSON.stringify(targets(pair.after));
}

export function compareDeclarations(base: Declaration[], candidate: Declaration[], reliable: boolean): DeclarationPair[] {
    const old = index(base);
    const next = index(candidate);
    const pairs: DeclarationPair[] = [];
    const add = (before: Declaration | undefined, after: Declaration | undefined, certain: boolean) => {
        const change = entry(before, after, certain);
        pairs.push({ before, after, change });
    };
    for (const key of new Set([...old.keys(), ...next.keys()])) {
        const before = old.get(key) ?? [];
        const after = next.get(key) ?? [];
        if (before.length <= 1 && after.length <= 1) add(before[0], after[0], reliable);
        else {
            for (const d of before) add(d, undefined, false);
            for (const d of after) add(undefined, d, false);
        }
    }
    return pairs;
}

/** A retained question reopens the current reading whenever the target or part of its contract changes. */
export function undecidedRuleChanges(pairs: DeclarationPair[], affectedCallers: ReadonlyMap<DeclarationPair, readonly Declaration[]>): UndecidedRuleChange[] {
    const questions = pairs.filter(({ before, after }) => (after ?? before)?.declarationKind === 'undecided');
    if (!questions.length) return [];
    const changed = new Set<string>();
    const markChanged = (declaration: Declaration) => {
        changed.add(declaration.identity);
        for (const owner of declaration.owners) changed.add(owner);
        if (declaration.declarationKind === 'transition') {
            for (const state of [...(declaration.content.from ?? []), ...(declaration.content.to ?? [])]) {
                if (state.identity) changed.add(state.identity);
            }
        }
    };
    for (const pair of pairs) {
        const { before, after, change } = pair;
        if (!change || change.declarationKind === 'undecided' || change.compatibility === 'equivalent') continue;
        const meaningChanged =
            change.kind === 'added' ||
            change.kind === 'removed' ||
            change.changes.some(({ item }) => {
                if (item === 'label' || item === 'description') return false;
                if (item === 'parameters') return comparisonKey(parameterShape(before?.content)) !== comparisonKey(parameterShape(after?.content));
                return true;
            });
        if (!meaningChanged) continue;
        if (before) markChanged(before);
        if (after) markChanged(after);
        for (const caller of affectedCallers.get(pair) ?? []) markChanged(caller);
    }
    const result: UndecidedRuleChange[] = [];
    for (const { before, after } of questions) {
        const declaration = after ?? before!;
        const target = declaration.content.target;
        if (!(target instanceof DeclarationReference)) continue;
        if (!before || !after) result.push({ id: declaration.id, target: target.id, kind: before ? 'removed' : 'added' });
        else {
            const old = before.content.target;
            if (old instanceof DeclarationReference && old.identity && target.identity && (old.identity !== target.identity || changed.has(target.identity)))
                result.push({ id: declaration.id, target: target.id, kind: 'targetChanged' });
        }
    }
    return result.sort((a, b) => order(a.id, b.id));
}

export function declarationDiff(pairs: DeclarationPair[], undecidedRules: UndecidedRuleChange[]): DeclarationDiff {
    const entries = pairs.flatMap(({ change }) => change ?? []);
    entries.sort((a, b) => order(a.afterId ?? a.beforeId!, b.afterId ?? b.beforeId!) || order(a.declarationKind, b.declarationKind) || order(a.kind, b.kind));
    return { schemaVersion: 5, entries, ...(undecidedRules.length && { undecidedRules }) };
}
