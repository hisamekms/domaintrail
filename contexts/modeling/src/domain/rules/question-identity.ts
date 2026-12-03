import { predicateShape } from './expressions.js';
import type { PolicyRouteModel } from '../model.js';
import type { CommandStep, QuestionEdge, QuestionFinding, QuestionPath } from './question-paths.js';
import type { QuestionOrder, RecordState, Success } from './question-scenario.js';

type QuestionKind =
    | 'admission'
    | 'outcome'
    | 'equalValue'
    | 'commitTime'
    | 'skippedEffect'
    | 'repeatedEffect'
    | 'lostReaction'
    | 'externalLostReaction'
    | 'review'
    | 'previewWindow'
    | 'previewDelivery';

export function tupleSet<T>(values: readonly T[]): T[] {
    return [...new Map(values.map((value) => [JSON.stringify(value), value])).entries()]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([, value]) => value);
}

export function deliveryIdentity(
    policy: string,
    event: string,
    target: string,
    route?: PolicyRouteModel & { emitterField?: string; unique?: boolean },
    status?: QuestionEdge['binding']['status'],
    emissions: readonly CommandStep[] = [],
) {
    return [
        policy,
        event,
        target,
        status ?? null,
        route ? ([route.aggregate, route.targetField, route.eventField, route.fromEmitter, route.emitterField ?? null, route.unique ?? null] as const) : null,
        tupleSet(emissions.map(({ id, kind, from, to, outcome }) => [id, kind ?? null, from ?? null, to ?? null, outcome ?? null])),
    ] as const;
}

export type QuestionDelivery = ReturnType<typeof deliveryIdentity>;
export type QuestionIdentityContext = {
    topic: string;
    first: string;
    second: string;
    path?: readonly QuestionDelivery[];
    cases?: readonly [
        QuestionOrder,
        readonly [kind: 'unknown'] | readonly [kind: 'sameInstance' | 'possiblyDifferent', root: string, emitterField: string, initiatorField: string],
        competing: string,
        transitions: readonly (readonly [kind: string | null, from: string | null, to: string | null])[],
    ];
};

export function edgeIdentity({ policy, event, target, binding, emissions }: QuestionEdge) {
    return deliveryIdentity(policy, event, target.id, binding.route, binding.status, emissions);
}

export function orderIdentityContext(finding: QuestionFinding, path: QuestionPath, order: QuestionOrder): QuestionIdentityContext {
    const emitter = finding.edge.emitter?.id ?? finding.edge.event;
    const root = finding.paths[0]?.initiator.id ?? path.initiator.id;
    const [first, second] = order === 'pathFirst' ? [path.initiator.id, emitter] : [emitter, path.initiator.id];
    const relation = path.targetRelation;
    return {
        topic: [root, emitter].sort().join('~'),
        first,
        second,
        path: [...path.edges, finding.edge].map(edgeIdentity),
        cases: [
            order,
            relation.kind === 'unknown' ? [relation.kind] : [relation.kind, relation.root, relation.emitterField, relation.initiatorField],
            finding.competing.id,
            tupleSet(finding.transitions.map(({ kind, from, to }) => [kind ?? null, from ?? null, to ?? null] as const)),
        ],
    };
}

export function recordIdentity(record?: RecordState) {
    return record ? [record.kind ?? null, record.state ?? null, [...record.facts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))] : null;
}

export function transitionIdentity({ command, before, after, effect }: Success) {
    return [command.id, before?.kind ?? after.kind ?? null, before?.state ?? null, after.state ?? null, effect.outcome ?? null] as const;
}

export function successIdentity(attempt: Success, exceptField?: string) {
    const { effect } = attempt;
    return [
        transitionIdentity(attempt),
        tupleSet(effect.changes.filter(({ name }) => name !== exceptField).map(({ name, value }) => [name, value ? predicateShape(value) : null])),
        tupleSet(effect.emits.map(({ event, multiplicity }) => [event.target?.id ?? event.text, multiplicity?.lower ?? null, multiplicity?.upper ?? null])),
    ];
}

export function questionIdentity(
    kind: QuestionKind,
    { topic, first, second, path, cases }: QuestionIdentityContext,
    roles?: ReadonlyMap<string, string>,
    payload?: unknown,
): string {
    // Bump dtq/N when the canonical tuple changes so old rows never match.
    const tuple = [topic, first, second, path ?? [], cases ?? [], [...(roles?.values() ?? [])].sort(), payload ?? null];
    return `dtq/1|${kind}|${encodeURIComponent(JSON.stringify(tuple))}`;
}

/** Keep the exact identity and a separate key for grouping business prompts. */
export function obligationIdentity(
    kind: Exclude<QuestionKind, 'admission' | 'outcome' | 'review' | 'previewWindow' | 'previewDelivery'>,
    context: QuestionIdentityContext,
    roles: ReadonlyMap<string, string> | undefined,
    payload: readonly unknown[],
    repeatedDeliveries?: readonly QuestionDelivery[],
) {
    const { topic, cases } = context;
    // Repeated effects have two interchangeable triggering deliveries. Their target case is in the payload.
    const roleIds = [...(roles?.values() ?? [])].sort();
    const key = repeatedDeliveries ? [cases?.[1], tupleSet(repeatedDeliveries), payload] : [cases?.slice(1) ?? [], payload];
    return {
        identity: questionIdentity(kind, context, roles, repeatedDeliveries ? [repeatedDeliveries, ...payload] : payload),
        promptKey: JSON.stringify([kind, topic, roleIds, key]),
    };
}

type IdentityTuple = [topic: string, first: string, second: string, path: unknown[], cases: unknown[], roles: unknown[], payload: unknown];

export function parseQuestionIdentity(identity: string): { kind: string; tuple: IdentityTuple } | undefined {
    const [version, kind, encoded, extra] = identity.split('|');
    if (
        version !== 'dtq/1' ||
        !/^(admission|outcome|equalValue|commitTime|skippedEffect|repeatedEffect|lostReaction|externalLostReaction|review|previewWindow|previewDelivery)$/.test(
            kind ?? '',
        ) ||
        !encoded ||
        extra !== undefined
    )
        return undefined;
    try {
        const value: unknown = JSON.parse(decodeURIComponent(encoded));
        if (!Array.isArray(value) || value.length !== 7 || encodeURIComponent(JSON.stringify(value)) !== encoded) return undefined;
        const [topic, first, second, path, cases, roles, payload]: unknown[] = value;
        if (
            typeof topic === 'string' &&
            typeof first === 'string' &&
            typeof second === 'string' &&
            Array.isArray(path) &&
            Array.isArray(cases) &&
            Array.isArray(roles)
        ) {
            return { kind, tuple: [topic, first, second, path, cases, roles, payload] };
        }
    } catch {
        return undefined;
    }
}

export function isQuestionIdentity(identity: string): boolean {
    return parseQuestionIdentity(identity) !== undefined;
}

export function questionPayloadScope(identity: string) {
    const parsed = parseQuestionIdentity(identity);
    if (!parsed || (parsed.kind !== 'admission' && parsed.kind !== 'outcome')) return undefined;
    const { kind, tuple } = parsed;
    return { key: JSON.stringify([kind, ...tuple.slice(0, -1)]), whole: tuple.at(-1) === null };
}
