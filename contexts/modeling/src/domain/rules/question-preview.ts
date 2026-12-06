import { commandId } from '../ids.js';
import { allFieldsOf, elementOf, type DomainModel, type PolicyElement } from '../model.js';
import {
    edgeIdentity,
    questionIdentity,
    recordIdentity,
    successIdentity,
    transitionIdentity,
    tupleSet,
    type QuestionDelivery,
    type QuestionIdentityContext,
} from './question-identity.js';
import { policyEdge, type CommandStep, type QuestionEdge, type QuestionFinding, type QuestionPath } from './question-paths.js';
import type { QuestionOrder, QuestionScenario, Success } from './question-scenario.js';

export type DeliveryCause = 'local' | 'rule';
export type WindowScope = {
    kind: 'window';
    scope: string;
    timing: string;
    roles: readonly string[];
    fields: readonly string[];
    events: readonly string[];
};

export type DeliveryScope = {
    kind: 'delivery';
    scope: string;
    cases: readonly string[];
    causes: readonly DeliveryCause[];
    enteredStates: readonly string[];
};

export type PreviewCoverage = WindowScope | DeliveryScope;

export function previewCovers(asked: PreviewCoverage, needed: PreviewCoverage): boolean {
    // Open-ended timing questions can relate to later predicates, but cannot cover them.
    return (
        asked.kind === 'delivery' &&
        needed.kind === 'delivery' &&
        asked.scope === needed.scope &&
        needed.cases.length > 0 &&
        needed.cases.every((entry) => asked.cases.includes(entry)) &&
        needed.causes.every((cause) => asked.causes.includes(cause)) &&
        needed.enteredStates.every((state) => asked.enteredStates.includes(state))
    );
}

export const previewRole = (aggregate: string, key: string, optional: boolean, index?: number) => JSON.stringify([aggregate, key, optional, index]);
export const windowField = (role: string, field: string) => JSON.stringify([role, field]);
export const windowTiming = (scenario: QuestionScenario) => JSON.stringify(tupleSet(scenario.causal.map(transitionIdentity)));

export interface DeliveryPreview {
    identity: string;
    delivery: QuestionDelivery;
    context: QuestionIdentityContext;
    coverage: Extract<PreviewCoverage, { kind: 'delivery' }>;
    fields: string[];
    transitions: ReturnType<typeof transitionIdentity>[];
    events: { id: string; subscribers: QuestionDelivery[] }[];
    enteredState?: string;
}

export interface WindowPreview {
    identity: string;
    coverage: Extract<PreviewCoverage, { kind: 'window' }>;
    pending: QuestionDelivery[];
    fields: (readonly [aggregate: string, field: string])[];
    emits: string[];
    downstream: (readonly [command: string, fields: string[]])[];
    conditional: boolean;
}

const targetOf = ({ policy }: PolicyElement): CommandStep => ({
    id: commandId(policy.aggregate, policy.command),
    aggregate: policy.aggregate,
    command: policy.command,
});

function eventIds(effects: Success['effect'][]) {
    return tupleSet(
        effects.flatMap(({ emits }) => emits.flatMap(({ event, multiplicity }) => (event.target && multiplicity?.upper !== 0 ? [event.target.id] : []))),
    );
}

/** Describe the cases a prompt actually asks about, using the same evidence for later obligations. */
export function deliveryPreview(
    model: DomainModel,
    policies: PolicyElement[],
    context: QuestionIdentityContext,
    delivery: QuestionDelivery,
    attempts: Success[],
    causes: DeliveryCause[],
    enteredState?: string,
): DeliveryPreview | undefined {
    const fields = tupleSet(attempts.flatMap(({ effect }) => effect.changes.map(({ name }) => name)));
    const transitions = tupleSet(attempts.map(transitionIdentity));
    const [aggregate, command] = delivery[2].split(':');
    const emitter = { id: delivery[2], aggregate, command };
    const events = eventIds(attempts.map(({ effect }) => effect)).map((id) => ({
        id,
        subscribers: tupleSet(
            policies.filter(({ policy }) => policy.event === id).map((policy) => edgeIdentity(policyEdge(model, policy, emitter, targetOf(policy), []))),
        ),
    }));
    if (!fields.length && !transitions.some(([, , from, to]) => from !== to) && !events.some(({ subscribers }) => subscribers.length)) return undefined;
    const cases = tupleSet(
        attempts.map((attempt) =>
            JSON.stringify([recordIdentity(attempt.before), successIdentity(attempt), events.filter(({ id }) => eventIds([attempt.effect]).includes(id))]),
        ),
    );
    const scope = questionIdentity('previewDelivery', context, undefined, delivery);
    const enteredStates = enteredState ? [enteredState] : [];
    return {
        identity: questionIdentity('previewDelivery', context, undefined, [delivery, cases, causes, enteredStates]),
        delivery,
        context,
        coverage: { kind: 'delivery', scope, cases, causes, enteredStates },
        fields,
        transitions,
        events,
        enteredState,
    };
}

export function askDeliveryFailures(preview: DeliveryPreview): DeliveryPreview {
    const { delivery, context, coverage } = preview;
    const causes = ['local', 'rule'] as const;
    return {
        ...preview,
        identity: questionIdentity('previewDelivery', context, undefined, [delivery, coverage.cases, causes, coverage.enteredStates]),
        coverage: { ...coverage, causes },
    };
}

export const windowScope = (context: QuestionIdentityContext) => questionIdentity('previewWindow', context);

/** At the second commit, only the first action's causal prefix has already run. */
export function windowPreview(
    model: DomainModel,
    policies: PolicyElement[],
    finding: QuestionFinding,
    path: QuestionPath,
    order: QuestionOrder,
    scenario: QuestionScenario,
    context: QuestionIdentityContext,
    conditional: boolean,
): WindowPreview | undefined {
    const { second, first, both, effects, causal, firstSuccesses, instances } = scenario;
    if (!both || !first || !second) return undefined;
    const completed = order === 'pathFirst' ? path.edges : [];
    const pendingPath = order === 'pathFirst' ? [finding.edge] : [...path.edges, finding.edge];
    const deliveriesOf = (action: CommandStep, successes: Success[]): QuestionEdge[] => {
        const events = eventIds(successes.map(({ effect }) => effect));
        return policies.flatMap((entry) => (events.includes(entry.policy.event) ? [policyEdge(model, entry, action, targetOf(entry), [])] : []));
    };
    const routeRoot = path.targetRelation.kind === 'unknown' ? undefined : path.targetRelation.root;
    const related = (edge: QuestionEdge) => !!routeRoot && edge.binding.route?.aggregate === routeRoot;
    const writesOf = (action: CommandStep) => tupleSet(effects(action).flatMap(({ changes }) => changes.map(({ name }) => name)));
    const emits = eventIds(causal.map(({ effect }) => effect));
    const participates = ({ target, binding }: QuestionEdge) =>
        instances.some(({ aggregate, key }) => target.aggregate === aggregate && binding.route?.targetField === key);
    const earlier = deliveriesOf(first, firstSuccesses).filter(related);
    const downstream = deliveriesOf(second, causal).filter(related);
    const hasSharedInput = ({ target, binding }: QuestionEdge) =>
        earlier.some(
            (edge) =>
                edge.target.aggregate === target.aggregate &&
                edge.binding.route?.targetField === binding.route?.targetField &&
                writesOf(edge.target).length > 0,
        );
    // A sibling that changes data used by a downstream step can affect what
    // the second action does, even when it targets another participant.
    const consumers = downstream.filter(hasSharedInput);
    const consumerAggregates = new Set(consumers.map(({ target }) => target.aggregate));
    const paths = new Map(pendingPath.map((edge) => [edge.policy, edge]));
    for (const edge of [...earlier.filter((edge) => participates(edge) || consumerAggregates.has(edge.target.aggregate)), ...consumers]) {
        if (!completed.some(({ policy }) => policy === edge.policy) && !paths.has(edge.policy)) paths.set(edge.policy, edge);
    }
    const pending = [...paths.values()];
    const written = tupleSet(causal.flatMap(({ effect }) => effect.changes.map(({ name }) => name)));
    if (
        !pending.some(
            (edge) =>
                ((pendingPath.includes(edge) || participates(edge)) && writesOf(edge.target).length > 0) ||
                effects(edge.target).some((effect) =>
                    effect.emits.some(({ event, multiplicity }) => event.target && multiplicity?.upper !== 0 && emits.includes(event.target.id)),
                ),
        )
    )
        return undefined;

    const touched = pending.flatMap(({ target }) => writesOf(target).map((field) => [target.aggregate, field] as const));
    const downstreamFields = consumers.flatMap(({ target }) => {
        const fields = tupleSet(
            touched.flatMap(([aggregate, field]) => (aggregate === target.aggregate && numericLineFields(model, aggregate, field).length === 1 ? [field] : [])),
        );
        return fields.length ? [[target.id, fields] as const] : [];
    });
    const owner = elementOf(model, first.aggregate);
    const firstCollections = writesOf(first).filter(
        (name) => owner && allFieldsOf(owner).some((field) => field.name === name && ['many', 'nonEmpty'].includes(field.cardinality)),
    );
    const fields = tupleSet([
        ...written.map((field) => [second.aggregate, field] as const),
        ...firstCollections.map((field) => [first.aggregate, field] as const),
        ...touched.filter(([aggregate]) => !consumerAggregates.has(aggregate)),
    ]);
    const named = tupleSet([...fields, ...downstreamFields.flatMap(([command, fields]) => fields.map((field) => [command.split(':')[0], field] as const))]);
    const roles = instances.map(({ aggregate, key }, index) => previewRole(aggregate, key, false, index));
    const scopeFields = named.flatMap(([aggregate, field]) => {
        const matching = instances.flatMap((node, index) => (node.aggregate === aggregate ? [roles[index]] : []));
        // The wording names the aggregate's field without picking between distinct records of that type.
        return matching.length === 1 ? [windowField(matching[0], field)] : [];
    });
    const pendingIds = tupleSet(pending.map(edgeIdentity));
    return {
        identity: questionIdentity('previewWindow', context, undefined, pendingIds),
        coverage: { kind: 'window', scope: windowScope(context), timing: windowTiming(scenario), roles, fields: scopeFields, events: emits },
        pending: pendingIds,
        fields,
        emits,
        downstream: downstreamFields,
        conditional,
    };
}

/** A delivery row is grouped by policy and resolved binding, across emission and transition cases. */
export const deliveryGroup = (delivery: QuestionDelivery) => JSON.stringify(delivery.slice(0, 5));

/** Numeric data on collections written by a pending step and used by a downstream delivery. */
function numericLineFields(model: DomainModel, aggregate: string, field: string) {
    const owner = elementOf(model, aggregate);
    const collection = owner && allFieldsOf(owner).find(({ name }) => name === field);
    if (!collection || !['many', 'nonEmpty'].includes(collection.cardinality) || collection.type.kind !== 'ref') return [];
    const item = elementOf(model, collection.type.ref);
    return (item ? allFieldsOf(item) : []).filter(({ type }) => {
        const wrapper = type.kind === 'ref' ? elementOf(model, type.ref) : undefined;
        const base = type.kind === 'primitive' ? type.name : wrapper?.kind === 'primitive' ? wrapper.base : undefined;
        return base === 'Int' || base === 'Decimal';
    });
}
