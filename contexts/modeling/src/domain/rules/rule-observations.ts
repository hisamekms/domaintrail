import { commandId } from '../ids.js';
import type { DomainModel } from '../model.js';
import type { SourceModel } from '../source-model.js';
import { policyQuestions } from './policy-questions.js';
import { questionAnswers, type Obligation, type RuleMatch } from './question-answers.js';
import { questionItemId, stableQuestionId, type CommandStep, type QuestionFinding, type QuestionPath } from './question-paths.js';
import type { QuestionOrder, Success, RecordState } from './question-scenario.js';

function outcomes(command: CommandStep, successes: readonly Success[]) {
    const choices = successes.map(({ effect, before, after }) => ({
        outcome: effect.outcome ?? after.state ?? command.aggregate.slice(command.aggregate.lastIndexOf('.') + 1),
        ...(before?.state && { from: before.state }),
        ...(after.state && { to: after.state }),
        ...(after.kind && { kind: after.kind }),
    }));
    return [...new Map(choices.map((choice) => [JSON.stringify(choice), choice])).values()];
}

function record({ state, kind, facts }: RecordState) {
    return { state, kind, facts: Object.fromEntries(facts) };
}

function observation(topic: string, finding: QuestionFinding, path: QuestionPath, order: QuestionOrder, match: RuleMatch, obligations: readonly Obligation[]) {
    const { scenario, question, result } = match;
    const emitter = finding.edge.emitter!;
    const [first, second] = order === 'pathFirst' ? [path.initiator, emitter] : [emitter, path.initiator];
    const attempt = (step: CommandStep, successes: readonly Success[]) => ({ command: step.id, outcomes: outcomes(step, successes) });
    const secondOutcomes = scenario.attempts.length
        ? scenario.attempts
        : scenario.causal.length
          ? scenario.causal
          : scenario.successes(second, scenario.allStates(scenario.secondNode!));
    const unknown = result.relatedRules?.find(({ kind }) => kind === 'unknownTerm');
    const refused = result.testCredit === 'refusal' || result.testCredit === 'conditionalRefusal';
    const region = (node: typeof scenario.target) => scenario.statesAt(scenario.region, node).map(record);
    const reaction = path.reactionEmitter;
    const repeatedEffect = obligations.flatMap(({ kind, policies, subject }) =>
        kind === 'repeatedEffect' && policies && subject.commands?.[0] ? [{ policies, command: subject.commands[0] }] : [],
    );
    const skip = path.unresolvedReason ?? (reaction && 'reason' in reaction ? reaction.reason : undefined);
    return {
        id: stableQuestionId([finding.id, path.id, order, question]),
        groupId: questionItemId(topic, first.id, second.id, question),
        topic,
        findingId: finding.id,
        pathId: path.id,
        policy: finding.edge.policy,
        pathPolicies: path.edges.map(({ policy }) => policy),
        pathCommands: [path.initiator.id, ...path.edges.map(({ target }) => target.id)],
        targetCommand: finding.edge.target.id,
        ...(skip
            ? { skip }
            : reaction &&
              'policy' in reaction && {
                  emitterDelivery: { side: order === 'emitterFirst' ? ('first' as const) : ('second' as const), policy: reaction.policy },
              }),
        order,
        question,
        ...(repeatedEffect.length > 0 && { repeatedEffect }),
        ...(question === 'admission' && result.answer?.decision === 'refusedOnChange' && { equalValue: true }),
        first: attempt(first, scenario.firstSuccesses),
        second: { ...attempt(second, secondOutcomes), pathOutcomes: outcomes(second, scenario.causal) },
        credit: skip
            ? { kind: 'none' as const, reason: skip }
            : {
                  kind: result.testCredit,
                  ...(result.answer
                      ? { decision: result.answer.decision, basis: result.answer.basis, reading: result.answer.reading }
                      : {
                            reason:
                                unknown?.detail ??
                                result.openReason ??
                                result.relatedRules?.[0]?.detail ??
                                `No lasting success of ${second.command} is excluded by the rule.`,
                            ...(unknown?.term && { unknownTerm: unknown.term }),
                        }),
              },
        observationPoints: ['commit', ...(refused ? ['refusedAttempt'] : [])],
        positiveControls: {
            alone: [first.id, second.id],
            unrelatedFamilyMidScenario: [first.id, second.id],
            inputs: 'valid',
            expected: 'success',
        },
        bothSucceeded: {
            kind: 'staticApproximation',
            witness: 'none',
            feasibleByBehaviour: !!scenario.both,
            ...(scenario.both && {
                participants: [...match.binding].map(([participant, { node, aggregate, optional }]) => ({
                    participant,
                    aggregate,
                    optional,
                    ...(node && { states: region(node) }),
                })),
                target: { aggregate: scenario.target.aggregate, states: region(scenario.target) },
            }),
        },
    };
}

export function ruleObservations(model: DomainModel, source: SourceModel, directlyIssued?: ReadonlySet<string>) {
    type Observation = ReturnType<typeof observation>;
    const byClause = new Map<string, Map<string, Observation>>();
    const coverage = questionAnswers(model, source);
    for (const { findings, topics } of policyQuestions(model, directlyIssued)) {
        for (const { id, emitter } of topics) {
            if (!emitter) continue;
            for (const finding of findings) {
                if (finding.edge.emitter?.id !== commandId(emitter.aggregate, emitter.command)) continue;
                for (const path of finding.paths) {
                    for (const order of ['pathFirst', 'emitterFirst'] as const) {
                        const matches: RuleMatch[] = [];
                        const result = coverage.evaluate(finding, path, order, { observe: (match) => matches.push(match) });
                        for (const match of matches) {
                            const items = byClause.get(match.clause) ?? new Map<string, Observation>();
                            const item = observation(id, finding, path, order, match, result.outcome.obligations ?? []);
                            items.set(item.id, item);
                            byClause.set(match.clause, items);
                        }
                    }
                }
            }
        }
    }
    return new Map([...byClause].map(([clause, items]) => [clause, [...items.values()]]));
}
