import {
    commandId,
    elementOf,
    policiesRunning,
    policyQuestions,
    questionAnswers,
    stableQuestionId,
    type DomainModel,
    type Obligation,
    type PolicyQuestion,
} from '@domaintrail/modeling';
import type { StormingAnalysis } from '@domaintrail/storming';
import { ruleLevel, ruleOpenPolicy, type ResolvedConfig } from '../config/config.js';
import { directAlternative, evidenceAnswered, evidenceKey, groupObligations, modelFindingGroups, topicFindings, type FindingGroup } from './question-items.js';
import { bindingChangeText, compareBindings } from './question-bindings.js';
import { compareQuestions, questionKey, type ReportQuestion, type TouchReason } from './question-baseline.js';
import { compactEvidence, compareReview } from './question-review.js';

type QuestionModel = Parameters<typeof compareQuestions>[0] & {
    diagnostics?: readonly { severity: string; elementId?: string }[];
    stormings?: StormingAnalysis;
};
export interface DecisionOptions {
    ask?: boolean;
    base?: string;
    topic?: string;
    lang?: 'ja' | 'en';
}

type CommandRef = PolicyQuestion['initiator'];
type Topic = PolicyQuestion['topics'][number];
type Finding = PolicyQuestion['findings'][number];
type Path = Finding['paths'][number];
type PrunedPath = NonNullable<Finding['prunedPaths']>[number];
type ReactionAssumption = Pick<PrunedPath, 'command' | 'policies'> & { paths: Pick<PrunedPath, 'findingId' | 'pathId'>[] };
interface TopicReview {
    scope: 'introduced' | 'existing';
    renamedFrom?: string[];
    affected?: { tier: 'strong' | 'weak'; reasons: TouchReason[] };
}
type Order = 'competingFirst' | 'eventFirst';
const orders: Order[] = ['competingFirst', 'eventFirst'];
const commandName = ({ aggregate, command }: CommandRef) => `${aggregate}.${command}`;
const onOneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
const label = (item: { label?: string; name: string } | undefined, fallback: string): string => onOneLine(item?.label || item?.name || fallback);
const quote = (text: string, lang: Lang): string => (lang === 'ja' ? `「${text}」` : `“${text}”`);
const wording = (item: { label?: string; name: string } | undefined, fallback: string, lang: Lang): string => quote(label(item, fallback), lang);
const localName = (name: string): string => name.split('.').at(-1) ?? name;

function commandWording(model: DomainModel, { aggregate, command }: CommandRef, lang: Lang): string {
    const target = elementOf(model, aggregate);
    return wording(target?.kind === 'aggregate' ? target.commands.find(({ name }) => name === command) : undefined, command, lang);
}

type Lang = NonNullable<DecisionOptions['lang']>;

interface BusinessOrder {
    first: string;
    second: string;
    sameCommand: boolean;
    followUps: Set<string>;
    blocked: Map<string, Set<string>>;
}

function businessQuestion({ first, second, sameCommand, followUps, blocked }: BusinessOrder, lang: Lang, admission = true, askOutcome = true): string {
    const pendingSteps = [...followUps].sort();
    const blockedSteps = [...blocked.keys()].sort();
    const blockers = [...(blocked.get(blockedSteps[0]) ?? [])].sort();
    const pendingList = pendingSteps.length > 1 ? pendingSteps.map((step) => `- ${step}`) : [];
    const blockedList = blockedSteps.length > 1 ? blockedSteps.map((step) => `- ${step}`) : [];
    if (lang === 'ja') {
        const opening = sameCommand ? `${first}が同時に2回行われるとします。` : `${first}を済ませたとします。`;
        const question = sameCommand ? '両方とも受け付けてよいですか？' : `その時点で${second}を行ってもよいですか？`;
        const pending = pendingSteps.length ? `${first}の後続処理${pendingList.length ? 'のうち次のもの' : pendingSteps[0]}はまだ終わっていません。` : '';
        const failure =
            blockedSteps.length === 1
                ? `${second}の後続処理${blockedSteps[0]}は、${blockers.join('または')}が先に済んでいると実行できません。`
                : blockedSteps.length
                  ? `${second}の後続処理のうち次のものは実行できないことがあります。`
                  : '';
        const outcome = askOutcome
            ? `${admission ? 'よい場合、' : '両方が成功した場合、'}${failure}${failure && !pending ? '代わりにどうすべきですか？' : '最終的にどうなっていればよいですか？'}`
            : '';
        return [
            ...(pendingList.length ? [opening, pending, ...pendingList] : [opening + pending]),
            (admission ? question : '') + outcome,
            ...(askOutcome ? blockedList : []),
        ].join(pendingList.length || blockedList.length ? '\n' : '');
    }
    const opening = sameCommand ? `Suppose two ${first} actions happen at once.` : `Suppose ${first} has already been done.`;
    const question = sameCommand ? 'Should both be allowed?' : askOutcome ? `Should ${second} still be allowed then?` : `May ${second} succeed after ${first}?`;
    const pending = pendingSteps.length
        ? pendingList.length
            ? `These follow-up steps for ${first} have yet to finish:`
            : `The follow-up step ${pendingSteps[0]} for ${first} has yet to finish.`
        : '';
    const failure =
        blockedSteps.length === 1
            ? `the follow-up step ${blockedSteps[0]} for ${second} cannot run if ${blockers.join(' or ')} has already been done.`
            : blockedSteps.length
              ? `these follow-up steps for ${second} may fail.`
              : '';
    const outcome = !askOutcome
        ? ''
        : !admission
          ? ` If both actions succeed, ${failure ? failure + ' ' : ''}what should the final outcome be?`
          : failure
            ? ` If so, ${failure} ${pending ? 'What should the final outcome be?' : 'What should happen instead?'}`
            : pending
              ? ' If so, what should the final outcome be?'
              : '';
    const lead = pendingList.length ? [opening, pending, ...pendingList] : [pending ? `${opening} ${pending}` : opening];
    return [...lead, (admission ? question : '') + outcome, ...(askOutcome ? blockedList : [])].join(pendingList.length || blockedList.length ? '\n' : ' ');
}

function describeOrder(
    model: DomainModel,
    finding: Finding,
    initiators: { competing: CommandRef; emitting?: CommandRef },
    order: Order,
    lang: Lang,
): BusinessOrder {
    const { edge, competing: blockerCommand } = finding;
    const competing = commandWording(model, initiators.competing, lang);
    const emitting = initiators.emitting
        ? commandWording(model, initiators.emitting, lang)
        : wording(elementOf(model, edge.event), localName(edge.event), lang);
    const reaction = commandWording(model, edge.target, lang);
    const blocker = commandWording(model, blockerCommand, lang);
    return {
        first: order === 'competingFirst' ? competing : emitting,
        second: order === 'competingFirst' ? emitting : competing,
        sameCommand: !!initiators.emitting && commandName(initiators.competing) === commandName(initiators.emitting),
        followUps: new Set(order === 'eventFirst' ? [reaction] : []),
        blocked: new Map(order === 'competingFirst' ? [[reaction, new Set([blocker])]] : []),
    };
}

function emitterWording(model: DomainModel, { emittedBy }: PolicyQuestion, lang: Lang) {
    return emittedBy.map((emitter) => `${commandWording(model, emitter, lang)} [${commandName(emitter)}]`).join(' or ');
}

function describeScenario(
    model: DomainModel,
    question: ReportQuestion,
    topic: Topic,
    lang: Lang,
    { related, review }: { related?: string[]; review?: TopicReview } = {},
) {
    const { initiator, initiatorPolicies: _policies, initiatorHasSeveralTriggers: _triggers, topics, ...finding } = question;
    const alsoIn = topics
        .map(({ id }) => id)
        .filter((id) => id !== topic.id)
        .sort();
    const { policy, event, aggregate, command, after, pairs, runByPolicies } = finding;
    const target = elementOf(model, aggregate);
    const competing = commandWording(model, { aggregate, command: after }, lang);
    const delivered = commandWording(model, finding, lang);
    const state = (name: string) => wording(target?.kind === 'aggregate' ? target.states.find((s) => s.name === name) : undefined, name, lang);
    const transitions = [...new Set(pairs.map(({ from, to }) => `from ${state(from)} to ${state(to)} [${from} -> ${to}]`))];
    const eventLabel = wording(elementOf(model, event), event, lang);
    const emitters = emitterWording(model, question, lang);
    const issuers = runByPolicies.length ? `; run by ${runByPolicies.join(', ')}` : '';
    const delivery = `${delivered} [${aggregate}.${command}]`;
    const emitting = topic.emitter && { aggregate: topic.emitter.aggregate, command: topic.emitter.command };
    const initiators = { competing: initiator, ...(emitting && { emitting }) };
    const emitterName = emitting ? commandName(emitting) : event;
    const source = emitting ? commandWording(model, emitting, lang) : eventLabel;
    const initiating = commandWording(model, initiator, lang);
    const names = emitterName < commandName(initiator) ? [source, initiating] : [initiating, source];
    return {
        ...finding,
        findings: topicFindings(finding, topic),
        topic: { id: topic.id, label: names.join(' / '), ...(related?.length && { related }), ...review },
        ...(alsoIn.length && { alsoIn }),
        initiators,
        policyLabel: label(elementOf(model, policy), policy),
        scenario:
            `${competing} [${aggregate}.${after}${issuers}] moves ${wording(target, aggregate, lang)} ${transitions.join(' or ')} before ${eventLabel} [${event}] is emitted, or between the event and the delivery of ${delivery}, which can then no longer run on that instance. ` +
            `${emitters ? `Emitters: ${emitters}.` : 'No modeled emitter.'}`,
    };
}

type Scenario = ReturnType<typeof describeScenario>;

const topicOrder = ({ scope, affected }: Scenario['topic']) => (scope !== 'existing' ? 0 : affected?.tier === 'weak' ? 2 : 1);

function groupTopics(findings: Scenario[]) {
    const topics = new Map<string, Scenario[]>();
    for (const finding of findings) {
        const members = topics.get(finding.topic.id) ?? [];
        members.push(finding);
        topics.set(finding.topic.id, members);
    }
    return [...topics.values()]
        .map((findings) => ({ topic: findings[0].topic, findings }))
        .sort((a, b) => topicOrder(a.topic) - topicOrder(b.topic) || (a.topic.id < b.topic.id ? -1 : a.topic.id > b.topic.id ? 1 : 0));
}

function relatedTopics(questions: PolicyQuestion[]): Map<string, string[]> {
    // The same conflict can continue downstream when its blocked reaction is a
    // competing initiator with several incoming triggers.
    const upstream = new Map<string, Set<string>>();
    for (const finding of questions) {
        const reaction = commandName(finding);
        const opponents = new Set([commandName(finding.initiator), commandName({ aggregate: finding.aggregate, command: finding.after })]);
        for (const opponent of opponents) {
            const key = JSON.stringify([reaction, opponent]);
            const ids = upstream.get(key) ?? new Set<string>();
            for (const { id } of finding.topics) ids.add(id);
            upstream.set(key, ids);
        }
    }
    const links = new Map<string, Set<string>>();
    const link = (from: string, to: string) => {
        const ids = links.get(from) ?? new Set<string>();
        ids.add(to);
        links.set(from, ids);
    };
    for (const { initiatorHasSeveralTriggers, initiator, topics } of questions) {
        if (!initiatorHasSeveralTriggers) continue;
        for (const { id, emitter } of topics) {
            if (!emitter) continue;
            const key = JSON.stringify([commandName(initiator), commandName(emitter)]);
            for (const other of upstream.get(key) ?? []) {
                if (other === id) continue;
                link(id, other);
                link(other, id);
            }
        }
    }
    return new Map([...links].map(([id, related]) => [id, [...related].sort()]));
}

function visibleQuestions({ model, stormings }: QuestionModel, enabled: (id: string) => boolean, omitted: Set<string>, lang: Lang): PolicyQuestion[] {
    const questions = policyQuestions(model, stormings?.commandIssuance.contradicted, lang);
    const visible = new Set<string>();
    for (const question of questions) {
        for (const topic of question.topics) {
            if (enabled(question.aggregate) || enabled(topic.emitter?.aggregate ?? question.event)) visible.add(topic.id);
        }
    }
    return questions.flatMap((question) => {
        const topics = question.topics.filter(({ id }) => {
            if (visible.has(id)) return true;
            omitted.add(id);
            return false;
        });
        if (topics.length === question.topics.length) return [question];
        if (topics.length === 0) return [];
        return [
            {
                ...question,
                topics,
                emittedBy: topics.flatMap(({ emitter }) => (emitter ? [emitter] : [])),
                findings: topics.flatMap((topic) => topicFindings(question, topic)),
            },
        ];
    });
}

function reactionAssumptions(pruned: PrunedPath[]): ReactionAssumption[] {
    const commands = new Map<string, ReactionAssumption>();
    for (const { command, policies, findingId, pathId } of pruned) {
        const assumption = commands.get(command) ?? { command, policies: [...policies].sort(), paths: [] };
        assumption.paths.push({ findingId, pathId });
        commands.set(command, assumption);
    }
    return [...commands.values()].sort((a, b) => a.command.localeCompare(b.command));
}

function prunedPaths(findings: Finding[]): PrunedPath[] {
    return [...new Map(findings.flatMap((finding) => finding.prunedPaths ?? []).map((path) => [`${path.findingId}/${path.pathId}`, path])).values()].sort(
        (a, b) => a.findingId.localeCompare(b.findingId) || a.pathId.localeCompare(b.pathId),
    );
}

function distinctPathCount(paths: readonly Pick<PrunedPath, 'pathId'>[]) {
    return new Set(paths.map(({ pathId }) => pathId)).size;
}

function assumptionChanges(previousModel: DomainModel, currentModel: DomainModel, previous: ReactionAssumption[], current: ReactionAssumption[]) {
    const previousPaths = new Map(previous.map((entry) => [entry.command, entry.paths]));
    const currentPaths = new Map(current.map((entry) => [entry.command, entry.paths]));
    return [...new Set([...previousPaths.keys(), ...currentPaths.keys()])].sort().flatMap((command) => {
        const [aggregate, name] = command.split(':');
        const assumption = (model: DomainModel, paths: ReactionAssumption['paths'] = []): ReactionAssumption | undefined => {
            const element = elementOf(model, aggregate);
            if (element?.kind !== 'aggregate' || !element.commands.some(({ id, reaction }) => id === command && reaction)) return undefined;
            return {
                command,
                policies: policiesRunning(model, aggregate, name)
                    .map(({ id }) => id)
                    .sort(),
                paths,
            };
        };
        const before = assumption(previousModel, previousPaths.get(command));
        const after = assumption(currentModel, currentPaths.get(command));
        return JSON.stringify(before?.policies) === JSON.stringify(after?.policies) ? [] : [{ command, before, after }];
    });
}

export function decisions(
    current: QuestionModel,
    options: DecisionOptions,
    baseline?: QuestionModel & { rules?: ResolvedConfig['rules'] },
    rules?: ResolvedConfig['rules'],
) {
    const enabledBy = (levels: ResolvedConfig['rules'] | undefined) => (id: string) => !levels || ruleLevel(levels, id.split('.', 1)[0]) !== 'off';
    const enabled = enabledBy(rules);
    const currentOmitted = new Set<string>();
    const previousOmitted = new Set<string>();
    const lang = options.lang ?? 'en';
    const all = visibleQuestions(current, enabled, currentOmitted, lang);
    const answers = (model: QuestionModel) =>
        questionAnswers(
            model.model,
            model.sourceModel,
            new Set(model.diagnostics?.flatMap(({ severity, elementId }) => (severity === 'error' && elementId ? [elementId] : []))),
        );
    const coverage = answers(current);
    const currentItems = modelFindingGroups(all, coverage, !!baseline);
    const previous = baseline && visibleQuestions(baseline, enabledBy(baseline.rules ?? rules), previousOmitted, lang);
    const omittedIds = [...new Set([...currentOmitted, ...previousOmitted])].sort();
    const previousCoverage = baseline && answers(baseline);
    const previousItems = previous && previousCoverage && modelFindingGroups(previous, previousCoverage, true);
    const comparison =
        baseline &&
        previous &&
        previousItems &&
        compareQuestions(current, baseline, all, previous, currentItems, previousItems, currentOmitted, previousOmitted);
    const reviewDiff =
        baseline &&
        comparison &&
        previousCoverage &&
        previousItems &&
        compareReview(current.model, baseline.model, coverage, previousCoverage, all, currentItems, previousItems, comparison);
    const related = relatedTopics(all);
    const renamed = new Map<string, string[]>();
    for (const { from, to } of comparison?.topicChanges ?? []) {
        const sources = renamed.get(to) ?? [];
        sources.push(from);
        renamed.set(to, sources);
    }
    const reviews = new Map<string, TopicReview>();
    for (const id of comparison?.topicIds ?? []) {
        const renamedFrom = renamed.get(id);
        const declared = [...(comparison?.touches.get(id)?.values() ?? [])];
        const commandAggregates = new Set(declared.filter(({ commands }) => commands?.length).map(({ name }) => name));
        const reasons = declared.filter(({ kind, name, commands }) => kind === 'policy' || commands || !commandAggregates.has(name));
        const attributesChanged = comparison?.attributeAffectedTopics.has(id);
        const tier = renamedFrom || attributesChanged || reasons.some(({ kind, commands }) => kind === 'policy' || commands?.length) ? 'strong' : 'weak';
        reviews.set(id, {
            scope: renamedFrom || comparison?.previousTopicIds.has(id) ? 'existing' : 'introduced',
            ...(renamedFrom && { renamedFrom }),
            ...((renamedFrom || attributesChanged || reasons.length) && { affected: { tier, reasons } }),
        });
    }
    const selected = options.topic === undefined ? comparison?.topicIds : new Set([options.topic]);
    const inScope = all.filter(({ topics }) => !selected || topics.some(({ id }) => selected.has(id)));
    const questions = inScope.flatMap((question) =>
        question.topics
            .filter(({ id }) => !selected || selected.has(id))
            .map((topic) => {
                const finding = comparison?.changed.get(questionKey(question));
                return describeScenario(current.model, finding ?? question, topic, lang, {
                    related: related.get(topic.id),
                    review: reviews.get(topic.id),
                });
            }),
    );
    const topics = groupTopics(questions);
    const pruned = prunedPaths(questions.flatMap(({ findings }) => findings));
    const assumptions = reactionAssumptions(pruned);
    const allAssumptions = (questions: PolicyQuestion[]) =>
        reactionAssumptions(
            prunedPaths(
                questions.flatMap((question) =>
                    options.topic === undefined
                        ? question.findings
                        : question.topics.filter(({ id }) => id === options.topic).flatMap((topic) => topicFindings(question, topic)),
                ),
            ),
        );
    const reactionChanges = baseline && previous && assumptionChanges(baseline.model, current.model, allAssumptions(previous), allAssumptions(all));
    const allGroups = [...currentItems.values()];
    const groups = allGroups.filter(({ topic }) => !selected || selected.has(topic));
    const affected = comparison && options.topic === undefined ? scopedItems(groups, comparison.affectedEvidence) : groups;
    const hasOpen = ({ status }: FindingGroup) => status === 'open';
    const openIds = new Set(affected.filter(hasOpen).map(({ id }) => id));
    const persistent =
        comparison && options.topic === undefined
            ? allGroups.flatMap((group) => {
                  if (openIds.has(group.id)) return [];
                  const evidence = group.evidence.filter((entry) => !evidenceAnswered(entry));
                  return evidence.length ? [{ ...group, evidence }] : [];
              })
            : [];
    const bindingChanges = baseline && compareBindings(baseline.model, current.model);
    const review = baseline && reviewDiff && bindingChanges && buildReview(baseline.model, topics, reviewDiff, bindingChanges, lang, options.topic);
    const topicResults = topics.map(({ topic, findings }) => {
        const items = groups.filter((group) => group.topic === topic.id);
        const openItems = items.filter(({ status }) => status === 'open').length;
        const counts = (alternative: FindingGroup['alternative']) => {
            const matching = items.filter((item) => item.alternative === alternative);
            const open = matching.filter(({ status }) => status === 'open').length;
            return { open, answered: matching.length - open };
        };
        return {
            topic: topic.id,
            label: topic.label,
            openItems,
            answeredItems: items.length - openItems,
            scenarios: findings.length,
            rootOrders: counts(undefined),
            directAlternatives: counts('direct'),
            reactionAssumptions: reactionAssumptions(prunedPaths(findings.flatMap(({ findings }) => findings))),
        };
    });
    const findingGroups: FindingGroup[] =
        comparison && options.topic === undefined
            ? affected.map(({ evidence, ...group }) => ({
                  ...group,
                  evidence: evidence.map(({ findingId, pathId, order }) => ({ findingId, pathId, order })),
              }))
            : groups;
    const requesterItems = options.ask
        ? topics.flatMap(({ topic, findings }) => {
              const items = affected.filter((item) => item.topic === topic.id);
              if (!items.some((item) => hasOpen(item) || groupObligations(item.evidence).some(({ closable, dischargedBy }) => !closable && !dischargedBy)))
                  return [];
              const requester = requesterTopic(current.model, topic, findings, items, lang, current.stormings?.commandIssuance.actors);
              return requester.questions.length || requester.obligations?.length ? [requester] : [];
          })
        : undefined;
    const openByTopic = new Map<string, { topic: string; items: number; lines: number; fail: boolean }>();
    const reportedByTopic = new Map<string, { kind: 'lines'; topic: string; lines: number; unknownTerms?: string[] }>();
    const reportLines = (topic: string, lines: number, unknownTerms: string[] = []) => {
        if (!lines) return;
        const row = reportedByTopic.get(topic) ?? { kind: 'lines' as const, topic, lines: 0 };
        row.lines += lines;
        if (unknownTerms.length) row.unknownTerms = [...new Set([...(row.unknownTerms ?? []), ...unknownTerms])].sort();
        reportedByTopic.set(topic, row);
    };
    const failTopics = new Set(
        rules
            ? all.flatMap((question) =>
                  question.topics.flatMap(({ id, emitter }) =>
                      [question.aggregate, emitter?.aggregate ?? question.event].some((name) => ruleOpenPolicy(rules, name.split('.', 1)[0]) === 'fail')
                          ? [id]
                          : [],
                  ),
              )
            : [],
    );
    const externalReactions = coverage
        .externalReactions()
        .filter(
            ({ topic, event, obligation }) =>
                (options.topic === undefined || options.topic === topic) && (enabled(event) || enabled(obligation.subject.aggregate)),
        );
    for (const { topic, obligation } of externalReactions) {
        if (!obligation.dischargedBy) reportLines(topic, 1);
    }
    let answered = 0;
    let stated = 0;
    for (const item of affected) {
        const statedReadings = new Map<string, string[]>();
        for (const { result } of item.evidence) {
            const answer = result?.answer;
            if (answer?.basis === 'stated') {
                const terms = answer.unknownTerms ?? [];
                statedReadings.set(JSON.stringify([answer.rule?.clause, answer.decision, answer.reading, terms]), terms);
            }
        }
        const obligations = groupObligations(item.evidence).filter(({ dischargedBy }) => !dischargedBy);
        const lines = obligations.filter(({ closable }) => closable).length;
        reportLines(item.topic, obligations.length - lines + statedReadings.size, [...statedReadings.values()].flat());
        if (!hasOpen(item)) {
            if (currentItems.get(item.id)?.status === 'answered') {
                answered++;
                if (statedReadings.size) stated++;
            }
            continue;
        }
        const row = openByTopic.get(item.topic) ?? { topic: item.topic, items: 0, lines: 0, fail: failTopics.has(item.topic) };
        row.items++;
        row.lines += lines;
        openByTopic.set(item.topic, row);
    }
    const open = [...openByTopic.values()].sort((a, b) => a.topic.localeCompare(b.topic));
    const reported = [...reportedByTopic.values()].sort((a, b) => a.topic.localeCompare(b.topic));
    const categories = {
        open,
        reported: [...reported, ...(reactionChanges ?? assumptions).map(({ command }) => ({ kind: 'reactionAssumption' as const, command }))],
        answered,
        stated,
        failing: open.reduce((count, row) => count + (row.fail ? row.items : 0), 0),
    };
    const selectedBindings =
        options.topic === undefined ? bindingChanges : bindingChanges?.filter(({ id }) => review?.topics.some(({ bindingIds }) => bindingIds.includes(id)));
    const removedItems = comparison?.removedItems.filter(({ topic }) => options.topic === undefined || topic === options.topic) ?? [];
    return {
        categories,
        prunedPaths: pruned,
        reactionAssumptions: assumptions,
        ...(reactionChanges && { reactionChanges }),
        ...(options.ask && {
            stormingHints: current.stormings?.diagnostics.filter(({ code }) => code === 'S036').map(({ message }) => message) ?? [],
        }),
        ...(externalReactions.length && { externalReactions }),
        ...(options.topic !== undefined && { topic: options.topic }),
        questions: topics.flatMap(({ findings }) => findings),
        findingGroups,
        totals: {
            topics: new Set([
                ...topics.map(({ topic }) => topic.id),
                ...externalReactions.map(({ topic }) => topic),
                ...(review?.topics.map(({ id }) => id) ?? []),
            ]).size,
            scenarios: inScope.length,
            items: groups.length,
        },
        topicResults,
        ...(requesterItems && { requesterItems }),
        unmatchedRules: options.topic === undefined ? coverage.unmatched().filter(({ id }) => enabled(id)) : [],
        ...(omittedIds.length > 0 && { omittedTopics: { count: omittedIds.length, ids: omittedIds } }),
        ...(baseline &&
            comparison &&
            review &&
            selectedBindings &&
            options.base !== undefined && {
                base: options.base,
                gone: comparison.gone.flatMap((question) =>
                    question.topics
                        .filter(({ id }) => options.topic === undefined || id === options.topic)
                        .map((topic) => ({
                            question: describeScenario(baseline.model, question, topic, lang),
                            reason: currentOmitted.has(topic.id) ? ('rule-level-off' as const) : ('model-changed' as const),
                        })),
                ),
                topicChanges: comparison.topicChanges.filter(({ from, to }) => options.topic === undefined || from === options.topic || to === options.topic),
                bindingChanges: selectedBindings,
                review,
                affectedItemIds: [...comparison.affectedItems].filter((id) => options.topic === undefined || groups.some((group) => group.id === id)).sort(),
                removedItems: withoutReview(removedItems),
                removedFindings: referencedFindings(comparison.previous, removedItems),
                persistent: withoutReview(persistent),
                persistentFindings: referencedFindings(
                    all,
                    persistent.filter(({ topic }) => !comparison.topicIds.has(topic)),
                ),
            }),
    };
}

function withoutReview(groups: FindingGroup[]): FindingGroup[] {
    return groups.map(({ evidence, ...group }) => ({ ...group, evidence: evidence.map(({ review: _review, ...entry }) => entry) }));
}

function scopedItems(groups: FindingGroup[], affected: ReadonlyMap<string, ReadonlySet<string>>): FindingGroup[] {
    return groups.flatMap((group) => {
        const keys = affected.get(group.id);
        const evidence = group.evidence.filter((entry) => keys?.has(evidenceKey(entry)));
        return evidence.length ? [{ ...group, evidence, status: evidence.every(evidenceAnswered) ? 'answered' : 'open' }] : [];
    });
}

function referencedFindings(questions: PolicyQuestion[], items: FindingGroup[]) {
    const ids = new Set(items.flatMap(({ evidence }) => evidence.map(({ findingId }) => findingId)));
    return questions.flatMap(({ findings }) => findings.filter(({ id }) => ids.has(id)));
}

type ReviewDiff = ReturnType<typeof compareReview>;
type ReviewPath = { finding: Finding; path: Path };
type BindingChanges = ReturnType<typeof compareBindings>;
type Evidence = FindingGroup['evidence'][number];

function routeChange(entry: ReviewPath) {
    const { finding, path } = entry;
    return {
        findingId: finding.id,
        pathId: path.id,
        targetRelation: path.targetRelation,
        bindings: [finding.edge, ...path.edges].map(({ policy, event, emitter, target, binding }) => ({
            policy,
            event,
            emitter: emitter && commandName(emitter),
            target: commandName(target),
            binding,
        })),
    };
}

function bindingIdsFor({ finding, path }: ReviewPath, changes: BindingChanges) {
    const edges = [finding.edge, ...path.edges];
    return changes.flatMap(({ id, before, after }) => {
        const entry = (after ?? before)!;
        const applies = edges.some(({ policy, event, target, emitter, binding: { route } }) => {
            if (entry.kind === 'policy') return policy === id;
            if (entry.kind === 'role') return id.startsWith(event + '.');
            return route && (id === `${target.aggregate}.${route.targetField}` || (emitter && id === `${emitter.aggregate}.${route.emitterField}`));
        });
        return applies ? [id] : [];
    });
}

function topicLabel(model: DomainModel, id: string, lang: Lang) {
    return id
        .split('~')
        .map((name) => {
            const split = name.lastIndexOf('.');
            const event = elementOf(model, name);
            return event?.kind === 'event'
                ? wording(event, localName(name), lang)
                : commandWording(model, { aggregate: name.slice(0, split), command: name.slice(split + 1) }, lang);
        })
        .join(' / ');
}

function orderGroups<T extends { first: string; second: string }>(items: T[]) {
    const orders = new Map<string, { first: string; second: string; items: T[] }>();
    for (const item of items) {
        const { first, second } = item;
        const key = JSON.stringify([first, second]);
        const order = orders.get(key) ?? { first, second, items: [] };
        order.items.push(item);
        orders.set(key, order);
    }
    return [...orders.values()];
}

function buildReview(
    baseline: DomainModel,
    topics: ReturnType<typeof groupTopics>,
    diff: ReviewDiff,
    bindingChanges: BindingChanges,
    lang: Lang,
    selectedTopic?: string,
) {
    const labels = new Map(topics.map(({ topic }) => [topic.id, topic.label]));
    const changedRules = new Set<string>(diff.ruleChanges.map(({ id }) => id));
    const rules = new Map<string, { id: string; clause: string; label: string; reading: string }>();
    const edges = new Map<string, { id: string } & ReturnType<typeof routeChange>['bindings'][number]>();
    type Route = Pick<ReturnType<typeof routeChange>, 'findingId' | 'pathId' | 'targetRelation'> & { edgeIds: string[] };
    const routes = { before: new Map<string, Route>(), after: new Map<string, Route>() };
    const routeRef = (entry: ReviewPath | undefined, phase: keyof typeof routes) => {
        if (!entry) return undefined;
        const { bindings, ...route } = routeChange(entry);
        const { findingId, pathId } = route;
        const edgeIds = bindings.map((binding) => {
            const id = stableQuestionId([binding]);
            edges.set(id, { id, ...binding });
            return id;
        });
        routes[phase].set(`${findingId}/${pathId}`, { ...route, edgeIds });
        return { findingId, pathId };
    };
    const evaluations = new Map<string, { id: string } & Pick<ReturnType<typeof compactEvidence>, 'result' | 'review'>>();
    const evidenceFor = (group: FindingGroup | undefined) =>
        group && {
            status: group.status,
            evidence: group.evidence.map((entry) => {
                const references = [entry.result?.answer?.rule, ...(entry.result?.relatedRules ?? []), ...(entry.review?.rules.map(({ rule }) => rule) ?? [])];
                for (const rule of references) {
                    if (rule && !changedRules.has(rule.id)) rules.set(rule.id, { id: rule.id, clause: rule.clause, label: rule.label, reading: rule.reading });
                }
                const { result, review, ...reference } = compactEvidence(entry);
                if (!result && !review) return { ...reference, evaluationId: undefined };
                const evaluationId = stableQuestionId([result, review]);
                evaluations.set(evaluationId, { id: evaluationId, result, review });
                return { ...reference, evaluationId };
            }),
        };

    const topicIds = new Set([...diff.topics.keys(), ...diff.beforePaths.keys(), ...diff.afterPaths.keys()]);
    const reviewTopics = [...topicIds]
        .sort((a, b) => a.localeCompare(b))
        .flatMap((id) => {
            if (selectedTopic !== undefined && id !== selectedTopic) return [];
            const topic = diff.topics.get(id);
            const available = [...(diff.beforePaths.get(id)?.values() ?? []), ...(diff.afterPaths.get(id)?.values() ?? [])];
            const bindingIds = [...new Set(available.flatMap((entry) => bindingIdsFor(entry, bindingChanges)))].sort();
            if (!topic && !bindingIds.length) return [];
            const { items, paths, ruleIds } = topic ?? { items: [], paths: [], ruleIds: [] };
            return [
                {
                    id,
                    label: labels.get(id) ?? topicLabel(baseline, id, lang),
                    ruleIds: [...ruleIds].sort(),
                    bindingIds,
                    routeChanges: paths.map(({ change, before, after }) => ({
                        change,
                        before: routeRef(before, 'before'),
                        after: routeRef(after, 'after'),
                    })),
                    orders: orderGroups(
                        items.map(({ before, after, ...item }) => {
                            const { first, second } = (after ?? before)!;
                            return { ...item, first, second, before: evidenceFor(before), after: evidenceFor(after) };
                        }),
                    ).map(({ first, second, items }) => ({
                        first,
                        second,
                        items: items.map(({ first: _first, second: _second, ...item }) => item),
                    })),
                },
            ];
        });
    return {
        ruleChanges: diff.ruleChanges.filter(({ id }) => selectedTopic === undefined || reviewTopics.some(({ ruleIds }) => ruleIds.includes(id))),
        rules: [...rules.values()].sort((a, b) => a.id.localeCompare(b.id)),
        topics: reviewTopics,
        edges: [...edges.values()],
        evaluations: [...evaluations.values()],
        routes: { before: [...routes.before.values()], after: [...routes.after.values()] },
    };
}

type Review = ReturnType<typeof buildReview>;

function ruleChangeText({ id, change, before, after, fields }: Review['ruleChanges'][number]): string[] {
    const details = (phase: string, rule: NonNullable<typeof before>) => [
        `    ${phase} “${rule.label}” — ${rule.reading}${rule.unmatched ? ' (no matching finding)' : ''}`,
        ...rule.clauses.map(({ form, source }) => `      ${form} ${onOneLine(source)}`),
        `      Participants ${rule.participants.map(({ name, aggregate, reference, optional, unique }) => `${name} ${aggregate}${reference ? ` by ${reference}` : ''}${optional ? ' optional' : ''}${unique ? ' unique' : ''}`).join(', ')}`,
    ];
    return [
        `  Rule ${id} · ${change === 'matchingChanged' ? 'matching changed' : change}${change === 'changed' ? ` (${fields.join(', ')})` : ''}`,
        ...(before ? details('Base', before) : []),
        ...(after ? details('Current', after) : []),
    ];
}

function routeText({ bindings }: Pick<ReturnType<typeof routeChange>, 'bindings'>): string[] {
    return bindings.map(({ policy, event, emitter, target, binding: { route, status } }) => {
        const equality = route
            ? ` · ${target.slice(0, target.lastIndexOf('.'))}.${route.targetField} = ${event}.${route.eventField}${route.emitterField && emitter ? ` = ${emitter.slice(0, emitter.lastIndexOf('.'))}.${route.emitterField}` : ''}${route.unique ? ' (to one)' : ''}`
            : '';
        return `${policy} → ${target} · ${status}${equality}`;
    });
}

const displayCommand = (id: string) => id.replace(':', '.');

function decisionReading(
    answer: Pick<NonNullable<NonNullable<Evidence['result']>['answer']>, 'decision' | 'assurance' | 'witness' | 'basis' | 'unknownTerms'> & {
        ruleId?: string;
        reading?: string;
    },
) {
    const { ruleId, reading } = answer;
    const decision = {
        refused: 'refused',
        refusedWhen: 'conditional refusal',
        refusedOnChange: 'conditional refusal',
        accepted: 'accepted',
        acceptedWhen: 'conditional acceptance',
        availability: 'accepted by behaviour',
        required: 'outcome',
        notApplicable: 'outcome',
    }[answer.decision];
    const unknown = answer.unknownTerms?.length ? ` · unknown: ${answer.unknownTerms.join(', ')}` : '';
    return `${decision}: ${[ruleId, reading].filter(Boolean).join(' · ')} (${answer.basis}; ${answer.assurance}${answer.witness ? `, ${answer.witness}` : ''})${unknown}`;
}

type ReviewResult = NonNullable<Review['topics'][number]['orders'][number]['items'][number]['after']>;
type ReviewEvidence = ReviewResult['evidence'][number];

function reviewEvaluations(review: Review) {
    const map = new Map(review.evaluations.map((entry) => [entry.id, entry]));
    return ({ evaluationId, ...reference }: ReviewEvidence) => ({ ...reference, ...map.get(evaluationId ?? '') });
}

function decisionText({ status, evidence }: ReviewResult, resolve: ReturnType<typeof reviewEvaluations>, bindingPaths?: ReadonlySet<string>): string {
    const details = new Set<string>();
    const related = new Set<string>();
    const immediate = new Set<string>();
    const region = new Set<string>();
    for (const { findingId, pathId, result, review } of evidence.map(resolve)) {
        if (result?.answer) details.add(decisionReading(result.answer));
        if (result?.openReason && !bindingPaths?.has(`${findingId}/${pathId}`)) details.add(onOneLine(result.openReason));
        const addReasons = (candidate: typeof result) => {
            for (const { id, detail } of candidate?.relatedRules ?? []) related.add(`Related rule ${id} · ${detail}`);
        };
        addReasons(result);
        for (const { ruleId, result: candidate } of review?.rules ?? []) {
            if (candidate?.answer && ruleId === result?.answer?.ruleId) continue;
            if (candidate?.answer) details.add(decisionReading(candidate.answer));
            else if (candidate?.relatedRules?.length) addReasons(candidate);
            else related.add(`Related rule ${ruleId} · no static credit`);
        }
        if (review?.immediate?.length) immediate.add(review.immediate.join(', '));
        if (review?.region?.length) region.add(review.region.join(', '));
    }
    return (
        [
            ...(status === 'open' ? ['open'] : []),
            ...details,
            ...(immediate.size ? [`Immediate states · ${[...immediate].join(' / ')}`] : []),
            ...(region.size ? [`Reachable states · ${[...region].join(' / ')}`] : []),
            ...related,
        ].join(' · ') || status
    );
}

function reviewText(review: Review, bindingChanges: BindingChanges, lang: Lang) {
    const resolve = reviewEvaluations(review);
    const changes = new Map(bindingChanges.map((change) => [change.id, change]));
    const printed = new Set<string>();
    const routeKey = ({ findingId, pathId }: { findingId: string; pathId: string }) => `${findingId}/${pathId}`;
    const beforeRoutes = new Map(review.routes.before.map((route) => [routeKey(route), route]));
    const afterRoutes = new Map(review.routes.after.map((route) => [routeKey(route), route]));
    const edges = new Map(review.edges.map((edge) => [edge.id, edge]));
    const describeRoute = ({ edgeIds }: Review['routes']['before'][number]) =>
        routeText({
            bindings: edgeIds.map((id) => edges.get(id)!),
        });
    const renderedRoutes = new Set<string>();
    const renderTopic = ({ ruleIds, bindingIds, routeChanges, orders }: Review['topics'][number], bindingPaths?: ReadonlySet<string>) => {
        const routes = new Set<string>();
        for (const { change, before, after } of routeChanges) {
            const previous = before && beforeRoutes.get(routeKey(before));
            const current = after && afterRoutes.get(routeKey(after));
            const oldText = previous ? describeRoute(previous) : [];
            const newText = current ? describeRoute(current) : [];
            const gone = oldText.filter((line) => !newText.includes(line));
            const added = newText.filter((line) => !oldText.includes(line));
            if (gone.length || added.length) {
                routes.add(`  Route equality · ${change} · ${gone.join(' / ') || '—'} → ${added.join(' / ') || '—'}`);
            } else if (previous && current && previous.targetRelation.kind !== current.targetRelation.kind) {
                routes.add(`  Target relation · ${previous.targetRelation.kind} → ${current.targetRelation.kind}`);
            }
        }
        const references = bindingIds.filter((id) => printed.has(id));
        const bindings = bindingIds
            .filter((id) => !printed.has(id))
            .map((id) => {
                printed.add(id);
                return `  Binding · ${bindingChangeText(changes.get(id)!)}`;
            });
        const routeChangesText = [...routes].filter((line) => {
            if (renderedRoutes.has(line)) return false;
            renderedRoutes.add(line);
            return true;
        });
        return [
            ...(ruleIds.length ? [`  Rules · ${ruleIds.join(', ')}`] : []),
            ...bindings,
            ...(references.length ? [`  Bindings · ${references.join(', ')}`] : []),
            ...routeChangesText,
            ...orders.flatMap(({ first, second, items }) => {
                const details = items.map(({ question, change, before, after }) => {
                    const previous = before && decisionText(before, resolve);
                    const current = after && decisionText(after, resolve, bindingPaths);
                    return `${question}${change ? ` (${change})` : ''} · ${previous && previous !== current ? `Base ${previous} → ` : ''}${current ?? 'removed'}`;
                });
                return details.length ? [`  ${displayCommand(first)} → ${displayCommand(second)} · ${details.join(' | ')}`] : [];
            }),
        ];
    };
    return {
        renderTopic,
        finish: () => {
            const ungrouped = bindingChanges.filter(({ id }) => !printed.has(id));
            return [
                ...(ungrouped.length ? ['', '## Binding changes', ...ungrouped.map((change) => `- ${bindingChangeText(change)}`)] : []),
                ...(review.ruleChanges.length || review.rules.length
                    ? [
                          '',
                          lang === 'ja' ? '## ルール' : '## Rules',
                          ...review.ruleChanges.flatMap(ruleChangeText),
                          ...review.rules.map(({ id, label, reading }) => `- ${id} “${label}” — ${reading}`),
                      ]
                    : []),
            ];
        },
    };
}

type QuestionEvidence = Pick<Evidence, 'findingId' | 'pathId' | 'order'> & { result?: { answer?: unknown } };
type OpenQuestion = Pick<FindingGroup, 'question' | 'status'> & { evidence: QuestionEvidence[] };

type Answer = NonNullable<NonNullable<Evidence['result']>['answer']>;

function actionList(actions: Iterable<string>, lang: Lang): string {
    const unique = [...new Set(actions)];
    if (unique.length < 2) return unique.join('');
    if (lang === 'ja') return `${unique.slice(0, -1).join('、')}または${unique.at(-1)}`;
    if (unique.length === 2) return unique.join(' or ');
    return `${unique.slice(0, -1).join(', ')}, or ${unique.at(-1)}`;
}

function requesterPrompt(
    first: string,
    second: string,
    repeat: boolean,
    admission: boolean,
    outcome: boolean,
    emitterFirst: boolean,
    lang: Lang,
    firstActor?: string,
    secondActor?: string,
): string {
    if (lang === 'ja') {
        const startsFirst = firstActor ? `${firstActor}が${first}` : first;
        const startsSecond = secondActor ? `${secondActor}が${second}` : second;
        const lead = repeat
            ? emitterFirst
                ? `${startsFirst}を最初の後続処理が終わる前にもう一度行う場合、`
                : `${startsFirst}を2回行い、最初の操作が2回目の後続処理に影響する場合、`
            : `${firstActor ? startsFirst + 'を行った後' : first + 'の後'}に${startsSecond}を行う場合、`;
        const ask = admission ? '後の操作を受け付けてよいですか？' : '両方が成功したら最終的にどうなればよいですか？';
        return lead + (admission && outcome ? '後の操作を受け付けるか、両方が成功したら最終的にどうなるべきか、どう決めますか？' : ask);
    }
    const lead = repeat
        ? emitterFirst
            ? `If ${firstActor ? `${firstActor} attempts ${first}` : `${first} is attempted`} twice before the first attempt’s follow-up steps finish`
            : `If ${firstActor ? `${firstActor} attempts ${first}` : `${first} is attempted`} twice and the first attempt affects the second’s follow-up steps`
        : `After ${firstActor ? `${firstActor} does ${first}` : first}`;
    const ask = admission ? (repeat ? 'should both be allowed' : secondActor ? `may ${secondActor} still do ${second}` : `may ${second} still go ahead`) : '';
    const result = outcome ? 'what should happen if both succeed' : '';
    const situation = ask || repeat ? lead : secondActor ? `${lead} and then ${secondActor} does ${second}` : `${lead} followed by ${second}`;
    return `${situation}, ${[ask, result].filter(Boolean).join(', and ')}?`;
}

function requesterDecision(model: DomainModel, finding: Finding, answer: Answer, lang: Lang): string | undefined {
    const { decision, rule } = answer;
    if (decision === 'notApplicable') return undefined;
    if (decision === 'refused') return lang === 'ja' ? '後の操作は拒否' : 'the second action is refused';
    if (decision === 'refusedWhen' || decision === 'refusedOnChange' || decision === 'acceptedWhen') {
        const condition = rule && quote(rule.label, lang);
        if (lang === 'ja') return decision === 'acceptedWhen' ? `${condition}の条件を満たす場合は受け付ける` : `${condition}の条件を満たす場合は拒否する`;
        return condition
            ? `${decision === 'acceptedWhen' ? 'the second action is accepted' : 'the second action is refused'} when ${condition} applies`
            : answer.reading;
    }
    if (decision === 'accepted') return lang === 'ja' ? '後の操作を受け付ける' : 'the second action is accepted';
    if (decision === 'availability')
        return lang === 'ja' ? '後の操作は状態と条件に従って受け付ける' : 'the second action follows its usual state and eligibility requirements';
    if (rule) {
        const condition = quote(onOneLine(rule.label), lang);
        return lang === 'ja' ? `両方が成功した場合は${condition}` : `if both succeed, ${condition}`;
    }
    const target = elementOf(model, finding.edge.target.aggregate);
    const subject = wording(target, localName(finding.edge.target.aggregate), lang);
    const states = actionList(
        (answer.reach ?? []).map((name) => wording(target?.kind === 'aggregate' ? target.states.find((state) => state.name === name) : undefined, name, lang)),
        lang,
    );
    return lang === 'ja' ? `${subject}の最終状態は${states}` : `${subject} ends in ${states}`;
}

function obligationQuestion(model: DomainModel, obligation: Obligation, lang: Lang): string {
    const { kind, subject } = obligation;
    const commands = (subject.commands ?? []).map((id) => {
        const [aggregate, command] = id.split(':');
        return commandWording(model, { aggregate, command }, lang);
    });
    const aggregate = elementOf(model, subject.aggregate);
    const fields = (subject.fields ?? []).map((name) =>
        wording(aggregate?.kind === 'aggregate' ? aggregate.fields.find((field) => field.name === name) : undefined, name, lang),
    );
    const events = (subject.events ?? []).map((name) => wording(elementOf(model, name), localName(name), lang));
    const effects = actionList([...fields, ...events], lang) || wording(aggregate, localName(subject.aggregate), lang);
    const action = commands.at(-1) ?? effects;
    const question =
        lang === 'ja'
            ? {
                  equalValue: `${action}で${fields[0] ?? effects}が変わらない場合、ほかの更新や通知は行いますか？`,
                  commitTime: `${action}が後続処理より先に完了する場合、その時点で${effects}はどのような状態であるべきですか？`,
                  skippedEffect: `${action}を実行できない場合、${effects}はどうなるべきですか？`,
                  repeatedEffect: `異なる後続処理から${action}が二度実行される場合、${effects}はどうなるべきですか？`,
                  lostReaction: `ルールによって後続処理の${action}が拒否された場合、${effects}はどうなるべきですか？`,
              }[kind]
            : {
                  equalValue: `If ${action} leaves ${fields[0] ?? effects} unchanged, should its other updates or notifications still happen?`,
                  commitTime: `When ${action} commits before the follow-up steps run, what must hold for ${effects}?`,
                  skippedEffect: `If ${action} cannot run, what should happen to ${effects}?`,
                  repeatedEffect: `If two follow-up steps both run ${action}, what should the combined effect on ${effects} be?`,
                  lostReaction: `If a rule refuses the follow-up step ${action}, what should happen to ${effects}?`,
              }[kind];
    return question;
}

function requesterTopic(
    model: DomainModel,
    topic: Scenario['topic'],
    scenarios: Scenario[],
    items: FindingGroup[],
    lang: Lang,
    actors?: ReadonlyMap<string, string>,
) {
    const { initiators, event } = scenarios[0];
    const lead = commandName(initiators.competing);
    const source = initiators.emitting && commandName(initiators.emitting);
    const first = commandWording(model, initiators.competing, lang);
    const second = initiators.emitting ? commandWording(model, initiators.emitting, lang) : wording(elementOf(model, event), event, lang);
    const actor = (ref: CommandRef | undefined) => {
        const name = ref && actors?.get(commandId(ref.aggregate, ref.command));
        return name ? onOneLine(name) : undefined;
    };
    const firstActor = actor(initiators.competing);
    const secondActor = actor(initiators.emitting);
    const paths = new Map<string, { finding: Finding; reversed: boolean }>();
    const followUps = new Set<string>();
    for (const scenario of scenarios) {
        const reversed = commandName(scenario.initiators.competing) !== lead;
        for (const finding of scenario.findings) {
            followUps.add(commandWording(model, finding.edge.target, lang));
            for (const path of finding.paths) {
                if (path.unresolved || directAlternative(finding, path)) continue;
                paths.set(`${finding.id}/${path.id}`, { finding, reversed });
                for (const { target } of path.edges) followUps.add(commandWording(model, target, lang));
            }
        }
    }
    const directions = orders.map(() => ({
        admission: false,
        outcome: false,
        decided: new Set<string>(),
        itemIds: new Set<string>(),
    }));
    for (const { id, question, evidence } of items) {
        for (const { findingId, pathId, order, result } of evidence) {
            const path = paths.get(`${findingId}/${pathId}`);
            if (!path) continue;
            const pathFirst = order === 'pathFirst';
            // Reciprocal findings swap the roles of the two actions, so flip their orders too.
            const direction = directions[pathFirst !== path.reversed ? 0 : 1];
            if (result?.answer) {
                const decision = requesterDecision(model, path.finding, result.answer, lang);
                if (decision) direction.decided.add(decision);
            } else {
                direction[question] = true;
                direction.itemIds.add(id);
            }
        }
    }
    const questions = directions.flatMap(({ admission, outcome, decided, itemIds }, index) => {
        if (!itemIds.size) return [];
        const emitterFirst = index === 1;
        const text = requesterPrompt(
            emitterFirst ? second : first,
            emitterFirst ? first : second,
            lead === source,
            admission,
            outcome,
            emitterFirst,
            lang,
            emitterFirst ? secondActor : firstActor,
            emitterFirst ? firstActor : secondActor,
        );
        const decisions = [...decided].join(lang === 'ja' ? '。' : '. ');
        const prefix = decided.size
            ? lang === 'ja'
                ? `決まっていること（一部の場合を含む） · ${decisions}。残る判断 · `
                : `Already decided in applicable cases · ${decisions}. Still to decide · `
            : '';
        return [{ text: prefix + text, itemIds: [...itemIds].sort() }];
    });
    const obligationQuestions = new Map<string, { text: string; itemIds: string[] }>();
    for (const { id, evidence } of items) {
        for (const obligation of groupObligations(evidence)) {
            const { closable, dischargedBy } = obligation;
            if (dischargedBy) continue;
            const note =
                lang === 'ja'
                    ? '（モデルに記録できません。回答を報告に引用してください）'
                    : ' (cannot be recorded in the model — quote the answer in your report)';
            const text = obligationQuestion(model, obligation, lang) + (closable ? '' : note);
            const entry = obligationQuestions.get(text) ?? { text, itemIds: [] };
            if (!entry.itemIds.includes(id)) entry.itemIds.push(id);
            obligationQuestions.set(text, entry);
        }
    }
    const findings = scenarios.flatMap(({ findings }) => findings);
    const { details } = missingBindings(model, findings, items, lang);
    return {
        topic,
        questions,
        ...(obligationQuestions.size && { obligations: [...obligationQuestions.values()] }),
        followUps: [...followUps].sort(),
        paths: [...new Set(pathNotes(model, scenarios, lang, true))],
        ...(details.length && { details }),
    };
}

function topicQuestions(model: DomainModel, findings: Finding[], items: OpenQuestion[], lang: Lang): string[] {
    const byOrder = new Map<string, { wording: BusinessOrder; admission: boolean; outcome: boolean }>();
    const allOpen = items.every(({ evidence }) => evidence.every(({ result }) => !result?.answer));
    const open = items.filter(({ status }) => status === 'open');
    for (const finding of findings) {
        for (const path of allOpen ? finding.paths.slice(0, 1) : finding.paths) {
            if (path.unresolved || directAlternative(finding, path)) continue;
            for (const order of orders) {
                const pathFirst = order === 'competingFirst';
                const matching = open.filter((item) =>
                    item.evidence.some(
                        ({ findingId, pathId, order: direction, result }) =>
                            findingId === finding.id && pathId === path.id && direction === (pathFirst ? 'pathFirst' : 'emitterFirst') && !result?.answer,
                    ),
                );
                if (!matching.length) continue;
                const emitting = finding.edge.emitter ?? undefined;
                const emitterName = emitting ? commandName(emitting) : finding.edge.event;
                const competingName = commandName(path.initiator);
                const first = pathFirst ? competingName : emitterName;
                const second = pathFirst ? emitterName : competingName;
                const key = JSON.stringify([first, second, ...(first === second ? [order] : [])]);
                const next = describeOrder(model, finding, { competing: path.initiator, emitting }, order, lang);
                const row = byOrder.get(key) ?? { wording: next, admission: false, outcome: false };
                row.admission ||= matching.some(({ question }) => question === 'admission');
                row.outcome ||= matching.some(({ question }) => question === 'outcome');
                for (const reaction of next.followUps) row.wording.followUps.add(reaction);
                for (const [reaction, blockers] of next.blocked) {
                    const merged = row.wording.blocked.get(reaction) ?? new Set<string>();
                    for (const blocker of blockers) merged.add(blocker);
                    row.wording.blocked.set(reaction, merged);
                }
                byOrder.set(key, row);
            }
        }
    }
    return [...byOrder].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, row]) => businessQuestion(row.wording, lang, row.admission, row.outcome));
}

const skippedScenarioText = (reason: string, lang: Lang) => `${lang === 'ja' ? 'シナリオをスキップ' : 'Scenario skipped'} · ${reason}`;

function pathNotes(model: DomainModel, scenarios: Scenario[], lang: Lang, requester = false): string[] {
    const notes = new Set<string>();
    for (const { findings } of scenarios) {
        for (const finding of findings) {
            for (const path of finding.paths) {
                if (requester && (path.unresolved || directAlternative(finding, path))) continue;
                const { kind, initiator, edges, unresolvedReason, reactionEmitter } = path;
                const action = commandWording(model, initiator, lang);
                const note =
                    kind === 'from'
                        ? lang === 'ja'
                            ? `${action}から`
                            : `From ${action}`
                        : lang === 'ja'
                          ? `${action}を直接実行`
                          : `Also reached directly via ${action}`;
                const suffix = edges.map(({ target }) => commandWording(model, target, lang));
                const skip = unresolvedReason ?? (reactionEmitter && 'reason' in reactionEmitter ? reactionEmitter.reason : undefined);
                if (!unresolvedReason) notes.add([note, ...suffix].join(' → '));
                if (!requester && skip) notes.add(skippedScenarioText(skip, lang));
            }
        }
    }
    return [...notes];
}

export function questionSheet(model: DomainModel, report: ReturnType<typeof decisions>, lang: Lang = 'en') {
    const items = report.requesterItems ?? [];
    const askedIds = new Set(items.flatMap(({ questions, obligations }) => [...questions, ...(obligations ?? [])].flatMap(({ itemIds }) => itemIds)));
    const persistentItems = (report.persistent ?? []).filter(({ id }) => !askedIds.has(id));
    const persistent = persistentTopics(
        model,
        report,
        lang,
        persistentItems.filter(({ alternative }) => !alternative),
    );
    const findings = report.questions.flatMap(({ findings }) => findings);
    const missingFacts = [
        ...new Set([
            ...items.flatMap(({ details }) => details ?? []),
            ...missingBindings(
                model,
                findings,
                report.findingGroups.filter(({ alternative }) => alternative),
                lang,
            ).details,
            ...persistent.flatMap(({ orders }) => orders.flatMap(({ missingFacts }) => missingFacts ?? [])),
        ]),
    ];
    const hasBase = report.base !== undefined;
    const directAlternatives = new Map<string, Set<string>>();
    for (const { topic, first, second, alternative, status } of report.findingGroups) {
        if (!alternative || status !== 'open') continue;
        const orders = directAlternatives.get(topic) ?? new Set<string>();
        orders.add(`${quote(displayCommand(first), lang)} → ${quote(displayCommand(second), lang)}`);
        directAlternatives.set(topic, orders);
    }
    const paths = findings.flatMap(({ paths }) => paths);
    const pathNotes = [
        ...[...directAlternatives].map(([topic, orders]) =>
            lang === 'ja'
                ? `${quote(topic, lang)} · 直接実行の順序 ${[...orders].join('、')}。ポリシーだけが実行するなら「reaction command」を宣言してください。`
                : `${topic} · Open direct alternatives: ${[...orders].join(', ')}. If only policies start a command, declare it \`reaction command\`.`,
        ),
        ...new Set(paths.flatMap(({ unresolvedReason }) => unresolvedReason ?? [])),
        ...new Set(
            paths.flatMap(({ reactionEmitter }) => (reactionEmitter && 'reason' in reactionEmitter ? [skippedScenarioText(reactionEmitter.reason, lang)] : [])),
        ),
        ...(report.stormingHints ?? []),
    ];
    const assumptions = report.reactionChanges
        ? report.reactionChanges.map((change) => reactionChangeText(change, lang))
        : report.reactionAssumptions.map((assumption) => reactionAssumptionText(assumption, lang));
    return {
        ...(report.omittedTopics && { omittedTopics: report.omittedTopics }),
        items,
        ...(report.externalReactions && {
            externalReactions: report.externalReactions
                .filter(({ obligation }) => !obligation.dischargedBy)
                .map(({ topic, obligation }) => ({ topic, text: obligationQuestion(model, obligation, lang) })),
        }),
        ...((hasBase || missingFacts.length > 0 || pathNotes.length > 0 || assumptions.length > 0) && {
            developer: {
                missingFacts,
                ...(pathNotes.length > 0 && { pathNotes }),
                ...(assumptions.length > 0 && { reactionAssumptions: assumptions }),
                ...(hasBase && { persistentOpenItems: persistentItems.length }),
            },
        }),
        ...(hasBase && {
            base: report.base,
            bindingChanges: report.bindingChanges,
            persistent,
            review: report.review,
        }),
    };
}

function reviewedQuestions(review: Review, orders: Review['topics'][number]['orders']) {
    const resolve = reviewEvaluations(review);
    return orders.flatMap(({ items }) =>
        items.flatMap(({ question, after }) => (after ? [{ question, status: after.status, evidence: after.evidence.map(resolve) }] : [])),
    );
}

function missingBindings(model: DomainModel, findings: Finding[], groups: Pick<OpenQuestion, 'evidence'>[], lang: Lang) {
    const openPaths = new Set(
        groups.flatMap(({ evidence }) => evidence.flatMap(({ findingId, pathId, result }) => (result?.answer ? [] : [`${findingId}/${pathId}`]))),
    );
    const bindingPaths = new Set<string>();
    const details = new Set<string>();
    for (const finding of findings) {
        for (const path of finding.paths) {
            const key = `${finding.id}/${path.id}`;
            if (!openPaths.has(key)) continue;
            const fact = bindingFact(model, finding, path, lang);
            if (fact) {
                bindingPaths.add(key);
                details.add(fact);
            }
        }
    }
    return { bindingPaths, details: [...details] };
}

function bindingFact(model: DomainModel, { edge }: Finding, { targetRelation: relation }: Path, lang: Lang) {
    if (relation.kind === 'sameInstance') return undefined;
    const subject = wording(elementOf(model, edge.target.aggregate), localName(edge.target.aggregate), lang);
    if (relation.kind === 'possiblyDifferent') {
        const root = wording(elementOf(model, relation.root), localName(relation.root), lang);
        return lang === 'ja'
            ? `同じ${root}でも、後続処理は別々の${subject}に対して行われることがあります。`
            : `The follow-up actions can affect different ${subject} records for the same ${root}.`;
    }
    const event = wording(elementOf(model, edge.event), localName(edge.event), lang);
    return lang === 'ja'
        ? `${event}がどの${subject}に関する出来事か、現在のモデルでは特定できません。`
        : `The model cannot tell which ${subject} the event ${event} concerns.`;
}

function persistentTopics(model: DomainModel, report: ReturnType<typeof decisions>, lang: Lang, persistent = report.persistent ?? []) {
    const groups = new Map<string, FindingGroup[]>();
    const findings = new Map(
        [...report.questions.flatMap(({ findings }) => findings), ...(report.persistentFindings ?? [])].map((finding) => [finding.id, finding]),
    );
    for (const item of persistent) {
        const items = groups.get(item.topic) ?? [];
        items.push(item);
        groups.set(item.topic, items);
    }
    return [...groups]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([id, items]) => ({
            label: topicLabel(model, id, lang),
            orders: orderGroups(items).map(({ first, second, items }) => {
                const relevant = [...new Set(items.flatMap(({ evidence }) => evidence.flatMap(({ findingId }) => findings.get(findingId) ?? [])))];
                const { bindingPaths, details } = missingBindings(model, relevant, items, lang);
                const needsDecision = items.some(({ evidence }) => evidence.some(({ findingId, pathId }) => !bindingPaths.has(`${findingId}/${pathId}`)));
                return {
                    label: `${action(first)} → ${action(second)}`,
                    needsDecision,
                    ...(details.length && { missingFacts: details }),
                };
            }),
        }));

    function action(id: string) {
        const [aggregate, command] = id.split(':');
        return command ? commandWording(model, { aggregate, command }, lang) : wording(elementOf(model, id), localName(id), lang);
    }
}

function markdownQuestion(question: string, indent: string, marker: string): string[] {
    const [first, ...rest] = question.split('\n');
    return [indent + marker + first, ...rest.map((line) => `${indent}${' '.repeat(marker.length)}${line}`)];
}

function reasonText({ kind, name, commands }: TouchReason, lang: Lang): string {
    const qualified = commands?.map((command) => `${name}.${command}`).join(', ');
    if (lang === 'ja') return qualified ? `コマンド ${qualified} を変更` : `${kind === 'policy' ? 'ポリシー' : '集約'} ${name} を変更`;
    if (qualified) return `${commands?.length === 1 ? 'command' : 'commands'} ${qualified} changed`;
    return kind === 'policy' ? `policy ${name} changed` : `another part of aggregate ${name} changed`;
}

function affectedText({ affected, renamedFrom }: Scenario['topic'], lang: Lang): string | undefined {
    if (!affected) return undefined;
    const renames = renamedFrom?.join(', ');
    const reasons = affected.reasons.map((reason) => reasonText(reason, lang));
    if (renames) reasons.unshift(lang === 'ja' ? `既存（${renames} から改名）` : `existing (renamed from ${renames})`);
    const tier = lang === 'ja' ? (affected.tier === 'strong' ? '強' : '弱') : affected.tier;
    return `${lang === 'ja' ? '影響' : 'affected'}: ${tier}${reasons.length ? ` — ${[...new Set(reasons)].join(lang === 'ja' ? '、' : ', ')}` : ''}`;
}

function itemCounts(items: FindingGroup[] = []) {
    const counts = new Map<string, number>();
    for (const { topic } of items) counts.set(topic, (counts.get(topic) ?? 0) + 1);
    return [...counts].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([topic, count]) => ({ topic, count }));
}

function countSection(heading: string, counts: ReturnType<typeof itemCounts>, lang: Lang): string[] {
    if (!counts.length) return [];
    return ['', `## ${heading}`, ...counts.map(({ topic, count }) => `- ${topic} · ${count}${lang === 'ja' ? '件' : count === 1 ? ' item' : ' items'}`)];
}

export function sheetText({ items, base, developer, externalReactions }: ReturnType<typeof questionSheet>, { lang = 'en' }: DecisionOptions): string[] {
    const intro = items.length
        ? lang === 'ja'
            ? 'すべてのトピックを確認してください。'
            : 'Ask every topic below.'
        : base !== undefined
          ? lang === 'ja'
              ? '今回の変更で確認が必要な質問はありません。'
              : 'No open business questions for this change.'
          : lang === 'ja'
            ? '未回答の質問はありません。'
            : 'No open business questions.';
    const scope = {
        introduced: lang === 'ja' ? '新規' : 'new',
        existing: lang === 'ja' ? '今回の変更が影響する既存トピック' : 'existing, affected by this change',
    };
    const steps = lang === 'ja' ? 'まだ完了していない可能性がある後続処理' : 'Follow-up steps that may still be pending';
    const separator = lang === 'ja' ? '、' : ', ';
    const lines = [
        intro,
        ...items.flatMap(({ topic, followUps, questions, obligations }, index) => {
            const marker = `${index + 1}. `;
            const indent = ' '.repeat(marker.length);
            const tag = topic.scope ? ` [${scope[topic.scope]}]` : '';
            return [
                '',
                `${marker}${topic.label}${tag}`,
                `${indent}${steps} · ${followUps.join(separator)}`,
                ...[...questions, ...(obligations ?? [])].flatMap(({ text }, index) =>
                    markdownQuestion(text, indent, obligations?.length ? `${index + 1}. ` : '- '),
                ),
            ];
        }),
    ];
    if (externalReactions?.length) {
        lines.push(
            '',
            lang === 'ja' ? '## 報告に引用する判断' : '## Decisions to quote in your report',
            '',
            ...externalReactions.map(({ text }) => `- ${text}`),
        );
    }
    if (developer) {
        const { missingFacts, pathNotes, reactionAssumptions, persistentOpenItems } = developer;
        lines.push(
            '',
            lang === 'ja' ? '## 開発者向け（依頼者への質問ではありません）' : '## For the developer (not for the requester)',
            '',
            ...[...(reactionAssumptions ?? []), ...(pathNotes ?? []), ...missingFacts].map((fact) => `- ${fact}`),
        );
        if (persistentOpenItems !== undefined) {
            lines.push(
                lang === 'ja'
                    ? `- 今回の変更範囲外に残る未解決項目は${persistentOpenItems}件です。`
                    : `- Persistent open items outside this change: ${persistentOpenItems}.`,
            );
        }
    }
    return lines;
}

function goneText({ question, reason }: NonNullable<ReturnType<typeof decisions>['gone']>[number]): string {
    const { policy, event, aggregate, command, after, file, line } = question;
    const detail = reason === 'rule-level-off' ? 'rule level off' : 'model changed';
    return `Gone (${detail}): ${policy} (when ${event} -> ${aggregate}.${command}, after ${after})  ${file}:${line}`;
}

function findingText(question: Scenario, lang: Lang): string[] {
    const { policy, policyLabel, scenario, after, change, touchedBy, file, line } = question;
    const touchReasons = touchedBy?.map(({ kind, name, commands }) => {
        const detail = commands ? ` (${commands.length === 1 ? 'command' : 'commands'} ${commands.join(', ')})` : '';
        return `${kind === 'policy' ? 'policy' : 'aggregate'} ${name} changed${detail}`;
    });
    const touchDetail = touchReasons?.length ? `: ${touchReasons.join('; ')}` : '';
    const prefix = change ? `[${change}${touchDetail}] ` : '';
    return [
        `    - ${prefix}${quote(policyLabel, lang)} [${policy}]  ${file}:${line}  after ${after}`,
        `      ${scenario}`,
        ...(question.alsoIn ?? []).map((id) => `      also in topic ${id}`),
    ];
}

function evidenceText(groups: FindingGroup[], bindingPaths: ReadonlySet<string>, rules: Map<string, { id: string; label: string; reading: string }>): string[] {
    return groups.flatMap(({ first, second, question, status, alternative, evidence }) => {
        const entries = new Set<string>();
        const reasons = new Map<string, Set<string>>();
        for (const { result, findingId, pathId } of evidence) {
            const answer = result?.answer;
            if (answer) {
                if (answer.rule) rules.set(answer.rule.id, answer.rule);
                entries.add(
                    decisionReading({
                        ...answer,
                        ruleId: answer.rule?.id,
                        reading: answer.rule?.reading === answer.reading ? undefined : answer.reading,
                    }),
                );
            }
            const related = result?.relatedRules ?? [];
            if (result?.openReason && !bindingPaths.has(`${findingId}/${pathId}`)) {
                const repeated = new Set(
                    related.filter(({ kind }) => kind === 'partial').map(({ id, reading, detail }) => `${reading} (rule ${id}); ${detail}.`),
                );
                const reason = result.openReason
                    .split('\n')
                    .filter((line) => !repeated.has(line))
                    .join('\n');
                if (reason) entries.add(reason);
            }
            for (const { id, label, reading, detail } of related) {
                rules.set(id, { id, label, reading });
                const details = reasons.get(id) ?? new Set();
                details.add(detail);
                reasons.set(id, details);
            }
        }
        for (const obligation of groupObligations(evidence)) {
            const { kind, detail, closable, dischargedBy, nearMisses } = obligation;
            if (dischargedBy) rules.set(dischargedBy.id, dischargedBy);
            entries.add(`${kind} · ${dischargedBy ? `discharged by ${dischargedBy.id}` : closable ? 'open' : 'reported'} · ${detail}`);
            for (const rule of nearMisses ?? []) {
                rules.set(rule.id, rule);
                entries.add(`  Near miss ${rule.id} · ${rule.detail}`);
            }
        }
        for (const [id, details] of reasons) {
            entries.add(`Related rule ${id} · ${[...details].join('. ')}${status === 'open' ? ' · question open' : ''}`);
        }
        return [
            `  ${displayCommand(first)} → ${displayCommand(second)} · ${question} · ${status}${alternative ? ' · direct alternative' : ''}`,
            ...[...entries].flatMap((entry) => entry.split('\n').map((line) => `    ${line}`)),
        ];
    });
}

function reactionAssumptionText({ command, policies, paths }: ReactionAssumption, lang: Lang): string {
    const excluded = distinctPathCount(paths);
    return lang === 'ja'
        ? `前提 · ${displayCommand(command)} はリアクションコマンド（ポリシー ${policies.join('、') || 'なし'}、直接実行の経路 ${excluded} 件を除外）`
        : `Reaction assumption · ${displayCommand(command)} · policies ${policies.join(', ') || 'none'} · ${excluded} direct ${excluded === 1 ? 'path' : 'paths'} excluded`;
}

function reactionChangeText({ command, before, after }: ReturnType<typeof assumptionChanges>[number], lang: Lang): string {
    const change = before ? (after ? (lang === 'ja' ? '変更' : 'changed') : lang === 'ja' ? '削除' : 'removed') : lang === 'ja' ? '追加' : 'added';
    const assumption = after ?? before!;
    return `${reactionAssumptionText({ ...assumption, command }, lang)} · ${change}`;
}

export function topicText(model: DomainModel, report: ReturnType<typeof decisions>, { lang = 'en' }: DecisionOptions): string[] {
    const { questions, topicResults, findingGroups, base, gone, topicChanges, bindingChanges, removedItems, review } = report;
    const lines: string[] = [];
    const unresolvedPaths = questions.flatMap(({ findings }) =>
        findings.flatMap(({ id, paths }) => paths.filter(({ unresolved }) => unresolved).map((path) => `${id}/${path.id}`)),
    );
    const current = groupTopics(questions)[0];
    const delta = review?.topics[0];
    const formatter = review && reviewText(review, bindingChanges ?? [], lang);
    const rules = new Map<string, { id: string; label: string; reading: string }>();
    if (current) {
        const { topic, findings } = current;
        const affected = affectedText(topic, lang);
        const evidence = findings.flatMap(({ findings }) => findings);
        const { details, bindingPaths } = missingBindings(model, evidence, findingGroups, lang);
        for (const path of unresolvedPaths) bindingPaths.add(path);
        lines.push(
            `${topic.label} [${topic.id}]${affected ? ` · ${affected}` : ''}`,
            ...(base === undefined ? report.reactionAssumptions.map((assumption) => `  ${reactionAssumptionText(assumption, lang)}`) : []),
            ...(topic.related ?? []).map((id) => `  related: ${id}`),
            ...topicQuestions(model, evidence, findingGroups, lang).flatMap((question, index) => markdownQuestion(question, '  ', `${index + 1}. `)),
            ...pathNotes(model, findings, lang).map((note) => `  ${note}`),
            ...details.map((detail) => `  ${detail}`),
            '  findings:',
            ...findings.flatMap((finding) => findingText(finding, lang)),
            ...evidenceText(findingGroups, bindingPaths, rules),
        );
        const { openItems, answeredItems } = topicResults[0];
        if (base !== undefined) {
            const changed = new Set(report.reactionChanges?.map(({ command }) => command));
            for (const assumption of report.reactionAssumptions) {
                if (!changed.has(assumption.command)) lines.push(`  ${reactionAssumptionText(assumption, lang)}`);
            }
        }
        lines.push(`${openItems} open, ${answeredItems} answered.`);
    } else if (delta) {
        lines.push(`${delta.label} [${delta.id}]`);
    }
    for (const { topic, obligation } of report.externalReactions ?? []) {
        if (!current && !delta && !lines.length) lines.push(topic);
        lines.push(`  ${obligation.kind} · ${obligation.dischargedBy ? `discharged by ${obligation.dischargedBy.id}` : 'reported'} · ${obligation.detail}`);
        for (const rule of obligation.nearMisses ?? []) lines.push(`    Near miss ${rule.id} · ${rule.detail}`);
    }
    if (formatter) {
        lines.push('', `## Changes against ${base}`);
        lines.push(...(report.reactionChanges ?? []).map((change) => reactionChangeText(change, lang)));
        if (delta) {
            const evidence = questions.flatMap(({ findings }) => findings);
            const { bindingPaths } = missingBindings(model, evidence, reviewedQuestions(review, delta.orders), lang);
            for (const path of unresolvedPaths) bindingPaths.add(path);
            lines.push(...formatter.renderTopic(delta, bindingPaths));
        }
        for (const { from, to } of topicChanges ?? []) lines.push(`Topic ID changed: ${from} → ${to}`);
        for (const item of gone ?? []) lines.push(goneText(item));
        lines.push(
            ...countSection(lang === 'ja' ? '解消された項目' : 'Removed open items', itemCounts(removedItems?.filter(({ status }) => status === 'open')), lang),
        );
        for (const { id } of [...review.rules, ...review.ruleChanges]) rules.delete(id);
        lines.push(...formatter.finish());
    }
    if (rules.size) {
        lines.push('', '## Rules', ...[...rules.values()].map(({ id, label, reading }) => `- ${id} “${label}” — ${reading}`));
    }
    return lines;
}

export const emptyDecisions: ReturnType<typeof decisions> = {
    categories: { open: [], reported: [], answered: 0, stated: 0, failing: 0 },
    prunedPaths: [],
    reactionAssumptions: [],
    questions: [],
    findingGroups: [],
    totals: { topics: 0, scenarios: 0, items: 0 },
    topicResults: [],
    unmatchedRules: [],
};

export function decisionSummary(report: ReturnType<typeof decisions>, errors: boolean, lang: Lang = 'en'): string[] {
    const { open, reported, answered, stated, failing } = report.categories;
    const openCount = open.reduce((count, row) => count + row.items, 0);
    const reportedLines = reported.filter((row) => row.kind === 'lines');
    const reportedCount = reportedLines.reduce((count, row) => count + row.lines, 0);
    const assumptionCount = reported.length - reportedLines.length;
    const reportedTotal = reportedCount + assumptionCount;
    const persistent = report.persistent?.length ?? 0;
    const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
    const failNote = failing && !errors ? ` (${failing} fail this check)` : '';
    const total =
        lang === 'ja'
            ? `decisions: 未解決 ${openCount + persistent} 件${failing && !errors ? ` (終了コード 1 の対象 ${failing} 件)` : ''}、報告 ${reportedTotal} 件、回答済み ${answered} 件 (明記済み ${stated} 件)。`
            : `decisions: ${openCount + persistent} open${failNote}, ${reportedTotal} reported, ${answered} answered (${stated} stated).`;
    const lines = [
        total,
        ...open.map(
            ({ topic, items, lines, fail }) =>
                `  open      ${topic}  ${[items && (lang === 'ja' ? `${items} 件` : count(items, 'item')), lines && (lang === 'ja' ? `${lines} 行` : count(lines, 'line'))].filter(Boolean).join(', ')}${fail ? ' [fail]' : ''}`,
        ),
        ...reportedLines.map(({ topic, lines }) => `  reported  ${topic}  ${lang === 'ja' ? `${lines} 行` : count(lines, 'line')}`),
    ];
    if (report.base === undefined && report.reactionAssumptions.length) {
        lines.push(
            lang === 'ja'
                ? `  reported  リアクションコマンド ${report.reactionAssumptions.length} 件（直接実行の経路 ${distinctPathCount(report.prunedPaths)} 件を除外）`
                : `  reported  ${count(report.reactionAssumptions.length, 'reaction command')} relied on (${count(distinctPathCount(report.prunedPaths), 'direct path')} excluded)`,
        );
    }
    if (persistent) lines.push(lang === 'ja' ? `  open      変更範囲外に ${persistent} 件` : `  open      ${count(persistent, 'item')} outside this change`);
    const changed = report.review && decisionReviewSummary(report, report.review);
    if (changed?.lines.length) lines.push('changed:', ...changed.lines);
    const unmatched = report.unmatchedRules.map(({ id }) => id).sort();
    if (unmatched.length) {
        lines.push(`unmatched rules ${unmatched.length} ${compactIds(unmatched)}`, `next: \`dt show ${unmatched[0]}\``);
    }
    const base = report.base === undefined ? '' : ` --base ${report.base}`;
    if (errors) lines.push(lang === 'ja' ? 'next: 先にエラーを修正してください。' : 'next: fix errors first.');
    else if (openCount) {
        const note = reportedCount
            ? lang === 'ja'
                ? ' 報告行の詳細は `dt show <topic>` で確認してください。'
                : ' Quote the reported lines in your final report (`dt show <topic>`).'
            : '';
        const ask = lang === 'ja' ? `next: \`dt ask${base}\` で質問をまとめてください。` : `next: \`dt ask${base}\` for the open decisions.`;
        lines.push(ask + note);
    } else if (reportedCount) {
        lines.push(
            lang === 'ja' ? 'next: `dt show <topic>` で報告行を確認してください。' : 'next: quote the reported lines in your final report (`dt show <topic>`).',
        );
    } else if (changed?.lines.length) {
        const command = changed.topic ? `dt show ${changed.topic}${base}` : `dt check${base} --json`;
        lines.push(`next: \`${command}\``);
    } else if (reported.length) {
        lines.push(lang === 'ja' ? 'next: `dt show <topic>` で報告内容を確認してください。' : 'next: `dt show <topic>` for the reported lines.');
    }
    return lines;
}

function compactIds(ids: string[], limit = 5): string {
    const visible = ids.slice(0, limit).join(', ');
    return ids.length > limit ? `${visible} +${ids.length - limit} more` : visible;
}

function decisionReviewSummary(report: ReturnType<typeof decisions>, review: Review) {
    const lines: string[] = [];
    const add = (unit: string, ids: Iterable<string>, limit?: number) => {
        const sorted = [...new Set(ids)].sort();
        if (sorted.length) lines.push(`  ${sorted.length} ${unit}${sorted.length === 1 ? '' : 's'}  ${compactIds(sorted, limit)}`);
    };
    const resolve = reviewEvaluations(review);
    const assumptions = report.reactionChanges?.length ?? 0;
    if (assumptions) lines.push(`  ${assumptions} reaction assumption${assumptions === 1 ? '' : 's'} changed`);
    const flips = review.topics.flatMap(({ id, orders }) =>
        orders.flatMap(({ items }) =>
            items.flatMap(({ before, after }) => {
                if (!before || !after) return [];
                if (before.status === 'answered' && after.status === 'open') return [id];
                const previous = new Map(before.evidence.map(resolve).map((entry) => [evidenceKey(entry), entry.result?.answer?.decision]));
                const changed = after.evidence.map(resolve).some((entry) => {
                    const earlier = previous.get(evidenceKey(entry));
                    const current = entry.result?.answer?.decision;
                    return earlier && current && earlier !== current;
                });
                return changed ? [id] : [];
            }),
        ),
    );
    add('decision flip', flips);
    const topics = [
        ...report.questions.map(({ topic }) => topic.id),
        ...review.topics.map(({ id }) => id),
        ...(report.gone ?? []).map(({ question }) => question.topic.id),
    ].sort();
    add('topic', topics);
    add(
        'topic ID',
        (report.topicChanges ?? []).map(({ from, to }) => `${from} → ${to}`),
        2, // each rename displays two IDs
    );
    add(
        'rule',
        review.ruleChanges.map(({ id }) => id),
    );
    add(
        'binding',
        (report.bindingChanges ?? []).map(({ id }) => id),
    );
    return { lines, topic: topics[0] };
}
