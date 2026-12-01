import {
    applicableOutcomes,
    commandKinds,
    elementOf,
    emitApplies,
    outcomesOfCommand,
    type DomainModel,
    type PolicyElement,
    type PolicyBindingStatus,
    type PolicyRouteModel,
} from '../model.js';
import { commandId } from '../ids.js';
import type { PolicyQuestion } from './policy-questions.js';

export interface CommandStep {
    id: string;
    aggregate: string;
    command: string;
    outcome?: string;
    from?: string;
    to?: string;
    kind?: string;
}

export interface QuestionEdge {
    policy: string;
    event: string;
    emitter: CommandStep | null;
    target: CommandStep;
    emissions: CommandStep[];
    binding: {
        status: PolicyBindingStatus;
        route?: PolicyRouteModel & { emitterField?: string; unique: boolean };
    };
}

interface RootKey {
    aggregate: string;
    field: string;
}

/** Applies when the emitter and initiator fields name the same present root key. */
type TargetRelation = { kind: 'unknown' } | { kind: 'sameInstance' | 'possiblyDifferent'; root: string; emitterField: string; initiatorField: string };

export interface QuestionPath {
    id: string;
    kind: 'from' | 'direct';
    initiator: CommandStep;
    edges: QuestionEdge[];
    targetRelation: TargetRelation;
    unresolved?: 'truncatedTrace';
    unresolvedReason?: string;
    reactionEmitter?: { policy: string } | { reason: string };
}

export interface PrunedPath {
    findingId: string;
    pathId: string;
    command: string;
    policies: string[];
}

export interface QuestionFinding {
    id: string;
    edge: QuestionEdge;
    competing: CommandStep;
    transitions: PolicyQuestion['pairs'];
    paths: QuestionPath[];
    prunedPaths?: PrunedPath[];
}

/** 64-bit FNV-1a over the serialized structural key. */
export function stableQuestionId(parts: readonly unknown[]): string {
    let hash = 0xcbf29ce484222325n;
    for (const byte of new TextEncoder().encode(JSON.stringify(parts))) {
        hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
    }
    return hash.toString(16).padStart(16, '0');
}

/** Groups finding and path evidence for an ordered command pair in the question report and rule descriptors. */
export const questionItemId = (topic: string, first: string, second: string, question: 'admission' | 'outcome') =>
    stableQuestionId([topic, first, second, question]);

const step = (aggregate: string, command: string): CommandStep => ({ aggregate, command, id: commandId(aggregate, command) });

function emissionsOf(model: DomainModel): Map<string, CommandStep[]> {
    const emissions = new Map<string, Map<string, CommandStep>>();
    for (const aggregate of model.elements) {
        if (aggregate.kind !== 'aggregate') continue;
        for (const command of aggregate.commands) {
            const shorthand = outcomesOfCommand(
                { ...command, outcomes: [] },
                aggregate.states.length > 0 || aggregate.kinds.length > 0 || command.outcomes.length > 0,
            );
            for (const kind of commandKinds(aggregate, command)) {
                const outcomes = [
                    ...shorthand.map((outcome) => ({ outcome, name: undefined })),
                    ...applicableOutcomes(aggregate, command, kind).map((outcome) => ({ outcome, name: outcome.name })),
                ];
                for (const {
                    outcome: { from, to, emits },
                    name,
                } of outcomes) {
                    for (const source of from.length ? from : [undefined]) {
                        const occurrence = {
                            ...step(aggregate.id, command.name),
                            ...(name && { outcome: name }),
                            ...(source && { from: source }),
                            ...(to && { to }),
                            ...(aggregate.kinds.length && { kind }),
                        };
                        for (const emit of [...emits, ...command.emits]) {
                            if (emit.upper === 0 || !emitApplies(emit, source, to || undefined)) continue;
                            const byStep = emissions.get(emit.event) ?? new Map();
                            byStep.set(JSON.stringify(occurrence), occurrence);
                            emissions.set(emit.event, byStep);
                        }
                    }
                }
            }
        }
    }
    return new Map([...emissions].map(([event, entries]) => [event, [...entries.values()]]));
}

export function policyEdge(
    model: DomainModel,
    { id, policy }: PolicyElement,
    emitter: CommandStep | null,
    target: CommandStep,
    emissions: CommandStep[],
): QuestionEdge {
    const {
        event,
        binding: { status, route },
    } = policy;
    let emitterField: string | undefined;
    const eventModel = elementOf(model, event);
    const targetModel = elementOf(model, target.aggregate);
    if (route?.fromEmitter && emitter && eventModel?.kind === 'event') {
        const role = eventModel.fields.find(({ name }) => name === route.eventField)?.eventRole;
        const source = elementOf(model, emitter.aggregate);
        emitterField =
            role?.emitterReference ??
            (route.aggregate === emitter.aggregate
                ? 'id'
                : source?.kind === 'aggregate'
                  ? source.fields.find(
                        ({ kind, target, cardinality }) =>
                            kind === 'references' && target === route.aggregate && (cardinality === 'one' || cardinality === 'optional'),
                    )?.name
                  : undefined);
    }
    return {
        policy: id,
        event,
        emitter,
        target,
        emissions,
        binding: {
            status,
            ...(route && {
                route: {
                    ...route,
                    ...(emitterField && { emitterField }),
                    unique:
                        route.targetField === 'id' ||
                        (targetModel?.kind === 'aggregate' && targetModel.fields.some(({ name, unique }) => name === route.targetField && unique)),
                },
            }),
        },
    };
}

function keyAtInitiator(edges: QuestionEdge[], key: string): string | undefined {
    // A policy's target is the next edge's emitter. Only a route that equates
    // the field being carried can extend that equality to the preceding step.
    for (const {
        binding: { route },
    } of [...edges].reverse()) {
        if (route?.targetField !== key || !route.emitterField) return undefined;
        key = route.emitterField;
    }
    return key;
}

function routeRoot(edge: QuestionEdge): RootKey | undefined {
    const { route } = edge.binding;
    return route?.emitterField && edge.emitter ? { aggregate: route.aggregate, field: route.emitterField } : undefined;
}

function targetRelation(edge: QuestionEdge, edges: QuestionEdge[]): TargetRelation {
    const last = edges.at(-1);
    const blockedRoot = routeRoot(edge);
    const targetField = edge.binding.route?.targetField;
    if (!blockedRoot || !targetField) return { kind: 'unknown' };

    const competingRoot = last && routeRoot(last);
    if (last && (blockedRoot.aggregate !== competingRoot?.aggregate || targetField !== last.binding.route?.targetField)) {
        return { kind: 'unknown' };
    }
    const initiatorField = competingRoot ? keyAtInitiator(edges.slice(0, -1), competingRoot.field) : targetField;
    if (!initiatorField) return { kind: 'unknown' };
    // The two calls are independent. This relation is conditional on the
    // scenario supplying equal root keys, never inferred from their types.
    return {
        kind: edge.binding.route?.unique ? 'sameInstance' : 'possiblyDifferent',
        root: blockedRoot.aggregate,
        emitterField: blockedRoot.field,
        initiatorField,
    };
}

export interface TraceStep {
    policy: PolicyElement;
    emitter: { aggregate: string; command: string };
}

export function questionFindings(model: DomainModel, directlyIssued: ReadonlySet<string>, lang: 'en' | 'ja') {
    const emitters = emissionsOf(model);
    const reactions = new Map<string, string[]>(
        model.elements.flatMap((element) =>
            element.kind === 'aggregate'
                ? element.commands.filter(({ id, reaction }) => reaction && !directlyIssued.has(id)).map(({ id }) => [id, [] as string[]] as const)
                : [],
        ),
    );
    for (const element of model.elements) {
        if (element.kind === 'policy') reactions.get(commandId(element.policy.aggregate, element.policy.command))?.push(element.id);
    }
    const edgeFor = (policy: PolicyElement, emitter: CommandStep | null, target: CommandStep) =>
        policyEdge(
            model,
            policy,
            emitter,
            target,
            (emitters.get(policy.policy.event) ?? []).filter(({ id }) => id === emitter?.id),
        );

    return (question: Omit<PolicyQuestion, 'findings' | 'topics'>, targetPolicy: PolicyElement, chain: TraceStep[]): QuestionFinding[] => {
        const { aggregate, command, event, after, pairs, emittedBy } = question;
        const target = step(aggregate, command);
        const opponent = step(aggregate, after);
        let current = opponent;
        const edges = chain
            .map(({ policy, emitter }) => {
                const source = step(emitter.aggregate, emitter.command);
                const edge = edgeFor(policy, source, current);
                current = source;
                return edge;
            })
            .reverse();
        const pathSources = [...edges.map(({ emitter }) => emitter!), opponent];
        const transitions = new Map<string, typeof pairs>();
        for (const pair of pairs) {
            const key = JSON.stringify([pair.from, pair.to]);
            const group = transitions.get(key) ?? [];
            group.push(pair);
            transitions.set(key, group);
        }
        const sources = emittedBy.length ? emittedBy.map(({ aggregate, command }) => step(aggregate, command)) : [null];
        return sources.flatMap((emitter) => {
            const edge = edgeFor(targetPolicy, emitter, target);
            const paths = pathSources.map((initiator, index): QuestionPath => {
                const suffix = edges.slice(index);
                return {
                    id: stableQuestionId([initiator.id, suffix.map(({ policy, emitter }) => [policy, emitter?.id])]),
                    kind: index === 0 && edges.length ? 'from' : 'direct',
                    initiator,
                    edges: suffix,
                    targetRelation: targetRelation(edge, suffix),
                };
            });
            return [...transitions.values()].map((variants) => {
                const { from, to } = variants[0];
                const id = stableQuestionId([event, emitter?.id, edge.policy, target.id, opponent.id, from, to]);
                const retained = paths.filter(({ initiator }) => !reactions.has(initiator.id));
                const hasStart = retained.length > 0;
                const prunedPaths = hasStart
                    ? paths.flatMap((path): PrunedPath[] => {
                          const policies = reactions.get(path.initiator.id);
                          return path.kind === 'direct' && policies ? [{ findingId: id, pathId: path.id, command: path.initiator.id, policies }] : [];
                      })
                    : [];
                // With no startable path, retain the shortest witness of the conflict.
                const traceStart = paths[0].initiator.id;
                const policies = reactions.get(traceStart) ?? [];
                const traceCommand = traceStart.replace(':', '.');
                const resolvedPaths: QuestionPath[] = hasStart
                    ? retained
                    : [
                          {
                              ...paths.at(-1)!,
                              unresolved: 'truncatedTrace',
                              unresolvedReason:
                                  lang === 'ja'
                                      ? `${traceCommand} はリアクションコマンドですが、モデルから起点となるコマンドを一つに特定できません（ポリシー: ${policies.join('、') || 'なし'}）。`
                                      : `${traceCommand} is a reaction command but the model cannot trace it to one initiating command (policies: ${policies.join(', ') || 'none'}).`,
                          },
                      ];
                return {
                    id,
                    edge,
                    competing: { ...opponent, from, to },
                    transitions: variants,
                    paths:
                        emitter && reactions.has(emitter.id)
                            ? resolvedPaths.map((path) => {
                                  const delivery = path.edges.find(({ target }) => target.id === emitter.id);
                                  return {
                                      ...path,
                                      reactionEmitter: delivery
                                          ? { policy: delivery.policy }
                                          : {
                                                reason:
                                                    lang === 'ja'
                                                        ? `${emitter.id.replace(':', '.')} はイベントを発行するリアクションコマンドですが、この経路にはそれを実行するポリシーがありません。`
                                                        : `${emitter.id.replace(':', '.')} is a reaction emitter with no delivering policy on this path.`,
                                            },
                                  };
                              })
                            : resolvedPaths,
                    ...(prunedPaths.length && { prunedPaths }),
                };
            });
        });
    };
}
