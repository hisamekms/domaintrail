import { qualifiedName } from '../ids.js';
import {
    elementOf,
    applicableOutcomes,
    commandKinds,
    emittedEventsInAggregate,
    policiesRunning,
    policyList,
    type AggregateModel,
    type CommandModel,
    type DomainModel,
    type PolicyAnswerModel,
    type QualifiedName,
} from '../model.js';

interface StatePair {
    from: string;
    to: string;
    kind?: string;
}

interface QuestionPair extends StatePair {
    acceptedStates: string[];
}

interface EmittingCommand {
    aggregate: string;
    command: string;
    file: string;
    line: number;
}

export interface PolicyQuestion {
    policy: string;
    event: string;
    aggregate: string;
    command: string;
    after: string;
    pairs: QuestionPair[];
    emittedBy: EmittingCommand[];
    runByPolicies: string[];
    file: string;
    line: number;
    answer?: PolicyAnswerModel['resolution'];
}

function statePairs(aggregate: AggregateModel, command: CommandModel, kind: string, states: ReadonlySet<string>): StatePair[] {
    const pairs = new Map<string, StatePair>();
    const outcomes = applicableOutcomes(aggregate, command, kind);
    const transitions = [...command.transitions, ...outcomes.map(({ from, to }) => ({ from, to: [to] }))];
    for (const transition of transitions)
        for (const from of transition.from)
            for (const to of transition.to)
                if (states.has(from) && states.has(to)) pairs.set(`${from}.${to}`, { from, to, ...(aggregate.kinds.length && { kind }) });
    return [...pairs.values()];
}

/** One question for each competing command that can leave the states accepted by a policy's command. */
export function policyQuestions(model: DomainModel): PolicyQuestion[] {
    const policies = policyList(model);
    if (!policies.length) return [];
    const emitters = new Map<QualifiedName, EmittingCommand[]>();
    for (const aggregate of model.elements) {
        if (aggregate.kind !== 'aggregate') continue;
        for (const command of aggregate.commands) {
            const { file, line } = command.location;
            for (const event of emittedEventsInAggregate(aggregate, command)) {
                if (!emitters.has(event)) emitters.set(event, []);
                emitters.get(event)!.push({ aggregate: aggregate.id, command: command.name, file, line });
            }
        }
    }
    return policies.flatMap(({ id, location: { file, line }, policy: { event, aggregate, command, answers } }) => {
        const target = elementOf(model, aggregate);
        if (target?.kind !== 'aggregate' || !target.states.length || elementOf(model, event)?.kind !== 'event') return [];
        const delivered = target.commands.find((candidate) => candidate.name === command);
        if (!delivered || delivered.factory) return [];
        const states = new Set(target.states.map(({ name }) => name));
        const acceptedByKind = commandKinds(target, delivered).map((kind) => ({
            kind,
            accepted: new Set(statePairs(target, delivered, kind, states).map(({ from }) => from)),
        }));
        return target.commands.flatMap((candidate) => {
            // Repeated delivery of the policy's own command is a delivery concern.
            if (candidate.factory || candidate.name === command) return [];
            const candidateKinds = commandKinds(target, candidate);
            const pairs = acceptedByKind.flatMap(({ kind, accepted }) => {
                if (!candidateKinds.includes(kind)) return [];
                const acceptedStates = [...states].filter((state) => accepted.has(state));
                return statePairs(target, candidate, kind, states)
                    .filter(({ from, to }) => accepted.has(from) && !accepted.has(to))
                    .map((pair) => ({ ...pair, acceptedStates }));
            });
            if (!pairs.length) return [];
            const resolution = answers.find(({ command }) => command === candidate.name)?.resolution;
            const valid =
                resolution?.kind === 'compensate'
                    ? resolution.policy !== qualifiedName(id) && elementOf(model, resolution.policy)?.kind === 'policy'
                    : !!resolution?.reason.trim();
            return [
                {
                    policy: id,
                    event,
                    aggregate,
                    command,
                    after: candidate.name,
                    pairs,
                    emittedBy: emitters.get(event) ?? [],
                    runByPolicies: policiesRunning(model, aggregate, candidate.name).map(({ id }) => id),
                    file,
                    line,
                    ...(valid && { answer: resolution }),
                },
            ];
        });
    });
}
