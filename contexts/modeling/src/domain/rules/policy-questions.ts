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
    type QualifiedName,
} from '../model.js';
import { questionFindings, type QuestionFinding, type TraceStep } from './question-paths.js';

interface StatePair {
    from: string;
    to: string;
    kind?: string;
}

interface QuestionPair extends StatePair {
    acceptedStates: string[];
}

interface CommandRef {
    aggregate: string;
    command: string;
}

interface EmittingCommand extends CommandRef {
    file: string;
    line: number;
}

interface QuestionTopic {
    id: string;
    emitter?: EmittingCommand;
}

export interface PolicyQuestion {
    findings: QuestionFinding[];
    policy: string;
    event: string;
    aggregate: string;
    command: string;
    after: string;
    pairs: QuestionPair[];
    emittedBy: EmittingCommand[];
    runByPolicies: string[];
    initiator: CommandRef;
    initiatorPolicies: string[];
    initiatorHasSeveralTriggers: boolean;
    topics: QuestionTopic[];
    file: string;
    line: number;
}

const commandName = ({ aggregate, command }: CommandRef) => `${aggregate}.${command}`;

function traceInitiator(model: DomainModel, emitters: ReadonlyMap<QualifiedName, EmittingCommand[]>, competing: CommandRef) {
    let initiator = competing;
    const seen = new Set([commandName(initiator)]);
    const initiatorPolicies: string[] = [];
    const chain: TraceStep[] = [];
    for (;;) {
        const triggers = policiesRunning(model, initiator.aggregate, initiator.command);
        initiatorPolicies.push(...triggers.map(({ id }) => id));
        if (triggers.length !== 1) return { chain, initiator, initiatorPolicies, initiatorHasSeveralTriggers: triggers.length > 1 };
        const [emitter, otherEmitter] = emitters.get(triggers[0].policy.event) ?? [];
        if (!emitter || otherEmitter || seen.has(commandName(emitter))) return { chain, initiator, initiatorPolicies, initiatorHasSeveralTriggers: false };
        chain.push({ policy: triggers[0], emitter });
        initiator = { aggregate: emitter.aggregate, command: emitter.command };
        seen.add(commandName(initiator));
    }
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
export function policyQuestions(model: DomainModel, directlyIssued: ReadonlySet<string> = new Set(), lang: 'en' | 'ja' = 'en'): PolicyQuestion[] {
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
    const findingsFor = questionFindings(model, directlyIssued, lang);
    return policies.flatMap((policy) => {
        const {
            id,
            location: { file, line },
            policy: { event, aggregate, command },
        } = policy;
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
            const { chain, ...trace } = traceInitiator(model, emitters, { aggregate, command: candidate.name });
            const emittedBy = emitters.get(event) ?? [];
            const question = {
                policy: id,
                event,
                aggregate,
                command,
                after: candidate.name,
                pairs,
                emittedBy,
                runByPolicies: policiesRunning(model, aggregate, candidate.name).map(({ id }) => id),
                ...trace,
                file,
                line,
            };
            const findings = findingsFor(question, policy, chain);
            const root = findings[0]?.paths[0];
            const initiator = root && !root.unresolved ? { aggregate: root.initiator.aggregate, command: root.initiator.command } : trace.initiator;
            const topicId = (source: string) => [source, commandName(initiator)].sort().join('~');
            const topics = emittedBy.length ? emittedBy.map((emitter) => ({ id: topicId(commandName(emitter)), emitter })) : [{ id: topicId(event) }];
            return [{ ...question, initiator, topics, findings }];
        });
    });
}
