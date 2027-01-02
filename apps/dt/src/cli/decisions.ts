import {
    allFieldsOf,
    askDeliveryFailures,
    deliveryGroup,
    commandId,
    previewCovers,
    type DeliveryPreview,
    type WindowPreview,
    commandsOf,
    elementOf,
    orderIdentityContext,
    policiesRunning,
    policyQuestions,
    questionAnswers,
    questionIdentity,
    questionOccurrences,
    questionPayloadScope,
    ruleMentionsTopic,
    tupleSet,
    type QuestionOccurrences,
    type RequesterObligation,
    stableQuestionId,
    type DomainModel,
    type DomainAnalysis,
    type Obligation,
    type PolicyQuestion,
    type UndecidedRuleChange,
} from '@domaintrail/modeling';
import { dependencyCommandName as displayCommand } from '@domaintrail/generation';
import type { StormingAnalysis } from '@domaintrail/storming';
import { ruleLevel, ruleOpenPolicy, type ResolvedConfig } from '../config/config.js';
import {
    decisionRow,
    directAlternative,
    evidenceAnswered,
    evidenceKey,
    groupObligations,
    modelFindingGroups,
    topicFindings,
    type FindingGroup,
} from './question-items.js';
import type { EarlierSheetRow, QuestionAnnotation, PreviewRow, SheetRow } from './question-ledger.js';
import { deliveryEffects, quoteAnswerNote, timingQuestion } from './question-preview-text.js';
import { bindingChangeText, bindingStatusText, compareBindings } from './question-bindings.js';
import { compareQuestions, questionKey, type ReportQuestion, type TouchReason } from './question-baseline.js';
import { compareDependencies, dependencyCatalog, dependencyChangeText, type DependencyChange } from './dependencies.js';
import { compactEvidence, compareRequesterDecisions, compareReview, obligationChanges, refusalChanges } from './question-review.js';
import { changedDeferrals, deferralBasis, deferralKey, deferralMatches, undecidedDeclarations, undecidedTopic, type Deferral } from './question-deferrals.js';
import { sameWordingChanges, wordingKey, type RecordedWording, type SameWording } from './question-wording-match.js';
import { predicateWording, proseName } from './question-wording.js';
import { currentRuleText, openRuleQuestions } from './show.js';

type QuestionModel = Parameters<typeof compareQuestions>[0] & {
    diagnostics?: readonly { severity: string; elementId?: string }[];
    stormings?: StormingAnalysis;
    policyDeliveries?: DomainAnalysis['policyDeliveries'];
    undecidedRuleChanges?: readonly UndecidedRuleChange[];
};
export interface DecisionOptions {
    ask?: boolean;
    base?: string;
    topic?: string;
    lang?: 'ja' | 'en';
    onlyOpen?: boolean;
    revisit?: boolean;
}

type CommandRef = PolicyQuestion['initiator'];
type Topic = PolicyQuestion['topics'][number];
type Finding = PolicyQuestion['findings'][number];
type Path = Finding['paths'][number];
type ImmediateHint = { identity: string; itemId: string; topic: string; text: string };
type DeclarationAudit = ReturnType<typeof auditDeclarations>;
type BindingReadiness = { policy: string; relation: Path['targetRelation']['kind']; text: string };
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
const identifier = (name: string, lang: Lang): string => (lang === 'ja' ? quote(name, lang) : name);
const shortId = (name: string): string => name.split(/[:.]/).at(-1)!;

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
    return emittedBy
        .map((emitter) => `${commandWording(model, emitter, lang)} [${identifier(commandName(emitter), lang)}]`)
        .join(lang === 'ja' ? '、または' : ' or ');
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
    const transitions = [
        ...new Set(
            pairs.map(({ from, to }) => (lang === 'ja' ? `${state(from)}から${state(to)}へ` : `from ${state(from)} to ${state(to)} [${from} -> ${to}]`)),
        ),
    ];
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
            lang === 'ja'
                ? `${competing}が${wording(target, aggregate, lang)}を${transitions.join('、または')}移します。${eventLabel}の発生前、または発生後から${delivered}の実行前までに移った場合、同じ対象で後続処理を実行できません。${emitters ? `発行元: ${emitters}。` : '発行元のモデル定義がありません。'}`
                : `${competing} [${aggregate}.${after}${issuers}] moves ${wording(target, aggregate, lang)} ${transitions.join(' or ')} before ${eventLabel} [${event}] is emitted, or between the event and the delivery of ${delivery}, which can then no longer run on that instance. ` +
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

function assumptionChanges(
    previousModel: DomainModel,
    currentModel: DomainModel,
    previous: ReactionAssumption[],
    current: ReactionAssumption[],
    previousRoutes: ReviewPath[],
    currentRoutes: ReviewPath[],
    scopedCommands?: ReadonlySet<string>,
) {
    const comparablePaths = (assumptions: ReactionAssumption[], otherRoutes: ReviewPath[]) => {
        const directRoutes = new Set(
            otherRoutes.flatMap(({ finding, path }) => (path.kind === 'direct' && !path.unresolved ? [`${finding.id}/${path.id}`] : [])),
        );
        return new Map(assumptions.map(({ command, paths }) => [command, paths.filter(({ findingId, pathId }) => directRoutes.has(`${findingId}/${pathId}`))]));
    };
    const previousPaths = comparablePaths(previous, currentRoutes);
    const currentPaths = comparablePaths(current, previousRoutes);
    const marked = (model: DomainModel): string[] =>
        model.elements.flatMap((element) =>
            commandsOf(element)
                .filter(({ reaction }) => reaction)
                .map(({ id }) => id),
        );
    return [...new Set([...marked(previousModel), ...marked(currentModel)])].sort().flatMap((command) => {
        if (scopedCommands && !scopedCommands.has(command)) return [];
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
        if (!before && !after) return [];
        if (before && after && JSON.stringify(before.policies) === JSON.stringify(after.policies)) return [];
        return [{ command, before, after }];
    });
}

function reviewCommands(paths: Iterable<ReviewPath>) {
    return [...paths].flatMap(({ finding, path }) => [
        finding.competing.id,
        path.initiator.id,
        ...(finding.prunedPaths?.map(({ command }) => command) ?? []),
        ...[finding.edge, ...path.edges].flatMap(({ emitter, target }) => (emitter ? [emitter.id, target.id] : [target.id])),
    ]);
}

function policyNarrowing(previous: QuestionModel, current: QuestionModel) {
    const before = new Map(previous.policyDeliveries?.map((delivery) => [delivery.policy, delivery]));
    return (current.policyDeliveries ?? [])
        .flatMap(({ policy, event, target, family, live, lost, rules }) => {
            const earlier = before.get(policy);
            if (!live || !earlier?.live || earlier.event !== event || earlier.target !== target || earlier.family !== family) return [];
            const rows = [...lost]
                .filter(([key]) => earlier.available.has(key))
                .map(([, row]) => row)
                .sort();
            return rows.length ? [{ policy, event, target, rows, rules }] : [];
        })
        .sort((a, b) => a.policy.localeCompare(b.policy));
}

export function decisions(
    current: QuestionModel,
    options: DecisionOptions,
    baseline?: QuestionModel & { rules?: ResolvedConfig['rules'] },
    rules?: ResolvedConfig['rules'],
    requester?: RequesterEvaluation,
) {
    const enabledBy = (levels: ResolvedConfig['rules'] | undefined) => (id: string) => !levels || ruleLevel(levels, id.split('.', 1)[0]) !== 'off';
    const enabled = enabledBy(rules);
    const currentOmitted = new Set<string>();
    const previousOmitted = new Set<string>();
    const lang = options.lang ?? 'en';
    const all = visibleQuestions(current, enabled, currentOmitted, lang);
    const answers = (model: QuestionModel, occurrences?: QuestionOccurrences) =>
        questionAnswers(
            model.model,
            model.sourceModel,
            new Set(model.diagnostics?.flatMap(({ severity, elementId }) => (severity === 'error' && elementId ? [elementId] : []))),
            occurrences,
        );
    const coverage = answers(current, requester?.current);
    const currentItems = modelFindingGroups(all, coverage, !!baseline);
    const previous = baseline && visibleQuestions(baseline, enabledBy(baseline.rules ?? rules), previousOmitted, lang);
    const omittedIds = [...new Set([...currentOmitted, ...previousOmitted])].sort();
    const previousCoverage = baseline && answers(baseline, requester?.previous);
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
        compareReview(current.model, baseline.model, coverage, previousCoverage, all, currentItems, previousItems, comparison, !!requester);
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
    const reviewPaths = (paths: ReviewDiff['beforePaths'] | undefined) =>
        options.topic === undefined
            ? [...(paths?.values() ?? [])].flatMap((entries) => [...entries.values()])
            : [...(paths?.get(options.topic)?.values() ?? [])];
    const previousRoutes = reviewPaths(reviewDiff?.beforePaths);
    const currentRoutes = reviewPaths(reviewDiff?.afterPaths);
    const selectedCommands = options.topic === undefined ? undefined : new Set([...reviewCommands(previousRoutes), ...reviewCommands(currentRoutes)]);
    const reactionChanges =
        baseline &&
        previous &&
        assumptionChanges(baseline.model, current.model, allAssumptions(previous), allAssumptions(all), previousRoutes, currentRoutes, selectedCommands);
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
    const visibleExternal = (entries: ReturnType<Coverage['externalReactions']>, enabled: (id: string) => boolean) =>
        entries.filter(
            ({ topic, event, obligation }) =>
                (options.topic === undefined || options.topic === topic) && (enabled(event) || enabled(obligation.subject.aggregate)),
        );
    const currentExternal = visibleExternal(coverage.externalReactions(), enabled);
    const previousExternal =
        baseline && previousCoverage ? visibleExternal(previousCoverage.externalReactions(), enabledBy(baseline.rules ?? rules)) : undefined;
    const externalChanges = previousExternal ? externalObligationChanges(previousExternal, currentExternal) : [];
    const externalReactions =
        baseline && options.topic === undefined
            ? currentExternal.filter(({ topic, policy, obligation }) =>
                  externalChanges.some((change) => change.topic === topic && change.policy === policy && change.after === obligation),
              )
            : currentExternal;
    const dependencies =
        baseline &&
        compareDependencies(dependencyCatalog(baseline, baseline.rules?.dependencies), dependencyCatalog(current, rules?.dependencies), selectedCommands);
    const changes = baseline &&
        reviewDiff && [
            ...orderedReviewChanges(current, baseline, reviewDiff, reactionChanges ?? [], externalChanges, selectedCommands, options.topic),
            ...(dependencies ?? []),
        ];
    const review =
        baseline && reviewDiff && bindingChanges && changes && buildReview(baseline.model, topics, reviewDiff, bindingChanges, changes, lang, options.topic);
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
            : groups.map((group) => ({
                  ...group,
                  evidence: group.evidence.map(({ review, ...entry }) => ({
                      ...entry,
                      review: review && {
                          region: review.region,
                          immediate: review.immediate,
                          rules: review.rules.map(({ rule, result }) => ({ rule, result })),
                      },
                      row: entry.result || review ? decisionRow({ first: group.first, second: group.second }, group.question, entry.result) : undefined,
                  })),
              }));
    const declarations = options.ask || options.topic !== undefined ? undecidedDeclarations(current.model) : [];
    const affectedRuleQuestions =
        baseline && !options.ask ? new Set(current.undecidedRuleChanges?.flatMap(({ id, kind }) => (kind === 'removed' ? [] : [id]))) : undefined;
    const undecidedRules =
        options.topic === undefined
            ? openRuleQuestions(current.model).map((question) => {
                  const outsideChange = affectedRuleQuestions !== undefined && !affectedRuleQuestions.has(question.id);
                  return {
                      ...question,
                      fail: !outsideChange && !!rules && ruleOpenPolicy(rules, question.target.split('.', 1)[0]) === 'fail',
                      ...(outsideChange && { outsideChange: true as const }),
                  };
              })
            : [];
    if (requester) {
        const { current: occurrences, previous: prior } = requester;
        if (reviewDiff && previousItems && bindingChanges) {
            requester.audit = auditDeclarations(
                current,
                currentItems,
                previousItems,
                reviewDiff,
                reactionChanges ?? [],
                bindingChanges,
                requester,
                lang,
                options.topic,
            );
        }
        const scope = options.topic === undefined && comparison ? comparison.affectedEvidence : undefined;
        const withObligations = (group: FindingGroup, evidence: Evidence[], source = occurrences) => ({
            ...group,
            evidence,
            obligations: evidence.flatMap((entry) => source.obligations(entry.result?.obligations).filter(({ obligation }) => !obligation.dischargedBy)),
        });
        const sheetItems = allGroups.flatMap((group) => {
            if (options.topic !== undefined && group.topic !== options.topic) return [];
            const before = reviewDiff?.beforePaths.get(group.topic);
            const after = reviewDiff?.afterPaths.get(group.topic);
            const evidenceValue = (entry: Evidence, source: QuestionOccurrences, paths?: typeof before) => {
                const { findingId, pathId, order, result } = entry;
                const route = paths?.get(`${findingId}/${pathId}`);
                const answer = result?.answer;
                return JSON.stringify([
                    route && orderIdentityContext(route.finding, route.path, order),
                    answer && [answer.decision, answer.basis, answer.rule?.clause ?? null, answer.reach?.slice().sort() ?? []],
                    tupleSet(source.residual(result).map(({ shape }) => shape)),
                    tupleSet(
                        source
                            .obligations(result?.obligations)
                            .map(({ identity, obligation }) => [identity, obligation.closable, obligation.dischargedBy?.clause ?? null]),
                    ),
                ]);
            };
            const previousValues = new Set((previousItems?.get(group.id)?.evidence ?? []).map((entry) => evidenceValue(entry, prior, before)));
            const allowed = scope?.get(group.id);
            const evidence = scope
                ? group.evidence.filter((entry) => allowed?.has(evidenceKey(entry)) || !previousValues.has(evidenceValue(entry, occurrences, after)))
                : group.evidence;
            if (!evidence.length) return [];
            return [withObligations(group, evidence)];
        });
        const sheetTopics = new Set(sheetItems.map(({ topic }) => topic));
        const extra = all.flatMap((question) =>
            question.topics.flatMap((topic) =>
                selected && !selected.has(topic.id) && sheetTopics.has(topic.id)
                    ? [describeScenario(current.model, question, topic, lang, { related: related.get(topic.id), review: { scope: 'existing' } })]
                    : [],
            ),
        );
        requester.items = groupTopics([...questions, ...extra]).flatMap(({ topic, findings }) => {
            const items = sheetItems.filter((item) => item.topic === topic.id);
            if (!items.length) return [];
            const item = requesterTopic(current.model, topic, findings, items, lang, current.stormings?.commandIssuance.actors, requester);
            return item.questions.length || item.obligations?.length || item.deliveryPreviews?.length ? [item] : [];
        });
        if (declarations.length) {
            const changed = baseline ? changedDeferrals(declarations, baseline.model) : new Set<string>();
            const keysOf = (identities: Iterable<string>) => new Set([...identities].flatMap((identity) => deferralKey(identity)?.key ?? []));
            const earlier = keysOf(requester.asked ?? []);
            const matchingTopics = new Set(declarations.map(({ undecided }) => undecidedTopic(undecided)));
            const fullGroups = (groups: Iterable<FindingGroup>, source: QuestionOccurrences) =>
                [...groups].filter(({ topic }) => matchingTopics.has(topic)).map((group) => withObligations(group, group.evidence, source));
            const fullTopics = (
                model: QuestionModel,
                allQuestions: PolicyQuestion[],
                groups: ReturnType<typeof fullGroups>,
                evaluation: RequesterEvaluation,
                reviewFor: (id: string) => TopicReview | undefined,
            ) =>
                groupTopics(
                    allQuestions.flatMap((question) =>
                        question.topics
                            .filter(({ id }) => matchingTopics.has(id))
                            .map((topic) => describeScenario(model.model, question, topic, lang, { review: reviewFor(topic.id) })),
                    ),
                ).flatMap(({ topic, findings }) => {
                    const items = groups.filter((item) => item.topic === topic.id);
                    return items.length ? [requesterTopic(model.model, topic, findings, items, lang, model.stormings?.commandIssuance.actors, evaluation)] : [];
                });
            const fullRequester = requesterEvaluation();
            fullRequester.current = occurrences;
            fullRequester.audit = requester.audit;
            const completeGroups = comparison ? fullGroups(allGroups, occurrences) : [];
            const fullItems = comparison ? fullTopics(current, all, completeGroups, fullRequester, (id) => reviews.get(id) ?? { scope: 'existing' }) : [];
            const baseRequester = requesterEvaluation();
            baseRequester.current = prior;
            const baseKeys = keysOf(
                baseline && previous && previousItems
                    ? fullTopics(baseline, previous, fullGroups(previousItems.values(), prior), baseRequester, () => undefined).flatMap(requesterIdentities)
                    : [],
            );
            const currentRows = new Set(requester.items.flatMap(requesterIdentities));
            const fullRows = new Set([...currentRows, ...fullItems.flatMap(requesterIdentities)]);
            const matched = new Set<string>();
            const neverShown = new Set<string>();
            const created = new Map<string, Set<string>>();
            const held = new Map<string, Deferral>();
            const unshown = new Set<string>();
            for (const identity of fullRows) {
                if (requester.reopenedRows.has(identity) || fullRequester.reopenedRows.has(identity)) continue;
                const row = deferralKey(identity);
                if (!row) continue;
                for (const declaration of declarations) {
                    if (!deferralMatches(declaration, row.selection)) continue;
                    matched.add(declaration.id);
                    const isChanged = changed.has(declaration.id);
                    if (baseline && !isChanged && !baseKeys.has(row.key)) {
                        const names = created.get(identity) ?? new Set<string>();
                        names.add(declaration.name);
                        created.set(identity, names);
                        unshown.add(identity);
                    } else if (isChanged && !earlier.has(row.key)) {
                        neverShown.add(declaration.name);
                        unshown.add(identity);
                    } else if (!held.has(identity)) held.set(identity, deferralBasis(declaration));
                }
            }

            if (options.revisit) {
                const include = (identity: string) => held.has(identity) && !currentRows.has(identity);
                const items = new Map(requester.items.map((item) => [item.topic.id, item]));
                for (const item of fullItems) {
                    if (!requesterIdentities(item).some(include)) continue;
                    const selected = selectRequesterItem(item, (identity) => currentRows.has(identity) || include(identity), fullRequester.orderWording);
                    if (selected) {
                        const scoped = items.get(item.topic.id);
                        // The wider evidence can supply a preview that supersedes a scoped fallback preview.
                        // Keep both rows when the fallback was already on the change sheet.
                        const previews = new Map(selected.deliveryPreviews?.map((row) => [row.identity, row]));
                        for (const row of scoped?.deliveryPreviews ?? []) if (!previews.has(row.identity)) previews.set(row.identity, row);
                        items.set(item.topic.id, {
                            ...selected,
                            topic: scoped?.topic ?? selected.topic,
                            ...(previews.size && { deliveryPreviews: [...previews.values()] }),
                        });
                        for (const { identities } of selected.questions) {
                            const wording = fullRequester.orderWording.get(identities[0]);
                            if (wording) requester.orderWording.set(identities[0], wording);
                            for (const identity of identities) {
                                const residual = fullRequester.residualWording.get(identity);
                                if (residual) requester.residualWording.set(identity, residual);
                            }
                        }
                    }
                }
                requester.items = [...items.values()];
                sheetItems.push(...completeGroups.map((group) => ({ ...group, obligations: group.obligations.filter(({ identity }) => include(identity)) })));
            }
            requester.deferrals = {
                held,
                needsPrompt: options.revisit ? new Set([...unshown, ...held.keys()]) : unshown,
                revisit: !!options.revisit,
                changed: declarations.filter(({ id }) => changed.has(id)).map(deferralBasis),
                stale: declarations.filter(({ id }) => !matched.has(id)).map(({ name }) => name),
                neverShown: [...neverShown],
                created,
                failingTopics: [],
            };
        }
        const externalOpen = (entries: typeof currentExternal, source: QuestionOccurrences) =>
            entries.flatMap(({ topic, obligation }) => (obligation.dischargedBy ? [] : source.obligations([obligation]).map((entry) => ({ topic, ...entry }))));
        const priorExternalIds = new Set(externalOpen(previousExternal ?? [], prior).map(({ identity }) => identity));
        requester.external = externalOpen(currentExternal, occurrences).filter(
            ({ identity, obligation }) =>
                options.topic !== undefined || !priorExternalIds.has(identity) || externalReactions.some((entry) => entry.obligation === obligation),
        );
        requester.obligations = [...sheetItems.flatMap(({ topic, obligations }) => obligations.map((entry) => ({ topic, ...entry }))), ...requester.external];
        if (review && reviewDiff && previousItems) {
            const changes = compareRequesterDecisions(currentItems, previousItems, reviewDiff, options.topic);
            requester.review = [...new Map(requesterDecisionChanges(current.model, review, changes, lang).map((row) => [row.identity, row])).values()];
        }
    }
    const openByTopic = new Map<string, { topic: string; items: number; lines: number; fail: boolean }>();
    const openLines: { topic: string; itemId: string; obligation: Obligation }[] = [];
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
    if (requester?.deferrals) requester.deferrals.failingTopics = [...failTopics];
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
        const openObligations = obligations.filter(({ closable }) => closable);
        const lines = openObligations.length;
        if (options.onlyOpen) {
            for (const obligation of openObligations) openLines.push({ topic: item.topic, itemId: item.id, obligation });
        }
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
        failing: open.reduce((count, row) => count + (row.fail ? row.items : 0), undecidedRules.filter(({ fail }) => fail).length),
    };
    const selectedBindings =
        options.topic === undefined ? bindingChanges : bindingChanges?.filter(({ id }) => review?.topics.some(({ bindingIds }) => bindingIds.includes(id)));
    const removedItems = comparison?.removedItems.filter(({ topic }) => options.topic === undefined || topic === options.topic) ?? [];
    return {
        categories,
        ...(undecidedRules.length && { undecidedRules }),
        ...(options.topic !== undefined &&
            declarations.some(({ undecided }) => undecidedTopic(undecided) === options.topic) && {
                undecided: declarations.filter(({ undecided }) => undecidedTopic(undecided) === options.topic),
            }),
        ...(options.onlyOpen && { openLines }),
        prunedPaths: pruned,
        reactionAssumptions: assumptions,
        ...(reactionChanges && { reactionChanges }),
        ...(baseline && options.topic === undefined && { policyNarrowing: policyNarrowing(baseline, current) }),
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
            items: groups.length + undecidedRules.length,
        },
        topicResults,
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
type Coverage = ReturnType<typeof questionAnswers>;

function externalObligationChanges(before: ReturnType<Coverage['externalReactions']>, after: ReturnType<Coverage['externalReactions']>) {
    const topics = new Map([...before, ...after].map(({ topic, policy }) => [JSON.stringify([topic, policy]), { topic, policy }]));
    return [...topics.values()].flatMap(({ topic, policy }) => {
        const obligations = (entries: typeof before) =>
            entries.filter((entry) => entry.topic === topic && entry.policy === policy).map(({ obligation }) => obligation);
        return obligationChanges(obligations(before), obligations(after)).map((change) => ({ ...change, topic, policy }));
    });
}

function orderedReviewChanges(
    current: QuestionModel,
    baseline: QuestionModel,
    diff: ReviewDiff,
    reactions: ReturnType<typeof assumptionChanges>,
    external: ReturnType<typeof externalObligationChanges>,
    selectedCommands?: ReadonlySet<string>,
    selectedTopic?: string,
) {
    const relevant = ({ topic }: { topic: string }) => selectedTopic === undefined || topic === selectedTopic;
    const entries = diff.changes.filter(relevant);
    const refusals = refusalChanges(current, baseline, diff.ruleChanges).filter(
        (entry) =>
            !selectedCommands ||
            (entry.kind === 'refusalIdentity' ? entry.commands.some((command) => selectedCommands.has(command)) : selectedCommands.has(entry.command)),
    );
    const stormingErrors = (analysis: QuestionModel) => analysis.stormings?.commandIssuance.reactionConflicts ?? [];
    const diagnosticKey = ({ command, issuer, diagnostic }: ReturnType<typeof stormingErrors>[number]) =>
        JSON.stringify([diagnostic.elementId, command, issuer]);
    const oldErrors = new Set(stormingErrors(baseline).map(diagnosticKey));
    const storming = stormingErrors(current).flatMap((entry) => {
        const {
            command,
            diagnostic: { elementId, message },
        } = entry;
        if (oldErrors.has(diagnosticKey(entry)) || (selectedCommands && !selectedCommands.has(command))) return [];
        return [{ kind: 'stormingConflict' as const, command, elementId, message }];
    });
    return [
        ...entries.filter((entry) => entry.kind === 'decision' && entry.before !== 'open'),
        ...entries.filter((entry) => entry.kind === 'decision' && entry.before === 'open'),
        ...refusals,
        ...entries.filter((entry) => entry.kind === 'obligation'),
        ...external,
        ...reactions.map((entry) => ({ kind: 'reactionMarker' as const, ...entry })),
        ...diff.unresolved.filter(relevant),
        ...storming,
        ...entries.filter((entry) => entry.kind === 'coverage'),
    ];
}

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

function auditDeclarations(
    { model, sourceModel }: QuestionModel,
    current: ReadonlyMap<string, FindingGroup>,
    previous: ReadonlyMap<string, FindingGroup>,
    review: ReviewDiff,
    reactions: ReturnType<typeof assumptionChanges>,
    bindings: BindingChanges,
    requester: { current: QuestionOccurrences; previous: QuestionOccurrences; asked?: ReadonlySet<string>; reopenedRows: Map<string, string[]> },
    lang: Lang,
    selected?: string,
) {
    const editedRules = new Map<string, { change: string; label: string }>(
        review.ruleChanges
            .filter(({ after, fields }) => after && fields.some((field) => field !== 'label'))
            .map(({ id, change, after }) => [id, { change, label: after!.label }]),
    );
    const ruleName = (id: string) => {
        const name = `${id} (${onOneLine(editedRules.get(id)!.label)})`;
        return lang === 'ja' ? quote(name, lang) : name;
    };
    const reopenText = (id: string) => {
        const added = editedRules.get(id)?.change === 'added';
        return lang === 'ja'
            ? `この条件は、別の質問のためにこの変更で${added ? '追加' : '変更'}したルール${ruleName(id)}に由来します。依頼者の回答に「${id}」の根拠がなければルールを見直し、根拠があれば残りの条件を尋ねてください。`
            : `Condition comes from rule ${ruleName(id)}, ${added ? 'added' : 'changed'} in this change for another question. If no requester answer asked for ${id}, revisit ${id}; otherwise ask the remaining condition.`;
    };
    const relevantRules = new Map<string, Set<string>>();
    const reopened = new Map<string, string[]>();
    for (const item of current.values()) {
        if (selected && selected !== item.topic) continue;
        let relevant = relevantRules.get(item.topic);
        if (!relevant) {
            relevant = new Set([...editedRules.keys()].filter((id) => sourceModel && ruleMentionsTopic(sourceModel, id, item.topic)));
            relevantRules.set(item.topic, relevant);
        }
        const notesFor = (ids: string[]) => [...new Set(ids)].filter((id) => editedRules.has(id) && !relevant.has(id)).map(reopenText);
        for (const entry of item.evidence) {
            if (!entry.result?.answer) {
                const residual = requester.current.residual(entry.result);
                const immediateOnly = new Set(residual.filter((part) => part.immediateOnly).map(({ rule }) => rule.id));
                const rules = [
                    ...residual.filter((part) => !part.immediateOnly).map(({ rule }) => rule.id),
                    ...(entry.result?.relatedRules ?? []).flatMap(({ id, kind }) =>
                        (kind === 'partial' || kind === 'contradiction' || kind === 'unknownTerm') && !immediateOnly.has(id) ? [id] : [],
                    ),
                ];
                const notes = notesFor(rules);
                if (notes.length) reopened.set(JSON.stringify([item.id, evidenceKey(entry)]), notes);
            }
            for (const { identity, obligation, originatingRules } of requester.current.obligations(entry.result?.obligations)) {
                if (obligation.dischargedBy) continue;
                const notes = notesFor([...(originatingRules ?? [])]);
                if (notes.length) requester.reopenedRows.set(identity, [...new Set([...(requester.reopenedRows.get(identity) ?? []), ...notes])]);
            }
        }
    }
    const closedItems = new Map<string, { rule: boolean; items: Map<string, string> }>();
    for (const item of previous.values()) {
        const next = current.get(item.id);
        if (item.status !== 'open' || next?.status === 'open' || (selected && selected !== item.topic)) continue;
        const causes = new Map<string, boolean>();
        const before = review.beforePaths.get(item.topic);
        const after = review.afterPaths.get(item.topic);
        for (const entry of item.evidence.filter((entry) => !evidenceAnswered(entry))) {
            const key = `${entry.findingId}/${entry.pathId}`;
            const path = before?.get(key);
            if (!path) continue;
            const context = orderIdentityContext(path.finding, path.path, entry.order);
            const residual = requester.previous.residual(entry.result).filter(({ immediateOnly }) => !immediateOnly);
            const identities = [
                ...(!entry.result?.answer
                    ? [questionIdentity(item.question, context, undefined, residual.length ? tupleSet(residual.map(({ shape }) => shape)) : undefined)]
                    : []),
                ...requester.previous
                    .obligations(entry.result?.obligations)
                    .filter(({ obligation }) => obligation.closable && !obligation.dischargedBy)
                    .map(({ identity }) => identity),
            ];
            if (identities.length && identities.every((id) => requester.asked?.has(id))) continue;
            const pair = review.requesterPairs?.get(item.id)?.find(({ prior }) => prior === entry);
            const result = pair?.entry.result;
            const nextPath = pair ? after?.get(`${pair.entry.findingId}/${pair.entry.pathId}`) : after?.get(key);
            const rules = [result?.answer?.rule?.id, ...(result?.obligations?.map(({ dischargedBy }) => dischargedBy?.id) ?? [])];
            for (const id of rules) if (id && editedRules.has(id)) causes.set(`${lang === 'ja' ? 'ルール' : 'rule '}${ruleName(id)}`, true);
            const markers = reactions.filter(({ before, after }) => !before && after?.paths.some(({ findingId, pathId }) => `${findingId}/${pathId}` === key));
            for (const { command } of markers) causes.set(lang === 'ja' ? quote(`reaction command ${command}`, lang) : `reaction command ${command}`, false);
            const bindingValue = ({ finding, path }: ReviewPath) =>
                JSON.stringify([[finding.edge, ...path.edges].map(({ policy, binding }) => [policy, binding]), path.targetRelation]);
            if (nextPath ? bindingValue(path) !== bindingValue(nextPath) : !markers.length) {
                const ids = new Set([...bindingIdsFor(path, bindings), ...(nextPath ? bindingIdsFor(nextPath, bindings) : [])]);
                for (const binding of bindings.filter(({ id }) => ids.has(id))) {
                    const { before, after } = binding;
                    // Policy summaries also change when an underlying role or reference changes.
                    if (before?.kind === 'policy' && after?.kind === 'policy' && JSON.stringify(before.selection) === JSON.stringify(after.selection)) continue;
                    causes.set(bindingChangeText(binding, lang), false);
                }
            }
        }
        if (causes.size) {
            const order = [item.first, item.second].map((id) => requesterCommand(model, id, lang)).join(' → ');
            for (const [declaration, rule] of causes) {
                const group = closedItems.get(declaration) ?? { rule, items: new Map<string, string>() };
                group.items.set(item.id, `${order} (${questionLabel(item.question, lang)})`);
                closedItems.set(declaration, group);
            }
        }
    }
    const closed = [...closedItems].map(([declaration, { rule, items }]) => {
        const orders = [...new Set(items.values())].join(lang === 'ja' ? '、' : ', ');
        const basis = rule
            ? lang === 'ja'
                ? '依頼者の回答'
                : 'requester answer'
            : lang === 'ja'
              ? 'コード、タスクの記述、依頼者の回答'
              : 'code, task text or requester answer';
        return {
            declaration,
            itemIds: [...items.keys()],
            text:
                lang === 'ja'
                    ? `${declaration}で解決: ${orders}。根拠（${basis}）を確認するか、変更を戻してください。`
                    : `Closed by ${declaration} — confirm the basis (${basis}) or revert. Items closed: ${orders}.`,
        };
    });
    return { reopened, closed };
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
    changes: (ReturnType<typeof orderedReviewChanges>[number] | DependencyChange)[],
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
    const evaluations = new Map<string, { id: string; row: ReturnType<typeof decisionRow> } & Pick<ReturnType<typeof compactEvidence>, 'result' | 'review'>>();
    const evidenceFor = (group: FindingGroup | undefined, phase: keyof typeof routes) =>
        group && {
            status: group.status,
            evidence: group.evidence.map((entry) => {
                const references = [entry.result?.answer?.rule, ...(entry.result?.relatedRules ?? []), ...(entry.review?.rules.map(({ rule }) => rule) ?? [])];
                for (const rule of references) {
                    if (rule && !changedRules.has(rule.id)) rules.set(rule.id, { id: rule.id, clause: rule.clause, label: rule.label, reading: rule.reading });
                }
                const { result: compact, review, ...reference } = compactEvidence(entry, false);
                const paths = phase === 'before' ? diff.beforePaths : diff.afterPaths;
                const path = paths.get(group.topic)?.get(`${reference.findingId}/${reference.pathId}`)?.path;
                // An unknown target is already recorded on the path and explained in the binding notes.
                const result =
                    path?.targetRelation.kind === 'unknown' &&
                    compact?.testCredit === 'none' &&
                    !compact.answer &&
                    !entry.result?.obligations?.length &&
                    !compact.relatedRules?.length
                        ? undefined
                        : compact;
                if (!result && !review) return { ...reference, evaluationId: undefined };
                const row = decisionRow({ first: group.first, second: group.second }, group.question, entry.result);
                const evaluationId = stableQuestionId([row, result, review]);
                evaluations.set(evaluationId, { id: evaluationId, row, result, review });
                return { ...reference, evaluationId };
            }),
        };

    const changedTopics = new Set(changes.flatMap((change) => ('topic' in change ? [change.topic] : [])));
    const topicIds = new Set([...diff.topics.keys(), ...diff.beforePaths.keys(), ...diff.afterPaths.keys(), ...changedTopics]);
    const reviewTopics = [...topicIds]
        .sort((a, b) => a.localeCompare(b))
        .flatMap((id) => {
            if (selectedTopic !== undefined && id !== selectedTopic) return [];
            const topic = diff.topics.get(id);
            const available = [...(diff.beforePaths.get(id)?.values() ?? []), ...(diff.afterPaths.get(id)?.values() ?? [])];
            const bindingIds = [...new Set(available.flatMap((entry) => bindingIdsFor(entry, bindingChanges)))].sort();
            if (!topic && !bindingIds.length && !changedTopics.has(id)) return [];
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
                            return { ...item, first, second, before: evidenceFor(before, 'before'), after: evidenceFor(after, 'after') };
                        }),
                    ).map(({ first, second, items }) => ({
                        first,
                        second,
                        items: items.map(({ first: _first, second: _second, ...item }) => item),
                    })),
                },
            ];
        });
    const changedRuleIds = changes.flatMap((change) => {
        if (change.kind === 'refusalIdentity') return change.renamedTo ? [change.rule, change.renamedTo] : [change.rule];
        if (change.kind === 'refusalReplacement') return [change.before, change.after];
        if (change.kind === 'dependency') return [(change.change === 'removed' ? change.before : change.after).rule];
        return change.kind === 'refusalCatalog' ? [change.rule] : [];
    });
    const relevantRules = new Set([...changedRuleIds, ...reviewTopics.flatMap(({ ruleIds }) => ruleIds)]);
    return {
        changes,
        ruleChanges: diff.ruleChanges.filter(({ id }) => selectedTopic === undefined || relevantRules.has(id)),
        rules: [...rules.values()].sort((a, b) => a.id.localeCompare(b.id)),
        topics: reviewTopics,
        edges: [...edges.values()],
        evaluations: [...evaluations.values()],
        routes: { before: [...routes.before.values()], after: [...routes.after.values()] },
    };
}

type Review = ReturnType<typeof buildReview>;

function ruleChangeText({ id, change, before, after, fields, clauses }: Review['ruleChanges'][number], lang: Lang): string[] {
    if (lang === 'ja') {
        const names = { label: '表示名', participants: '参加者', form: '節の種類', body: '条件式' };
        const details = (phase: string, rule: NonNullable<typeof before>) => [
            `    ${phase} ${quote(rule.label, lang)}${rule.unmatched ? '（対応する検出項目なし）' : ''}`,
            `      参加者 ${rule.participants
                .map(
                    ({ name, aggregate, reference, optional, unique }) =>
                        `${quote(`${name} · ${aggregate}${reference ? ` · ${reference}` : ''}`, lang)}${optional ? '（省略可）' : ''}${unique ? '（一意）' : ''}`,
                )
                .join('、')}`,
        ];
        return [
            `  ルール ${quote(id, lang)} · ${changeLabel(change, lang)}${fields.length ? `（${fields.map((field) => names[field]).join('、')}）` : ''}`,
            ...(before ? details('基準', before) : []),
            ...(after ? details('現在', after) : []),
            ...clauses.flatMap(({ form, change, before, after }) => [
                `    ${clauseLabel(form, lang)}節 · ${changeLabel(change, lang)}`,
                ...(before ? [`      基準 ${quote(onOneLine(before.source), lang)}`] : []),
                ...(after ? [`      現在 ${quote(onOneLine(after.source), lang)}`] : []),
            ]),
        ];
    }
    const details = (phase: string, rule: NonNullable<typeof before>) => [
        `    ${phase} “${rule.label}” — ${rule.reading}${rule.unmatched ? ' (no matching finding)' : ''}`,
        `      Participants ${rule.participants.map(({ name, aggregate, reference, optional, unique }) => `${name} ${aggregate}${reference ? ` by ${reference}` : ''}${optional ? ' optional' : ''}${unique ? ' unique' : ''}`).join(', ')}`,
    ];
    return [
        `  Rule ${id} · ${change === 'matchingChanged' ? 'matching changed' : change}${change === 'changed' ? ` (${fields.join(', ')})` : ''}`,
        ...(before ? details('Base', before) : []),
        ...(after ? details('Current', after) : []),
        ...clauses.flatMap(({ form, change, before, after }) => [
            `    Clause ${form} · ${change}`,
            ...(before ? [`      Base ${onOneLine(before.source)} · ${before.reading}`] : []),
            ...(after ? [`      Current ${onOneLine(after.source)} · ${after.reading}`] : []),
        ]),
    ];
}

const clauseLabel = (form: string, lang: Lang) =>
    lang === 'en' ? form : (({ never: '禁止', allow: '許可', settled: '確定結果' } as Record<string, string>)[form] ?? form);

function routeText({ bindings }: Pick<ReturnType<typeof routeChange>, 'bindings'>, lang: Lang): string[] {
    return bindings.map(({ policy, event, emitter, target, binding: { route, status } }) => {
        const equality = route
            ? ` · ${target.slice(0, target.lastIndexOf('.'))}.${route.targetField} = ${event}.${route.eventField}${route.emitterField && emitter ? ` = ${emitter.slice(0, emitter.lastIndexOf('.'))}.${route.emitterField}` : ''}${route.unique ? (lang === 'ja' ? '（対象は1件）' : ' (to one)') : ''}`
            : '';
        return lang === 'ja'
            ? `${quote(policy, lang)} → ${quote(target, lang)} · ${bindingStatusText(status, lang)}${equality ? quote(equality, lang) : ''}`
            : `${policy} → ${target} · ${status}${equality}`;
    });
}

function decisionReading(
    answer: Pick<NonNullable<NonNullable<Evidence['result']>['answer']>, 'decision' | 'assurance' | 'witness' | 'basis' | 'unknownTerms' | 'reach'> & {
        ruleId?: string;
        reading?: string;
    },
    lang: Lang,
) {
    const { ruleId, reading } = answer;
    if (lang === 'ja') {
        const basis = answer.basis === 'evaluated' ? '静的に評価' : 'ルールに明記';
        const unknown = answer.unknownTerms?.map((term) => quote(term, lang)).join('、');
        const reach = answer.reach?.map((state) => quote(state, lang)).join('、');
        return `${decisionLabel(answer.decision, lang)}${ruleId ? ` · ルール ${quote(ruleId, lang)}` : ''}（${basis}、テスト未実施${answer.witness ? '、実行例なし' : ''}）${unknown ? ` · 未評価の条件 ${unknown}` : ''}${reach ? ` · 到達可能な状態 ${reach}` : ''}`;
    }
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

function obligationStatus({ closable, dischargedBy }: Obligation, lang: Lang) {
    return lang === 'ja'
        ? dischargedBy
            ? `ルール${quote(dischargedBy.id, lang)}で解決`
            : closable
              ? '未解決'
              : '報告対象'
        : dischargedBy
          ? `discharged by ${dischargedBy.id}`
          : closable
            ? 'open'
            : 'reported';
}

function obligationText(line: Obligation, lang: Lang, compact = false) {
    const { kind, detail, subject } = line;
    const name =
        lang === 'en'
            ? kind
            : {
                  equalValue: '値が変わらない場合',
                  commitTime: '確定時点',
                  skippedEffect: '実行を省いた場合',
                  repeatedEffect: '繰り返し実行時',
                  lostReaction: '後続処理の拒否',
              }[kind];
    const subjects = [subject.aggregate, ...(subject.fields ?? []), ...(subject.events ?? []), ...(subject.commands ?? [])];
    const description = lang === 'ja' ? subjects.map((name) => quote(name, lang)).join('、') : compact ? subjects.map(shortId).join(', ') : detail;
    return `${name} · ${obligationStatus(line, lang)} · ${description}`;
}

function relatedRuleText({ id, kind, detail, term }: { id: string; kind: string; detail: string; term?: string }, lang: Lang) {
    if (lang === 'en') return `Related rule ${id} · ${detail}`;
    const reason = (
        {
            contradiction: '到達可能な実行結果と矛盾',
            restatement: '既存の動作と同じ',
            unknownTerm: '静的に評価できない条件',
            partial: '一部のケースにのみ適用',
            siblingExclusion: '関連する状態の組み合わせを一部除外',
            evaluationLimit: '静的評価の上限を超過',
            noProjection: '対象の状態や変更を絞り込めません',
        } as Record<string, string>
    )[kind];
    return `関連ルール ${quote(id, lang)} · ${reason}${term ? ` ${quote(term, lang)}` : ''}`;
}

function openReasonText(reason: string, lang: Lang) {
    if (lang === 'en') return reason;
    if (reason.includes('はリアクションコマンド')) return reason;
    if (reason.startsWith('The model cannot identify which')) return 'この実行順序では、イベントの対象となるレコードを特定できません。';
    if (reason.includes('both-succeeded')) return '両方の操作が成功する条件を確定できません。';
    return 'モデルからこの順序での判断を確定できません。';
}

function decisionText(
    { status, evidence }: ReviewResult,
    resolve: ReturnType<typeof reviewEvaluations>,
    lang: Lang,
    bindingPaths?: ReadonlySet<string>,
): string {
    const details = new Set<string>();
    const related = new Set<string>();
    const immediate = new Set<string>();
    const region = new Set<string>();
    for (const { findingId, pathId, result, review, row } of evidence.map(resolve)) {
        if (result?.answer && row?.basis && row.decision !== 'open') {
            details.add(
                decisionReading(
                    {
                        ...result.answer,
                        decision: row.decision,
                        basis: row.basis,
                        unknownTerms: row.guard,
                        reading: row.requiredEffect ?? result.answer.reading,
                    },
                    lang,
                ),
            );
        }
        for (const line of row?.obligations ?? []) details.add(obligationText(line, lang));
        if (result?.openReason && !bindingPaths?.has(`${findingId}/${pathId}`)) details.add(onOneLine(openReasonText(result.openReason, lang)));
        const addReasons = (candidate: typeof result) => {
            for (const reason of candidate?.relatedRules ?? []) related.add(relatedRuleText(reason, lang));
        };
        addReasons(result);
        for (const { ruleId, result: candidate } of review?.rules ?? []) {
            if (candidate?.answer && ruleId === result?.answer?.ruleId) continue;
            if (candidate?.answer) details.add(decisionReading(candidate.answer, lang));
            else if (candidate?.relatedRules?.length) addReasons(candidate);
            else related.add(lang === 'ja' ? `関連ルール ${quote(ruleId, lang)} · 静的評価による判断なし` : `Related rule ${ruleId} · no static credit`);
        }
        if (review?.immediate?.length) immediate.add(review.immediate.join(', '));
        if (review?.region?.length) region.add(review.region.join(', '));
    }
    return (
        [
            ...(status === 'open' ? [decisionLabel('open', lang)] : []),
            ...details,
            ...(immediate.size
                ? [
                      `${lang === 'ja' ? '直後の状態' : 'Immediate states'} · ${[...immediate].map((state) => (lang === 'ja' ? quote(state, lang) : state)).join(' / ')}`,
                  ]
                : []),
            ...(region.size
                ? [
                      `${lang === 'ja' ? '到達可能な状態' : 'Reachable states'} · ${[...region].map((state) => (lang === 'ja' ? quote(state, lang) : state)).join(' / ')}`,
                  ]
                : []),
            ...related,
        ].join(' · ') || (lang === 'ja' ? '回答済み' : status)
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
        routeText(
            {
                bindings: edgeIds.map((id) => edges.get(id)!),
            },
            lang,
        );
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
                routes.add(
                    `  ${lang === 'ja' ? '経路の参照関係' : 'Route equality'} · ${changeLabel(change, lang)} · ${gone.join(' / ') || '—'} → ${added.join(' / ') || '—'}`,
                );
            } else if (previous && current && previous.targetRelation.kind !== current.targetRelation.kind) {
                const relation = (kind: Path['targetRelation']['kind']) =>
                    lang === 'en'
                        ? kind
                        : {
                              sameInstance: '同じレコード',
                              possiblyDifferent: '異なる可能性があるレコード',
                              unknown: '対象不明',
                          }[kind];
                routes.add(
                    `  ${lang === 'ja' ? '対象の関係' : 'Target relation'} · ${relation(previous.targetRelation.kind)} → ${relation(current.targetRelation.kind)}`,
                );
            }
        }
        const references = bindingIds.filter((id) => printed.has(id));
        const bindings = bindingIds
            .filter((id) => !printed.has(id))
            .map((id) => {
                printed.add(id);
                return `  ${lang === 'ja' ? '紐付け' : 'Binding'} · ${bindingChangeText(changes.get(id)!, lang)}`;
            });
        const routeChangesText = [...routes].filter((line) => {
            if (renderedRoutes.has(line)) return false;
            renderedRoutes.add(line);
            return true;
        });
        return [
            ...(ruleIds.length ? [`  ${lang === 'ja' ? 'ルール' : 'Rules'} · ${ruleIds.map((id) => identifier(id, lang)).join(', ')}`] : []),
            ...bindings,
            ...(references.length ? [`  ${lang === 'ja' ? '紐付け' : 'Bindings'} · ${references.map((id) => identifier(id, lang)).join(', ')}`] : []),
            ...routeChangesText,
            ...orders.flatMap(({ first, second, items }) => {
                const details = items.map(({ question, change, before, after }) => {
                    const previous = before && decisionText(before, resolve, lang);
                    const current = after && decisionText(after, resolve, lang, bindingPaths);
                    const timing = timingText(question === 'admission' ? 'attempt' : 'afterFollowUps', lang);
                    return `${questionLabel(question, lang)}${change ? ` (${changeLabel(change, lang)})` : ''} · ${timing} · ${previous && previous !== current ? `${lang === 'ja' ? '基準' : 'Base'} ${previous} → ` : ''}${current ?? changeLabel('removed', lang)}`;
                });
                return details.length
                    ? [`  ${identifier(displayCommand(first), lang)} → ${identifier(displayCommand(second), lang)} · ${details.join(' | ')}`]
                    : [];
            }),
        ];
    };
    return {
        renderTopic,
        finish: () => {
            const ungrouped = bindingChanges.filter(({ id }) => !printed.has(id));
            return [
                ...(ungrouped.length
                    ? ['', lang === 'ja' ? '## 紐付けの変更' : '## Binding changes', ...ungrouped.map((change) => `- ${bindingChangeText(change, lang)}`)]
                    : []),
                ...(review.ruleChanges.length || review.rules.length
                    ? [
                          '',
                          lang === 'ja' ? '## ルール' : '## Rules',
                          ...review.ruleChanges.flatMap((change) => ruleChangeText(change, lang)),
                          ...review.rules.map(
                              ({ id, label, reading }) => `- ${identifier(id, lang)} ${quote(label, lang)}${lang === 'en' ? ` — ${reading}` : ''}`,
                          ),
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
    timing?: string,
): string {
    if (timing && !admission) return lang === 'ja' ? `${first}の後の${second}では、${timing}` : `After ${first}, ${timing[0].toLowerCase()}${timing.slice(1)}`;
    const text = basicRequesterPrompt(first, second, repeat, admission, outcome && !timing, emitterFirst, lang, firstActor, secondActor);
    return timing ? `${text}\n${timing}` : text;
}

function basicRequesterPrompt(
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
        if (lang === 'ja') return `${condition ? `${condition}の` : ''}条件を満たす場合は${decision === 'acceptedWhen' ? '受け付ける' : '拒否する'}`;
        return `${decision === 'acceptedWhen' ? 'the second action is accepted' : 'the second action is refused'} ${condition ? `when ${condition} applies` : 'under certain conditions'}`;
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

function obligationQuestion(model: DomainModel, obligation: Obligation, lang: Lang, requester = false): string {
    const { kind, subject } = obligation;
    const commands = (subject.commands ?? []).map((id) => {
        const [aggregate, command] = id.split(':');
        return commandWording(model, { aggregate, command }, lang);
    });
    const aggregate = elementOf(model, subject.aggregate);
    const fields = (subject.fields ?? []).map((name) => {
        if (aggregate?.kind !== 'aggregate') return quote(requester ? proseName(name) : name, lang);
        if (!requester)
            return wording(
                aggregate.fields.find((field) => field.name === name),
                name,
                lang,
            );
        const owner = [aggregate, ...aggregate.states, ...aggregate.kinds].find(({ fields }) => fields.some((field) => field.name === name));
        const field = owner?.fields.find((field) => field.name === name);
        if (field?.label) return quote(onOneLine(field.label), lang);
        if (lang === 'ja' && owner?.label && field?.type.kind === 'primitive' && field.type.name === 'Timestamp') {
            return `${quote(onOneLine(owner.label), lang)}の時刻`;
        }
        return quote(proseName(name), lang);
    });
    const events = (subject.events ?? []).map((name) => {
        const event = elementOf(model, name);
        return requester ? quote(onOneLine(event?.label || proseName(localName(name))), lang) : wording(event, localName(name), lang);
    });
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

export function requesterEvaluation(
    asked?: ReadonlySet<string>,
    recordedPreviews: readonly PreviewRow[] = [],
    wholeQuestions: ReadonlyMap<string, EarlierSheetRow> = new Map(),
    wordings: ReadonlyMap<string, RecordedWording> = new Map(),
) {
    return {
        asked,
        recordedPreviews,
        wholeQuestions,
        wordings,
        deferrals: undefined as
            | {
                  held: ReadonlyMap<string, Deferral>;
                  needsPrompt: ReadonlySet<string>;
                  revisit: boolean;
                  changed: Deferral[];
                  stale: string[];
                  neverShown: string[];
                  created: ReadonlyMap<string, ReadonlySet<string>>;
                  failingTopics: string[];
              }
            | undefined,
        residualWording: new Map<string, { condition: string; order: string }>(),
        orderWording: new Map<string, (identities: string[]) => string>(),
        bindingFacts: [] as BindingReadiness[],
        immediateHints: new Map<string, ImmediateHint>(),
        audit: undefined as DeclarationAudit | undefined,
        reopenedRows: new Map<string, string[]>(),
        current: questionOccurrences(),
        previous: questionOccurrences(),
        items: [] as ReturnType<typeof requesterTopic>[],
        external: [] as (RequesterObligation & { topic: string })[],
        obligations: [] as (RequesterObligation & { topic: string })[],
        review: [] as ReturnType<typeof requesterDecisionChanges>,
    };
}

type RequesterEvaluation = ReturnType<typeof requesterEvaluation>;

function requesterCommand(model: DomainModel, id: string, lang: Lang) {
    const [aggregate, command] = id.split(':');
    const entry = elementOf(model, aggregate);
    const item = command && entry?.kind === 'aggregate' ? entry.commands.find(({ name }) => name === command) : entry;
    return quote(onOneLine(item?.label || proseName(shortId(id))), lang);
}

function requesterRoute(model: DomainModel, path: NonNullable<RequesterObligation['context']['path']>, lang: Lang) {
    return [...path.map(([, event]) => event), ...(path.length ? [path.at(-1)![2]] : [])].map((id) => requesterCommand(model, id, lang)).join(' → ');
}

function requesterObligationText(model: DomainModel, row: RequesterObligation, lang: Lang) {
    const { obligation, context, ruleLabel, enteredState, transitions } = row;
    const state = (aggregate: string, name: string) => {
        const entry = elementOf(model, aggregate);
        const state = entry?.kind === 'aggregate' ? entry.states.find((state) => state.name === name) : undefined;
        return onOneLine(state?.label || proseName(name));
    };
    const cases =
        transitions?.flatMap(([command, , from, to]) =>
            from && to && from !== to ? [`${state(command.split(':')[0], from)} → ${state(command.split(':')[0], to)}`] : [],
        ) ?? [];
    const details = [
        ...new Set([
            ...(ruleLabel ? [quote(onOneLine(ruleLabel), lang)] : []),
            ...(enteredState ? [state(obligation.subject.aggregate, enteredState)] : []),
            ...cases,
            ...(!context.path?.length && row.deliveries ? [requesterRoute(model, row.deliveries, lang)] : []),
        ]),
    ];
    const lostEvent = row.deliveryEffect?.events.some(({ subscribers }) => subscribers.length);
    const note = lostEvent || (!obligation.closable && context.path?.length) ? quoteAnswerNote(lang) : '';
    const relation = obligation.kind === 'commitTime' && row.predicate ? predicateWording(model, row.predicate, lang) : undefined;
    const distinct = [...details, ...(relation ? [relation] : [])];
    return `${obligationQuestion(model, obligation, lang, true)}${distinct.length ? ` [${distinct.join(' · ')}]` : ''}${note}`;
}

function deliveryObligationText(model: DomainModel, preview: DeliveryPreview, lang: Lang) {
    const local = preview.coverage.causes.includes('local');
    const cause =
        lang === 'ja'
            ? local
                ? '処理自体の実行条件を満たさない場合'
                : 'ルールにより実行が拒否される場合'
            : local
              ? 'When the step’s own conditions fail'
              : 'When a rule refuses the step';
    return `${cause} · ${deliveryEffects(model, preview, (id) => requesterCommand(model, id, lang), lang)}`;
}

function failureInstructions(lang: Lang) {
    return lang === 'ja'
        ? '後続処理の失敗には共通の対応を教えてください。処理自体の条件を満たさない場合と、ルールで拒否される場合で対応が異なるなら、その違いも教えてください。'
        : 'For follow-up failures, give a common answer and say what differs when the step’s own conditions fail or a rule refuses it.';
}

function failureQuestion(lang: Lang) {
    return lang === 'ja' ? '後続処理が実行されない場合、どうすべきですか？' : 'If a follow-up step does not run, what should happen?';
}

function deliveryCaseGuide(lang: Lang) {
    return lang === 'ja'
        ? '先頭の状態はすでに到達した状態です。末尾の順序は処理が行われる順番です。'
        : 'A leading status is the status already reached. Steps listed at the end are in the order they happen.';
}

function deliveryLabel({ delivery: [policy, , command] }: DeliveryPreview, label: (id: string) => string) {
    return `${label(policy)} → ${label(command)}`;
}

const deliveryOrderLabel = (order: number, lang: Lang) => (lang === 'ja' ? `順序 ${order}` : `Order ${order}`);

function deliveryCase(model: DomainModel, { context, delivery }: DeliveryPreview, lang: Lang, topicOrders?: readonly string[], showRoute = true) {
    const { first, second, path, cases } = context;
    if (!cases) return '';
    const label = (id: string) => requesterCommand(model, id, lang);
    const competing = cases[2];
    const via = [...new Set((path ?? []).filter(([policy]) => policy !== delivery[0]).map(([, , command]) => label(command)))];
    const sameOrder = topicOrders?.includes(first) && topicOrders.includes(second);
    const orderNumber = (first === second ? cases[0] === 'pathFirst' : first === topicOrders?.[0]) ? 1 : 2;
    const order = sameOrder ? deliveryOrderLabel(orderNumber, lang) : `${label(first)} → ${label(second)}`;
    const route = showRoute && via.length ? ` · ${via.join(' → ')}` : '';
    const target = !via.length && ![first, second, delivery[2]].includes(competing) ? ` · ${label(competing)}` : '';
    return `${order}${route}${target}`;
}

function stateWording(model: DomainModel, aggregate: string, state?: string) {
    const owner = elementOf(model, aggregate);
    return state && owner?.kind === 'aggregate'
        ? label(
              owner.states.find(({ name }) => name === state),
              state,
          )
        : state;
}

function requesterTopic(
    model: DomainModel,
    topic: Scenario['topic'],
    scenarios: Scenario[],
    items: (FindingGroup & { obligations?: RequesterObligation[] })[],
    lang: Lang,
    actors?: ReadonlyMap<string, string>,
    requester?: {
        current: QuestionOccurrences;
        bindingFacts: BindingReadiness[];
        immediateHints: Map<string, ImmediateHint>;
        audit?: DeclarationAudit;
        reopenedRows: Map<string, string[]>;
        residualWording: Map<string, { condition: string; order: string }>;
        orderWording: Map<string, (identities: string[]) => string>;
    },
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
    const paths = new Map<string, { finding: Finding; path: Path; reversed: boolean }>();
    const followUps = new Set<string>();
    for (const scenario of scenarios) {
        const reversed = commandName(scenario.initiators.competing) !== lead;
        for (const finding of scenario.findings) {
            followUps.add(commandWording(model, finding.edge.target, lang));
            for (const path of finding.paths) {
                if (path.unresolved || directAlternative(finding, path)) continue;
                paths.set(`${finding.id}/${path.id}`, { finding, path, reversed });
                for (const { target } of path.edges) followUps.add(commandWording(model, target, lang));
            }
        }
    }
    const candidates = new Map<string, DeliveryPreview>();
    let hasImmediateHint = false;
    const newPrompt = () => ({
        admission: false,
        outcome: false,
        itemIds: new Set<string>(),
        identities: new Set<string>(),
        residuals: new Set<string>(),
        windows: new Map<string, WindowPreview>(),
    });
    const directions = orders.map(() => ({
        decided: new Set<string>(),
        prompt: newPrompt(),
    }));
    for (const { id, question, evidence } of items) {
        for (const { findingId, pathId, order, result } of evidence) {
            const path = paths.get(`${findingId}/${pathId}`);
            if (!path) continue;
            // Reciprocal findings swap the roles of the two actions, so flip their orders too.
            const direction = directions[(order === 'pathFirst') !== path.reversed ? 0 : 1];
            const previews = requester?.current.previews(findingId, pathId, order);
            for (const preview of previews?.deliveries ?? []) candidates.set(preview.identity, preview);
            if (!evidenceAnswered({ findingId, pathId, order, result })) {
                if (previews?.window && (question === 'outcome' || previews.window.downstream.length)) {
                    direction.prompt.windows.set(previews.window.identity, previews.window);
                    direction.prompt.itemIds.add(id);
                }
            }
            if (result?.answer) {
                const decision = requesterDecision(model, path.finding, result.answer, lang);
                if (decision) direction.decided.add(decision);
                continue;
            }
            const residual = requester?.current.residual(result) ?? [];
            const context = orderIdentityContext(path.finding, path.path, order);
            const reopens = requester?.audit?.reopened.get(JSON.stringify([id, evidenceKey({ findingId, pathId, order })]));
            for (const entry of residual.filter(({ immediate }) => immediate)) {
                const identity = questionIdentity(question, context, undefined, tupleSet(residual.map(({ shape }) => shape)));
                const guard = predicateWording(model, entry.predicate, lang);
                const changes = entry.guardChanges.map(({ command, aggregate, from, to }) => {
                    const owner = elementOf(model, aggregate);
                    const action = requesterCommand(model, command, lang);
                    return from && to && from !== to
                        ? `${action} (${label(owner, aggregate)} ${stateWording(model, aggregate, from)} → ${stateWording(model, aggregate, to)})`
                        : action;
                });
                const steps = [...new Set(changes)].join(lang === 'ja' ? '、' : ', ');
                const rule = quote(`${entry.rule.id} (${onOneLine(entry.rule.label)})`, lang);
                const text =
                    lang === 'ja'
                        ? `ルール${rule}の条件「${guard}」は、${steps || '後続処理'}の実行後に成立しない場合があります。依頼者の回答がその場合も含むなら、条件を広げてください。それ以外は未解決のまま報告してください。`
                        : `Rule ${entry.rule.id} (${onOneLine(entry.rule.label)}): its guard “${guard}” can stop holding after ${steps || 'later steps run'}. If the requester's answer covers that case, widen the guard. Otherwise leave it open and report it.`;
                hasImmediateHint = true;
                requester?.immediateHints.set(JSON.stringify([identity, entry.rule.id]), {
                    identity,
                    itemId: id,
                    topic: topic.id,
                    text,
                });
            }
            const remaining = residual.filter(({ immediateOnly }) => !immediateOnly);
            if (residual.length && !remaining.length) continue;
            const identity =
                requester && questionIdentity(question, context, undefined, remaining.length ? tupleSet(remaining.map(({ shape }) => shape)) : undefined);
            const { prompt } = direction;
            prompt[question] = true;
            prompt.itemIds.add(id);
            if (identity) {
                prompt.identities.add(identity);
                if (reopens) requester?.reopenedRows.set(identity, [...new Set([...(requester.reopenedRows.get(identity) ?? []), ...reopens])]);
            }
            const conditionsToDecide = remaining.map(({ predicate, missingBinding, uncoveredCases }) => {
                const cases = uncoveredCases?.flatMap((entries) => {
                    const condition = entries.flatMap(({ aggregate, state, absent }) => {
                        const name = wording(elementOf(model, aggregate), aggregate, lang);
                        if (absent) return [lang === 'ja' ? `${name}が存在しない` : `${name} is absent`];
                        return state
                            ? [
                                  lang === 'ja'
                                      ? `${name}が${stateWording(model, aggregate, state)}である`
                                      : `${name} is ${stateWording(model, aggregate, state)}`,
                              ]
                            : [];
                    });
                    return condition.length ? [condition.join(lang === 'ja' ? 'かつ' : ' and ')] : [];
                });
                if (cases?.length) return [...new Set(cases)].join(lang === 'ja' ? '、または' : ' or ');
                const conditions = [predicateWording(model, predicate, lang)];
                if (missingBinding) conditions.push(lang === 'ja' ? '関連するレコードを特定できない場合' : 'when a related record cannot be identified');
                return conditions.join(lang === 'ja' ? '、' : ', ');
            });
            if (identity && conditionsToDecide.length) {
                const action = (id: string) => requesterCommand(model, id, lang);
                const order = `${action(context.first)} → ${action(context.second)}`;
                requester?.residualWording.set(identity, { condition: conditionsToDecide.join(' / '), order });
            }
            for (const condition of conditionsToDecide) prompt.residuals.add(condition);
        }
    }
    const relations = new Map<string, Map<string, RequesterObligation>>();
    for (const { obligations } of items) {
        for (const row of obligations ?? []) {
            if (!row.windowRelation?.scope || !row.predicate) continue;
            const group = relations.get(row.windowRelation?.scope) ?? new Map<string, RequesterObligation>();
            group.set(row.identity, row);
            relations.set(row.windowRelation?.scope, group);
        }
    }
    const questions = directions.flatMap(({ decided, prompt: { admission, outcome, itemIds, identities, residuals, windows } }, index) => {
        if (!admission && !outcome && !windows.size) return [];
        const emitterFirst = index === 1;
        const decisions = [...decided].join(lang === 'ja' ? '。' : '. ');
        const prefix = decisions
            ? lang === 'ja'
                ? `決まっていること（一部の場合を含む） · ${decisions}。残る判断 · `
                : `Already decided in applicable cases · ${decisions}. Still to decide · `
            : '';
        const secondStep = emitterFirst ? first : second;
        const folded = new Map<string, string>();
        const previews = [...windows.values()];
        for (const { coverage } of previews) {
            for (const [identity, row] of relations.get(coverage.scope) ?? []) folded.set(identity, requesterObligationText(model, row, lang));
        }
        const timing = previews.length ? timingQuestion(model, secondStep, previews, (id) => requesterCommand(model, id, lang), lang) : undefined;
        const formatOrder = (askAdmission: boolean, askOutcome: boolean, conditions: Iterable<string>, window?: string) => {
            const text = requesterPrompt(
                emitterFirst ? second : first,
                emitterFirst ? first : second,
                lead === source,
                askAdmission,
                askOutcome,
                emitterFirst,
                lang,
                emitterFirst ? secondActor : firstActor,
                emitterFirst ? firstActor : secondActor,
                window,
            );
            const remaining = [...new Set(conditions)].join(' / ');
            const residual = remaining ? ` [${lang === 'ja' ? '未解決の条件' : 'Remaining conditions'} · ${remaining}]` : '';
            const [opening, ...parts] = text.split('\n');
            return [prefix + opening + residual, ...parts].join('\n');
        };
        const rendered = formatOrder(admission, outcome, residuals, timing);
        const promptIdentities = [...identities, ...windows.keys()].sort();
        if (requester && promptIdentities.length) {
            requester.orderWording.set(promptIdentities[0], (selected) =>
                formatOrder(
                    selected.some((identity) => identity.startsWith('dtq/1|admission|')),
                    selected.some((identity) => identity.startsWith('dtq/1|outcome|')),
                    selected.flatMap((identity) => requester.residualWording.get(identity)?.condition ?? []),
                    selected.some((identity) => windows.has(identity)) ? timing : undefined,
                ),
            );
        }
        const relationQuestions = [...folded].map(([identity, text]) => ({ identity, text }));
        return [
            {
                text: rendered,
                itemIds: [...itemIds].sort(),
                identities: promptIdentities,
                ...(previews.length && { previews }),
                ...(relationQuestions.length && { relationQuestions }),
            },
        ];
    });
    const obligationQuestions = new Map<string, { text: string; itemIds: string[]; identity: string; delivery?: string }>();
    for (const { id, obligations } of items) {
        for (const row of obligations ?? []) {
            const { identity, deliveryEffect: preview } = row;
            const entry = obligationQuestions.get(identity) ?? {
                identity,
                text: requesterObligationText(model, row, lang),
                itemIds: [],
                ...(preview && { delivery: preview.coverage.scope }),
            };
            if (preview && ![...candidates.values()].some((candidate) => previewCovers(candidate.coverage, preview.coverage))) {
                const failure = askDeliveryFailures(preview);
                candidates.set(failure.identity, failure);
            }
            if (!entry.itemIds.includes(id)) entry.itemIds.push(id);
            obligationQuestions.set(identity, entry);
        }
    }
    const deliveryPreviews = (questions.length || obligationQuestions.size || hasImmediateHint ? [...candidates.values()] : []).map((preview) => ({
        identity: preview.identity,
        delivery: preview.coverage.scope,
        covers: preview.coverage,
        preview,
        text: deliveryEffects(model, preview, (id) => requesterCommand(model, id, lang), lang),
    }));
    const findings = scenarios.flatMap(({ findings }) => findings);
    const { details, facts } = missingBindings(model, findings, items, lang);
    requester?.bindingFacts.push(...facts);
    return {
        topic,
        topicOrders: [
            commandId(initiators.competing.aggregate, initiators.competing.command),
            initiators.emitting ? commandId(initiators.emitting.aggregate, initiators.emitting.command) : event,
        ],
        questions,
        ...(obligationQuestions.size && { obligations: [...obligationQuestions.values()] }),
        ...(deliveryPreviews.length && { deliveryPreviews }),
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

function requesterIdentities({ questions, obligations, deliveryPreviews }: RequesterEvaluation['items'][number]) {
    return [
        ...questions.flatMap(({ identities }) => identities),
        ...(obligations ?? []).map(({ identity }) => identity),
        ...(deliveryPreviews ?? []).map(({ identity }) => identity),
    ];
}

function selectRequesterItem(item: RequesterEvaluation['items'][number], include: (identity: string) => boolean, wording: RequesterEvaluation['orderWording']) {
    const questions = item.questions.flatMap((question) => {
        const identities = question.identities.filter(include);
        if (!identities.length) return [];
        const format = wording.get(question.identities[0]);
        if (format && identities[0] !== question.identities[0]) wording.set(identities[0], format);
        const previews = question.previews?.filter(({ identity }) => include(identity));
        const relationQuestions = question.relationQuestions?.filter(({ identity }) => include(identity));
        return [
            {
                ...question,
                identities,
                text: identities.length === question.identities.length ? question.text : (format?.(identities) ?? question.text),
                ...(question.previews && { previews }),
                ...(question.relationQuestions && { relationQuestions }),
            },
        ];
    });
    const obligations = item.obligations?.filter(({ identity }) => include(identity));
    const deliveryPreviews = item.deliveryPreviews?.filter(({ identity }) => include(identity));
    if (!questions.length && !obligations?.length && !deliveryPreviews?.length) return undefined;
    return { ...item, questions, obligations, deliveryPreviews };
}

type AnnotatedSheetRow = SheetRow & {
    topic: string;
    annotation?: QuestionAnnotation;
    reopenedBy?: string[];
    narrowedFrom?: EarlierSheetRow & { residual: string };
    earlierPreview?: { identity: string; text: string; relation: 'covered' | 'related' };
    sameWording?: SameWording;
    deferredBy?: Deferral;
};

export function questionSheet(model: DomainModel, report: ReturnType<typeof decisions>, requester: RequesterEvaluation, lang: Lang = 'en') {
    const { items, review: decisionQuestions, asked, deferrals } = requester;
    const immediateHints = [...requester.immediateHints.values()];
    const askedIds = new Set(items.flatMap(({ questions, obligations }) => [...questions, ...(obligations ?? [])].flatMap(({ itemIds }) => itemIds)));
    const persistentItems = (report.persistent ?? []).filter(({ id }) => !askedIds.has(id) && !immediateHints.some(({ itemId }) => itemId === id));
    const persistent = persistentTopics(
        model,
        report,
        lang,
        persistentItems.filter(({ alternative }) => !alternative),
    );
    const findings = report.questions.flatMap(({ findings }) => findings);
    const bindings = tupleSet([
        ...requester.bindingFacts,
        ...missingBindings(
            model,
            findings,
            report.findingGroups.filter(({ alternative }) => alternative),
            lang,
        ).facts,
        ...missingBindings(
            model,
            [...findings, ...(report.persistentFindings ?? [])],
            persistentItems.filter(({ alternative }) => !alternative),
            lang,
        ).facts,
    ]);
    const missingFacts = [...new Set(bindings.map(({ text }) => text))];
    const hasBase = report.base !== undefined;
    const directAlternatives = new Set<string>();
    for (const group of report.findingGroups) {
        if (group.status !== 'open') continue;
        for (const { findingId, pathId } of group.evidence) {
            const finding = findings.find(({ id }) => id === findingId);
            const path = finding?.paths.find(({ id }) => id === pathId);
            if (!finding || !path || !directAlternative(finding, path)) continue;
            directAlternatives.add(path.initiator.id);
        }
    }
    const readiness = [
        ...[...directAlternatives].map((command) => ({
            kind: 'directAlternative',
            subject: command,
            effect:
                lang === 'ja'
                    ? `${requesterCommand(model, command, lang)}は直接実行されることも想定しています。\`reaction command\`はポリシーからだけ実行されるという宣言です。`
                    : `${requesterCommand(model, command, lang)} can start directly. \`reaction command\` assumes only policies start it.`,
        })),
        ...bindings.map(({ policy, relation, text }) => ({
            kind: 'binding',
            subject: policy,
            effect:
                relation === 'possiblyDifferent'
                    ? text
                    : lang === 'ja'
                      ? `${text} コードまたはタスクに対象が明記されている場合は紐付けを記録してください。それ以外の場合は依頼者に確認してください。`
                      : `${text} Record the binding only when code or the task states the target. Otherwise ask the requester.`,
        })),
        ...findings.flatMap(({ edge, paths }) =>
            paths.flatMap(({ unresolvedReason, reactionEmitter, initiator }) => [
                ...(unresolvedReason ? [{ kind: 'unresolvedPath', subject: initiator.id, effect: unresolvedReason }] : []),
                ...(reactionEmitter && 'reason' in reactionEmitter
                    ? [{ kind: 'emitter', subject: edge.emitter?.id ?? edge.event, effect: skippedScenarioText(reactionEmitter.reason, lang) }]
                    : []),
            ]),
        ),
        ...(report.stormingHints ?? []).map((hint) => {
            const command = /^Every storming shows '(.+)' issued by a policy/.exec(hint)?.[1];
            return {
                kind: 'storming',
                subject: command ?? hint,
                effect:
                    lang === 'en'
                        ? hint
                        : `すべてのストーミングでポリシーが${command ? quote(command, lang) : 'コマンド'}を実行します。直接実行されない場合は${quote('reaction command', lang)}を宣言してください。`,
            };
        }),
    ];
    const assumptions = report.reactionChanges
        ? report.reactionChanges.map((change) => reactionChangeText(change, lang))
        : report.reactionAssumptions.map((assumption) => reactionAssumptionText(assumption, lang));
    const externalReactions = requester.external.map((entry) => ({
        topic: entry.topic,
        identity: entry.identity,
        text: requesterObligationText(model, entry, lang),
    }));
    const obligationEvidence = new Map(requester.obligations.map((entry) => [entry.identity, entry]));
    const previewsByScope = new Map<string, PreviewRow[]>();
    const relatedPreviews = new Map<string, PreviewRow>();
    const relatedKey = (scope: string, kind: NonNullable<SheetRow['covers']>['kind']) => {
        const [topic, first, second, , , , delivery] = JSON.parse(decodeURIComponent(scope.split('|')[2]));
        return JSON.stringify(kind === 'window' ? [kind, topic, first, second] : [kind, topic, Array.isArray(delivery) ? delivery.slice(0, 5) : delivery]);
    };
    for (const row of requester.recordedPreviews) {
        const { scope } = row.covers;
        const sameScope = previewsByScope.get(scope) ?? [];
        sameScope.push(row);
        previewsByScope.set(scope, sameScope);
        relatedPreviews.set(relatedKey(scope, row.covers.kind), row);
    }
    const isDeferred = (identity: string) => !deferrals?.revisit && !!deferrals?.held.has(identity);
    const promptItems =
        deferrals && !deferrals.revisit
            ? items.flatMap((item) => selectRequesterItem(item, (identity) => !isDeferred(identity), requester.orderWording) ?? [])
            : items;
    const wordingById = new Map(
        promptItems.flatMap(({ questions }) => questions.flatMap(({ identities, text }) => identities.map((identity) => [identity, text] as const))),
    );
    const sourceRows: (SheetRow & { topic: string })[] = [
        ...items.flatMap(({ topic, questions, obligations, deliveryPreviews }) => [
            ...questions.flatMap(({ text, identities, previews }) => {
                const covers = new Map(previews?.map(({ identity, coverage }) => [identity, coverage]));
                return identities.map((identity) => ({
                    topic: topic.id,
                    identity,
                    text: wordingById.get(identity) ?? text,
                    ...(covers.has(identity) && { covers: covers.get(identity) }),
                }));
            }),
            ...(obligations ?? []).map(({ identity, text }) => ({ topic: topic.id, identity, text })),
            ...(deliveryPreviews ?? []).map(({ identity, text, covers }) => ({ topic: topic.id, identity, text, covers })),
        ]),
        ...decisionQuestions,
        ...externalReactions,
    ];
    const rows = sourceRows.map((source): AnnotatedSheetRow => {
        const reopenedBy = requester.reopenedRows.get(source.identity);
        const row = { ...source, ...(reopenedBy && { reopenedBy }) };
        if (!asked && !deferrals) return row;
        const deferredBy = !deferrals?.revisit && deferrals?.held.get(row.identity);
        if (deferredBy) return { ...row, deferredBy };
        if (deferrals?.needsPrompt.has(row.identity)) return { ...row, annotation: 'new' };
        if (!asked) return row;
        const evidence = obligationEvidence.get(row.identity);
        const delivery = evidence?.deliveryEffect?.coverage;
        const needed = delivery ?? evidence?.windowRelation ?? row.covers;
        const outcomeScope = row.identity.startsWith('dtq/1|outcome|') ? row.identity.replace('|outcome|', '|previewWindow|') : undefined;
        const scope = needed?.scope ?? outcomeScope;
        const candidates = scope ? (previewsByScope.get(scope) ?? []) : [];
        const exact =
            asked.has(row.identity) &&
            (!row.covers || candidates.some(({ identity, covers }) => identity === row.identity && JSON.stringify(covers) === JSON.stringify(row.covers)));
        const covered = !exact && !row.covers && delivery && candidates.find(({ covers }) => previewCovers(covers, delivery));
        const related = !exact && scope && (candidates.at(-1) ?? relatedPreviews.get(relatedKey(scope, needed?.kind ?? 'window')));
        const residual = requester.residualWording.get(row.identity);
        const payload = residual && !exact && questionPayloadScope(row.identity);
        const earlierSheet = payload && !payload.whole && requester.wholeQuestions.get(payload.key);
        const narrowedFrom = earlierSheet && residual && { ...earlierSheet, residual: residual.condition };
        const annotation: QuestionAnnotation = exact
            ? 'previously recorded, still open'
            : narrowedFrom
              ? 'narrowed from an earlier sheet'
              : covered
                ? 'covered by an earlier preview'
                : related && !delivery
                  ? 'related to an earlier preview'
                  : 'new';
        const earlier = !narrowedFrom && (covered || related);
        return {
            ...row,
            annotation,
            ...(narrowedFrom && { narrowedFrom }),
            ...(earlier && {
                earlierPreview: { identity: earlier.identity, text: earlier.text, relation: covered ? ('covered' as const) : ('related' as const) },
            }),
        };
    });
    const rowsById = new Map(rows.map((row) => [row.identity, row]));
    for (const { questions, obligations, deliveryPreviews, topicOrders } of items) {
        const prompts = deliveryPrompts(
            model,
            lang,
            [...(deliveryPreviews ?? []), ...(obligations ?? []).filter((row): row is typeof row & { delivery: string } => !!row.delivery)],
            obligationEvidence,
            (identity) => (isDeferred(identity) ? 'deferred' : asked ? rowsById.get(identity)?.annotation : undefined),
            !asked && questions.length === 2 ? topicOrders : undefined,
        );
        for (const { identities, text } of prompts) {
            const block = [failureInstructions(lang), failureQuestion(lang), deliveryCaseGuide(lang), text].join('\n');
            for (const identity of identities) rowsById.get(identity)!.text = block;
        }
    }
    for (const row of requester.wordings.size ? rows : []) {
        if (asked?.has(row.identity) || row.deferredBy || deferrals?.needsPrompt.has(row.identity)) continue;
        const key = wordingKey(row.identity, row.text);
        const prior = key && requester.wordings.get(key);
        if (!prior) continue;
        const changes = sameWordingChanges(prior.identity, row.identity);
        if (!changes.length) continue;
        row.annotation = 'previously recorded, still open';
        row.sameWording = { sheet: prior.sheet, row: prior.row, changes };
        delete row.narrowedFrom;
        delete row.earlierPreview;
    }
    const deferred = rows.filter(({ deferredBy }) => deferredBy).length;
    const createdDeferralRows = deferrals?.created.size
        ? rows.flatMap(({ identity }, index) =>
              deferrals.held.has(identity) ? [] : [...(deferrals.created.get(identity) ?? [])].map((name) => ({ name, row: index + 1 })),
          )
        : [];
    const deferredWithOpenFail = [
        ...new Set(rows.filter(({ identity, topic }) => deferrals?.held.has(identity) && deferrals.failingTopics.includes(topic)).map(({ topic }) => topic)),
    ];
    const recorded = rows.filter(({ annotation }) => annotation === 'previously recorded, still open').length;
    const covered = rows.filter(({ annotation }) => annotation === 'covered by an earlier preview').length;
    const related = rows.filter(({ annotation }) => annotation === 'related to an earlier preview').length;
    const narrowed = rows.filter(({ annotation }) => annotation === 'narrowed from an earlier sheet').length;
    const advisory = tupleSet(readiness);
    const ruleQuestions = report.undecidedRules?.map(({ fail: _fail, ...question }) => ({
        ...question,
        current: currentRuleText(model, question),
        question: lang === 'ja' ? '現在の振る舞いを決定としてよいですか？' : 'Is the current behavior the decision?',
    }));
    return {
        ...(report.omittedTopics && { omittedTopics: report.omittedTopics }),
        items: promptItems,
        rows,
        ...(ruleQuestions?.length && { ruleQuestions }),
        ...(asked && {
            totals: {
                new: rows.length - recorded - covered - related - narrowed - deferred,
                ...(deferred > 0 && { deferred }),
                previouslyRecorded: recorded,
                ...(related > 0 && { related }),
                ...(covered > 0 && { covered }),
                ...(narrowed > 0 && { narrowed }),
            },
        }),
        ...(decisionQuestions?.length && { decisionQuestions }),
        ...(externalReactions.length && { externalReactions }),
        ...((hasBase || items.length || advisory.length || assumptions.length || externalReactions.length || immediateHints.length || deferrals) && {
            developer: {
                missingFacts,
                readiness: advisory,
                ...(deferrals && {
                    ...(deferrals.changed.length > 0 && { changedDeferrals: deferrals.changed }),
                    ...(deferrals.stale.length > 0 && { staleDeferrals: deferrals.stale }),
                    ...(deferrals.neverShown.length > 0 && { neverShownDeferrals: deferrals.neverShown }),
                    ...(createdDeferralRows.length > 0 && { createdDeferralRows }),
                    ...(deferredWithOpenFail.length > 0 && { deferredWithOpenFail }),
                }),
                ...(advisory.length && {
                    readinessNote:
                        lang === 'ja'
                            ? 'モデルに置ける前提です。宣言する前にコードやタスクの記述で一つずつ確認し、それ以外は未解決のままにしてください。'
                            : 'Assumptions the model could make. Confirm each in code or the task before declaring it; otherwise leave it open.',
                }),
                ...(immediateHints.length > 0 && { immediateHints }),
                ...(requester.audit?.closed.length && { closedByDeclaration: requester.audit.closed }),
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
    const facts: BindingReadiness[] = [];
    for (const finding of findings) {
        for (const path of finding.paths) {
            const key = `${finding.id}/${path.id}`;
            if (!openPaths.has(key)) continue;
            const fact = bindingFact(model, finding, path, lang);
            if (fact) {
                bindingPaths.add(key);
                facts.push({ policy: finding.edge.policy, relation: path.targetRelation.kind, text: fact });
            }
        }
    }
    return { bindingPaths, facts, details: [...new Set(facts.map(({ text }) => text))] };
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
    if (lang === 'ja')
        return qualified ? `コマンド ${quote(qualified, lang)} を変更` : `${kind === 'policy' ? 'ポリシー' : '集約'} ${quote(name, lang)} を変更`;
    if (qualified) return `${commands?.length === 1 ? 'command' : 'commands'} ${qualified} changed`;
    return kind === 'policy' ? `policy ${name} changed` : `another part of aggregate ${name} changed`;
}

function affectedText({ affected, renamedFrom }: Scenario['topic'], lang: Lang): string | undefined {
    if (!affected) return undefined;
    const renames = renamedFrom?.join(', ');
    const reasons = affected.reasons.map((reason) => reasonText(reason, lang));
    if (renames) reasons.unshift(lang === 'ja' ? `既存（${quote(renames, lang)} から改名）` : `existing (renamed from ${renames})`);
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
    return [
        '',
        `## ${heading}`,
        ...counts.map(({ topic, count }) => `- ${identifier(topic, lang)} · ${count}${lang === 'ja' ? '件' : count === 1 ? ' item' : ' items'}`),
    ];
}

type SheetPrompt = { text: string; identities: string[] };

function groupSheetPrompts<T>(rows: readonly T[], key: (row: T) => string, prompt: (rows: T[]) => SheetPrompt) {
    const groups = new Map<string, T[]>();
    for (const row of rows) {
        const id = key(row);
        const group = groups.get(id) ?? [];
        group.push(row);
        groups.set(id, group);
    }
    return [...groups.values()].map(prompt);
}

function distinguishPrompts(prompts: SheetPrompt[], details: (prompt: SheetPrompt) => string[][]): SheetPrompt[] {
    const byText = new Map<string, SheetPrompt[]>();
    for (const prompt of prompts) {
        const group = byText.get(prompt.text) ?? [];
        group.push(prompt);
        byText.set(prompt.text, group);
    }
    const additions = new Map<SheetPrompt, string>();
    for (const collisions of byText.values()) {
        if (collisions.length < 2) continue;
        const facets = collisions.map((prompt) => details(prompt).map((values) => values.join(' · ')));
        for (const [index, prompt] of collisions.entries()) {
            const different = facets[index].filter((value, facet) => value && facets.some((other) => other[facet] !== value));
            if (different.length) additions.set(prompt, different.join(' · '));
        }
    }
    return prompts.map((prompt) => (additions.has(prompt) ? { ...prompt, text: `${prompt.text} [${additions.get(prompt)}]` } : prompt));
}

function deliveryPrompts(
    model: DomainModel,
    lang: Lang,
    entries: { identity: string; text: string; delivery: string; preview?: DeliveryPreview }[],
    evidence: ReadonlyMap<string, RequesterObligation>,
    annotation: (identity: string) => QuestionAnnotation | 'deferred' | undefined,
    topicOrders?: readonly string[],
) {
    const effectOf = (row: (typeof entries)[number]) => row.preview ?? evidence.get(row.identity)!.deliveryEffect!;
    const label = (id: string) => requesterCommand(model, id, lang);
    const caseText = (row: (typeof entries)[number]) =>
        row.preview || !effectOf(row).context.cases ? row.text : deliveryObligationText(model, effectOf(row), lang);
    return groupSheetPrompts(
        entries,
        (row) => JSON.stringify([deliveryGroup(effectOf(row).delivery), annotation(row.identity)]),
        (group) => {
            const title = deliveryLabel(effectOf(group[0]), label);
            const cases = group.filter(
                (row) => row.preview || !group.some(({ preview }) => preview && previewCovers(preview.coverage, effectOf(row).coverage)),
            );
            const caseLines = groupSheetPrompts(cases, caseText, (rows) => {
                const short = rows.map((row) => deliveryCase(model, effectOf(row), lang, topicOrders, false));
                const routed = rows.map((row, index) => {
                    const context = short[index];
                    return short.indexOf(context) === short.lastIndexOf(context) ? context : deliveryCase(model, effectOf(row), lang, topicOrders);
                });
                const labels = new Set(
                    rows
                        .map((row, index) => {
                            const context = routed[index];
                            const competing = effectOf(row).context.cases?.[2];
                            if (!competing || routed.indexOf(context) === routed.lastIndexOf(context)) return context;
                            return lang === 'ja' ? `${context} · 競合する処理 ${label(competing)}` : `${context} · Competing step ${label(competing)}`;
                        })
                        .filter(Boolean),
                );
                const [first, second] = [deliveryOrderLabel(1, lang), deliveryOrderLabel(2, lang)];
                if (labels.has(first) && labels.has(second)) {
                    labels.delete(first);
                    labels.delete(second);
                }
                return {
                    text: [caseText(rows[0]), [...labels].join(lang === 'ja' ? '／' : ' / ')].filter(Boolean).join(' · '),
                    identities: rows.map(({ identity }) => identity),
                };
            });
            const [effects, ...otherCases] = caseLines.map(({ text }) => text);
            return {
                text: [`${title} · ${effects}`, ...otherCases].join('\n'),
                identities: group.map(({ identity }) => identity),
            };
        },
    );
}

export function sheetText(
    { items, rows, totals, base, developer, externalReactions, review, decisionQuestions, ruleQuestions }: ReturnType<typeof questionSheet>,
    model: DomainModel,
    requester: RequesterEvaluation,
    { lang = 'en' }: DecisionOptions,
): string[] {
    const deferred = rows.flatMap((row, index) => (row.deferredBy ? [{ ...row, deferredBy: row.deferredBy, number: index + 1 }] : []));
    const intro =
        (items.length && rows.some(({ deferredBy }) => !deferredBy)) || decisionQuestions?.length || ruleQuestions?.length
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
    const references = new Map(rows.map((row, index) => [row.identity, { ...row, number: index + 1 }]));
    const prompted = (identity: string) => !references.get(identity)?.deferredBy;
    const annotationOf = ({ identities }: SheetPrompt): QuestionAnnotation | undefined => {
        if (!totals) return undefined;
        const statuses = identities.map((id) => references.get(id)?.annotation);
        if (statuses.includes('new')) return 'new';
        if (statuses.includes('narrowed from an earlier sheet')) return 'narrowed from an earlier sheet';
        if (statuses.includes('related to an earlier preview')) return 'related to an earlier preview';
        return statuses.includes('covered by an earlier preview') ? 'covered by an earlier preview' : 'previously recorded, still open';
    };
    const quoted = new Map<string, number>();
    const render = ({ text, identities }: SheetPrompt) => {
        const matching = identities.flatMap((id) => references.get(id) ?? []);
        const fresh = matching.flatMap(({ annotation, number }) => (annotation === 'new' ? [`#${number}`] : []));
        const annotated = fresh.length ? `${text} [${lang === 'ja' ? '新規の識別子' : 'New identities'}: ${fresh.join(separator)}]` : text;
        const previews = new Set(matching.flatMap(({ earlierPreview }) => (earlierPreview ? [onOneLine(earlierPreview.text)] : [])));
        return [
            annotated,
            ...new Set(matching.flatMap(({ reopenedBy }) => reopenedBy ?? [])),
            ...new Set(
                matching.flatMap(({ sameWording }) => {
                    if (!sameWording) return [];
                    const { sheet, row, changes } = sameWording;
                    return [
                        lang === 'ja'
                            ? `以前の質問票と同じ文面（質問票 ${sheet}、行 ${row}）。識別子の変更箇所: ${changes.join(' / ')}。`
                            : `Same wording as an earlier sheet (sheet ${sheet}, row ${row}); identity changed by ${changes.join(' / ')}.`,
                    ];
                }),
            ),
            ...matching.flatMap(({ narrowedFrom }) => {
                if (!narrowedFrom) return [];
                const { sheet, row, text, residual } = narrowedFrom;
                return [
                    lang === 'ja'
                        ? `以前の質問票から絞り込んだ質問（質問票 ${sheet}、行 ${row}）: ${quote(onOneLine(text), lang)}。残る判断: ${residual}。`
                        : `Narrowed from an earlier sheet (sheet ${sheet}, row ${row}): ${quote(onOneLine(text), lang)}. Still to decide: ${residual}.`,
                ];
            }),
            ...[...previews].map((text) => {
                const prior = quoted.get(text);
                const number = prior ?? quoted.size + 1;
                const label = lang === 'ja' ? `以前の質問 ${number}` : `Earlier question ${number}`;
                if (prior) return label;
                quoted.set(text, number);
                return `${label} · ${quote(text, lang)}`;
            }),
        ].join('\n');
    };
    const evidence = new Map(requester.obligations.map((entry) => [entry.identity, entry]));
    const obligationPrompts = (entries: readonly { identity: string; text: string }[]) =>
        groupSheetPrompts(
            entries,
            ({ identity, text }) => {
                const annotation = totals ? references.get(identity)?.annotation : undefined;
                return JSON.stringify([evidence.get(identity)!.promptKey, annotation, annotation === 'related to an earlier preview' ? text : undefined]);
            },
            (group) => ({
                text: group[0].text,
                identities: group.map(({ identity }) => identity),
            }),
        );
    const distinctPrompts = (prompts: SheetPrompt[]) =>
        distinguishPrompts(prompts, ({ identities }) => {
            const variants = identities.flatMap((identity) => evidence.get(identity) ?? []);
            const field = (command: string, fieldName: string) => {
                const owner = elementOf(model, command.split(':')[0]);
                const entry = owner && allFieldsOf(owner).find(({ name }) => name === fieldName);
                return wording(entry, proseName(fieldName), lang);
            };
            const predicates = variants.flatMap(({ predicate }) => (predicate ? [predicateWording(model, predicate, lang)] : []));
            const ruleConditions = variants.flatMap(({ ruleCondition }) => (ruleCondition ? [predicateWording(model, ruleCondition, lang)] : []));
            const relations = variants.flatMap(({ context }) => {
                if (!context.cases) return [];
                const [order, relation, competing] = context.cases;
                if (relation[0] === 'unknown') return [lang === 'ja' ? '対象不明' : 'Target record unknown'];
                const [kind, root, emitterField, initiatorField] = relation;
                const aggregate = competing.split(':')[0];
                const record = wording(elementOf(model, aggregate), localName(aggregate), lang);
                const key = wording(elementOf(model, root), localName(root), lang);
                const [initiator, emitter] = order === 'pathFirst' ? [context.first, context.second] : [context.second, context.first];
                const join = `${field(initiator, initiatorField)} ↔ ${field(emitter, emitterField)}`;
                const target =
                    kind === 'sameInstance'
                        ? lang === 'ja'
                            ? `同じ${record}`
                            : `Same ${record} record`
                        : lang === 'ja'
                          ? `異なる可能性がある${record}`
                          : `Possibly different ${record} records`;
                return [`${target} (${key} · ${join})`];
            });
            const policies = variants.flatMap(({ context, deliveries }) =>
                [...(context.path ?? []), ...(deliveries ?? [])].map(([id, event, target, , route]) => {
                    const policy = wording(elementOf(model, id), proseName(localName(id)), lang);
                    return route ? `${policy} (${field(event, route[2])} → ${field(target, route[1])})` : policy;
                }),
            );
            return [predicates, ruleConditions, relations, policies].map((values) => [...new Set(values)].sort());
        });
    const orderAndDelivery = (identity: string) => evidence.get(identity)?.deliveryEffect;
    const topics = items.map(({ topic, topicOrders, followUps, questions, obligations, deliveryPreviews }) => {
        const folded = new Set<string>();
        const hasWindow = questions.some(({ previews }) => previews?.length);
        const orders = questions.flatMap((question) => {
            const groups = groupSheetPrompts(
                question.identities.filter(prompted),
                (identity) => {
                    const annotation = totals ? references.get(identity)?.annotation : undefined;
                    return annotation === 'narrowed from an earlier sheet' ? identity : (annotation ?? '');
                },
                (identities) => {
                    const annotation = references.get(identities[0])?.annotation;
                    if (annotation === 'narrowed from an earlier sheet') {
                        const identity = identities[0];
                        const { order } = requester.residualWording.get(identity)!;
                        const kind = identity.startsWith('dtq/1|admission|') ? 'admission' : 'outcome';
                        return { text: `${order} · ${questionLabel(kind, lang)}`, identities };
                    }
                    const narrowed = question.identities.some((identity) => references.get(identity)?.narrowedFrom || !prompted(identity));
                    const text = narrowed ? (requester.orderWording.get(question.identities[0])?.(identities) ?? question.text) : question.text;
                    return { text, identities };
                },
            );
            const prompts = requester.deferrals
                ? groupSheetPrompts(
                      groups,
                      ({ text }) => text,
                      (group) => ({ text: group[0].text, identities: group.flatMap(({ identities }) => identities) }),
                  )
                : groups;
            return prompts.map(({ text, identities }) => {
                const statuses = new Set(identities.map((identity) => references.get(identity)?.annotation));
                if (statuses.size === 1 && statuses.has('narrowed from an earlier sheet')) return { text, identities };
                const relations = (question.relationQuestions ?? []).filter(
                    ({ identity }) => !folded.has(identity) && prompted(identity) && (!totals || statuses.has(references.get(identity)?.annotation)),
                );
                for (const { identity } of relations) folded.add(identity);
                return {
                    text: [text, ...relations.map(({ text }) => text)].join('\n'),
                    identities: [...identities, ...relations.map(({ identity }) => identity)],
                };
            });
        });
        return {
            topic,
            followUps,
            hasWindow,
            orders,
            obligations: distinctPrompts(
                obligationPrompts((obligations ?? []).filter(({ delivery, identity }) => !delivery && !folded.has(identity) && prompted(identity))),
            ),
            deliveries: distinctPrompts(
                deliveryPrompts(
                    model,
                    lang,
                    [...(deliveryPreviews ?? []), ...(obligations ?? []).filter((row): row is typeof row & { delivery: string } => !!row.delivery)].filter(
                        ({ identity }) => prompted(identity),
                    ),
                    evidence,
                    (identity) => (totals ? references.get(identity)?.annotation : undefined),
                    !totals && questions.length === 2 ? topicOrders : undefined,
                ),
            ),
        };
    });
    const reviews = groupSheetPrompts(
        decisionQuestions ?? [],
        ({ text }) => text,
        (group) => ({
            text: group[0].text,
            identities: group.map(({ identity }) => identity),
        }),
    );
    const external = distinctPrompts(
        deliveryPrompts(
            model,
            lang,
            (externalReactions ?? []).flatMap((row) => {
                const preview = orderAndDelivery(row.identity);
                return preview ? [{ ...row, delivery: preview.coverage.scope }] : [];
            }),
            evidence,
            (identity) => references.get(identity)?.annotation,
        ),
    );
    const ordinaryExternal = distinctPrompts(obligationPrompts((externalReactions ?? []).filter(({ identity }) => !orderAndDelivery(identity))));
    const section = (annotation?: QuestionAnnotation) => {
        const matches = (prompt: SheetPrompt) => annotationOf(prompt) === annotation;
        let number = 0;
        const lines = topics.flatMap(({ topic, followUps, hasWindow, orders, obligations, deliveries }) => {
            const orderText = orders.filter(matches);
            const obligationText = obligations.filter(matches);
            const failures = deliveries.filter(matches);
            if (!orderText.length && !obligationText.length && !failures.length) return [];
            const marker = `${++number}. `;
            const indent = ' '.repeat(marker.length);
            const tag = topic.scope ? ` [${scope[topic.scope]}]` : '';
            return [
                '',
                `${marker}${topic.label}${tag}`,
                ...(!hasWindow && !failures.length && followUps.length ? [`${indent}${steps} · ${followUps.join(separator)}`] : []),
                ...[...orderText, ...obligationText].flatMap((prompt, index) => markdownQuestion(render(prompt), indent, `${index + 1}. `)),
                ...(failures.length
                    ? [
                          ...markdownQuestion(failureQuestion(lang), indent, `${orderText.length + obligationText.length + 1}. `),
                          `${indent}   ${deliveryCaseGuide(lang)}`,
                          ...failures.flatMap((prompt, index) => {
                              const [heading, ...details] = render(prompt).split('\n');
                              return [`${indent}   ${index + 1}) ${heading}`, ...details.map((detail) => `${indent}   ${detail}`)];
                          }),
                      ]
                    : []),
            ];
        });
        const reviewText = reviews.filter(matches);
        if (reviewText.length) {
            lines.push('', ...reviewText.flatMap((prompt) => markdownQuestion(render(prompt), '', `${++number}. `)));
        }
        const externalText = [...external, ...ordinaryExternal].filter(matches);
        if (externalText.length) {
            const heading = annotation === undefined ? '##' : '###';
            const label = lang === 'ja' ? '外部イベントの後続処理（ルール記述後）' : 'External follow-up failures identified after rules are written';
            lines.push('', `${heading} ${label}`, '', ...externalText.flatMap((prompt) => markdownQuestion(render(prompt), '', '- ')));
        }
        return lines;
    };
    const deliveryInstructions = topics.some(({ deliveries }) => deliveries.length) ? ['', failureInstructions(lang)] : [];
    const lines = totals
        ? [
              lang === 'ja'
                  ? `質問・確認が必要: ${totals.new + (totals.related ?? 0) + (totals.narrowed ?? 0)} 件（新規 ${totals.new} 件 + 以前の質問に関連 ${totals.related ?? 0} 件${totals.narrowed ? ` + 絞り込んだ質問 ${totals.narrowed} 件` : ''}） · 確認済みの範囲: ${totals.covered ?? 0} 件 · 合計: ${rows.length} 件`
                  : `To ask or check: ${totals.new + (totals.related ?? 0) + (totals.narrowed ?? 0)} (new ${totals.new} + related ${totals.related ?? 0}${totals.narrowed ? ` + narrowed ${totals.narrowed}` : ''}) · covered: ${totals.covered ?? 0} · total: ${rows.length}`,
              ...deliveryInstructions,
              ...(totals.new
                  ? [lang === 'ja' ? '識別子番号は --json の rows の順番です（1 始まり）。' : 'Identity numbers refer to the 1-based positions in --json rows.']
                  : []),
              '',
              lang === 'ja' ? '## 新規' : '## New',
              ...section('new'),
              ...(totals.narrowed
                  ? [
                        '',
                        lang === 'ja' ? '## 以前の質問票から絞り込んだ質問' : '## Narrowed from an earlier sheet',
                        ...section('narrowed from an earlier sheet'),
                    ]
                  : []),
              ...(totals.related
                  ? [
                        '',
                        lang === 'ja' ? '## 以前の質問に関連' : '## Related to an earlier question',
                        '',
                        lang === 'ja'
                            ? '各行について、その行に示す関係を依頼者の回答で確認してください。以前の回答にその関係が明記されていれば、再質問せずに記録してください。それ以外は依頼者に尋ねてください。'
                            : 'Each row needs the requester’s answer to address this specific relation. If the earlier answer states it, record it without asking again. Otherwise, ask the requester.',
                        ...section('related to an earlier preview'),
                    ]
                  : []),
              ...(totals.covered
                  ? [
                        '',
                        lang === 'ja' ? '## 以前の質問で確認済みの範囲' : '## Covered by an earlier preview',
                        ...section('covered by an earlier preview'),
                        '',
                        lang === 'ja' ? '以前の回答で決まっていない部分は再度確認してください。' : 'Ask again whenever the earlier answer left any part open.',
                    ]
                  : []),
              '',
              lang === 'ja' ? '## 記録済みで未解決' : '## Previously recorded, still open',
              ...section('previously recorded, still open'),
              ...(totals.previouslyRecorded
                  ? [
                        '',
                        lang === 'ja'
                            ? 'これらは以前の質問票に記録されています。手元の回答で判断できる部分はルールに記録するか、報告に引用してください。回答で決まっていない部分が一つでもあれば、再度確認してください。'
                            : 'These rows were recorded in an earlier sheet. Use the answers you have to record rules or quote them in the report. Ask again whenever an earlier answer left any part open, including rows skipped under a condition.',
                    ]
                  : []),
          ]
        : [intro, ...deliveryInstructions, ...section()];
    if (ruleQuestions?.length) {
        lines.push('', lang === 'ja' ? '## コマンド・関数・状態についての未決定事項' : '## Open questions about commands, functions and states');
        for (const { label, current, said, on, question } of ruleQuestions) {
            lines.push(
                '',
                `### ${onOneLine(label)}`,
                '',
                lang === 'ja' ? '現在のモデル' : 'Current model',
                '',
                ...current.map((line) => `    ${line}`),
                '',
                `${lang === 'ja' ? '依頼者の最後の発言' : 'Requester’s last words'} · ${quote(said, lang)} · ${on}`,
                '',
                question,
            );
        }
    }
    if (deferred.length) {
        lines.push(
            '',
            lang === 'ja' ? '## 依頼者が保留した質問' : '## Deferred by the requester',
            '',
            lang === 'ja'
                ? `${deferred.length} 件が未解決です。`
                : `${deferred.length} deferred ${deferred.length === 1 ? 'row remains' : 'rows remain'} open.`,
            ...deferred.flatMap(({ number, text, deferredBy: { name, said, on } }) =>
                markdownQuestion(`#${number} · ${name} · ${quote(onOneLine(said), lang)} · ${on}\n${text}`, '', '- '),
            ),
        );
    }
    if (developer) {
        const { readiness, readinessNote, reactionAssumptions, persistentOpenItems, immediateHints, closedByDeclaration } = developer;
        lines.push(
            '',
            lang === 'ja' ? '## 開発者向け（依頼者への質問ではありません）' : '## For the developer (not for the requester)',
            '',
            ...(readinessNote
                ? [readinessNote, ...[...new Set(readiness.map(({ effect }) => effect))].flatMap((effect) => markdownQuestion(effect, '', '- ')), '']
                : []),
            ...(items.some(({ questions }) => questions.some(({ previews }) => previews?.length))
                ? [
                      lang === 'ja'
                          ? '実行可否は `never` または `allow`、（乙）は `settled` で記録できます。（甲）で直ちに必要とされた関係は、同じ関係の状態 `never` で記録します。後から追いつけばよいという回答は報告に引用し、質問を未解決のまま残します。'
                          : 'Use `never` or `allow` for admission and `settled` for (b). For (a), use a state `never` stating the same relation only when the requester needs it to hold immediately. Quote permission to catch up later in the report and leave the question open.',
                      '',
                  ]
                : []),
            ...(items.some(({ deliveryPreviews, obligations }) => deliveryPreviews?.length || obligations?.some(({ delivery }) => delivery)) ||
            externalReactions?.length
                ? [
                      lang === 'ja'
                          ? '後続処理の失敗は状態やデータの修復を `settled` で記録できます。失われた通知を待つ処理がある場合は、回答を報告に引用してください。'
                          : 'Use `settled` for expressible state and data repairs after a failed follow-up. Quote answers about lost subscribed events in the report.',
                      '',
                  ]
                : []),
            ...(immediateHints?.length
                ? [
                      lang === 'ja'
                          ? `条件が未解決の項目: ${new Set(immediateHints.map(({ itemId }) => itemId)).size} 件`
                          : `Open items with guard hints: ${new Set(immediateHints.map(({ itemId }) => itemId)).size}`,
                      ...[...new Set(immediateHints.map(({ text }) => text))].flatMap((text) => markdownQuestion(text, '', '- ')),
                      '',
                  ]
                : []),
            ...(developer.changedDeferrals ?? []).flatMap(({ name, said, on }) =>
                markdownQuestion(
                    lang === 'ja'
                        ? `今回の変更の undecided ${name} · ${quote(onOneLine(said), lang)} · ${on}。PR に記載してください。`
                        : `undecided ${name} added or changed in this change · ${quote(onOneLine(said), lang)} · ${on}. Report it in the PR.`,
                    '',
                    '- ',
                ),
            ),
            ...(developer.neverShownDeferrals ?? []).map((name) =>
                lang === 'ja'
                    ? `- undecided ${name} の対象に質問票に載っていない質問があります。質問するか、宣言を削除してください。`
                    : `- undecided ${name} covers a question never shown on a sheet — ask it or remove the declaration`,
            ),
            ...(developer.createdDeferralRows ?? []).map(({ name, row }) =>
                lang === 'ja'
                    ? `- undecided ${name} の対象に #${row} は含まれません。今回の変更で生じた質問なので、質問してください。`
                    : `- undecided ${name} does not cover #${row}: the change created it — ask it`,
            ),
            ...(developer.staleDeferrals ?? []).map((name) =>
                lang === 'ja' ? `- undecided ${name} に該当する未解決の質問はありません。` : `- Stale undecided ${name} matches no open row.`,
            ),
            ...(developer.deferredWithOpenFail ?? []).map((topic) =>
                lang === 'ja'
                    ? `- ${topic} の保留項目は open: "fail" の対象です。変更範囲内の未解決項目がある間は dt check が終了コード 1 を返します。`
                    : `- Deferred items for ${topic} are subject to open: "fail". In-scope open items still fail dt check.`,
            ),
            ...(closedByDeclaration ?? []).flatMap(({ text }) => markdownQuestion(text, '', '- ')),
            ...(review ? requesterReviewText(review, lang) : (reactionAssumptions ?? [])).flatMap((fact) => markdownQuestion(fact, '', '- ')),
        );
        if (persistentOpenItems) {
            lines.push(
                lang === 'ja'
                    ? `- 今回の変更範囲外の${persistentOpenItems}件は、回答が得られるまで未解決のままにしてください。`
                    : `- ${persistentOpenItems} open items are outside this change. Leave them open unless answered.`,
            );
        }
    }
    return lines;
}

function goneText({ question, reason }: NonNullable<ReturnType<typeof decisions>['gone']>[number], lang: Lang): string {
    const { policy, event, aggregate, command, after, file, line } = question;
    if (lang === 'ja') {
        const detail = reason === 'rule-level-off' ? 'ルール設定が無効' : 'モデルの変更';
        return `削除（${detail}）: ${quote(policy, lang)} · ${quote(after, lang)}の後に${quote(event, lang)} → ${quote(`${aggregate}.${command}`, lang)}  ${quote(`${file}:${line}`, lang)}`;
    }
    const detail = reason === 'rule-level-off' ? 'rule level off' : 'model changed';
    return `Gone (${detail}): ${policy} (when ${event} -> ${aggregate}.${command}, after ${after})  ${file}:${line}`;
}

function findingText(question: Scenario, lang: Lang): string[] {
    const { policy, policyLabel, scenario, after, change, touchedBy, file, line } = question;
    if (lang === 'ja') {
        const changed =
            change && `[${changeLabel(change, lang)}${touchedBy?.length ? ` · ${touchedBy.map((reason) => reasonText(reason, lang)).join('、')}` : ''}] `;
        return [
            `    - ${changed ?? ''}${quote(policyLabel, lang)} [${quote(policy, lang)}]  ${quote(`${file}:${line}`, lang)}  ${quote(after, lang)}の後`,
            `      ${scenario}`,
            ...(question.alsoIn ?? []).map((id) => `      関連トピック ${quote(id, lang)}`),
        ];
    }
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

function evidenceText(
    groups: FindingGroup[],
    bindingPaths: ReadonlySet<string>,
    rules: Map<string, { id: string; label: string; reading: string }>,
    lang: Lang,
): string[] {
    return groups.flatMap(({ first, second, question, status, alternative, evidence }) => {
        const entries = new Set<string>();
        const reasons = new Map<string, Set<string>>();
        const order = { first, second };
        for (const { result, findingId, pathId, row = decisionRow(order, question, result) } of evidence) {
            const answer = result?.answer;
            if (answer && row.basis && row.decision !== 'open') {
                if (answer.rule) rules.set(answer.rule.id, answer.rule);
                entries.add(
                    decisionReading(
                        {
                            ...answer,
                            decision: row.decision,
                            basis: row.basis,
                            unknownTerms: row.guard,
                            ruleId: answer.rule?.id,
                            reading: row.requiredEffect ?? (answer.rule?.reading === answer.reading ? undefined : answer.reading),
                        },
                        lang,
                    ),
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
                if (reason) entries.add(openReasonText(reason, lang));
            }
            for (const rule of related) {
                const { id, label, reading, detail } = rule;
                rules.set(id, { id, label, reading });
                if (lang === 'ja') {
                    entries.add(relatedRuleText(rule, lang));
                    continue;
                }
                const details = reasons.get(id) ?? new Set();
                details.add(detail);
                reasons.set(id, details);
            }
        }
        for (const obligation of groupObligations(evidence)) {
            const { dischargedBy, nearMisses } = obligation;
            if (dischargedBy) rules.set(dischargedBy.id, dischargedBy);
            entries.add(obligationText(obligation, lang));
            for (const rule of nearMisses ?? []) {
                rules.set(rule.id, rule);
                entries.add(lang === 'ja' ? `  追加判断を解決できないルール ${quote(rule.id, lang)}` : `  Near miss ${rule.id} · ${rule.detail}`);
            }
        }
        for (const [id, details] of reasons) {
            entries.add(`Related rule ${id} · ${[...details].join('. ')}${status === 'open' ? ' · question open' : ''}`);
        }
        const row = evidence[0]?.row ?? decisionRow(order, question);
        const timing = timingText(row.timing, lang);
        return [
            `  ${identifier(displayCommand(row.order.first), lang)} → ${identifier(displayCommand(row.attempt), lang)} · ${questionLabel(question, lang)} · ${lang === 'en' ? status : status === 'open' ? '未解決' : '回答済み'}${alternative ? (lang === 'ja' ? ' · 直接実行の選択肢' : ' · direct alternative') : ''} · ${timing}`,
            ...[...entries].flatMap((entry) => entry.split('\n').map((line) => `    ${line}`)),
        ];
    });
}

function reactionAssumptionText({ command, policies, paths }: ReactionAssumption, lang: Lang): string {
    const excluded = distinctPathCount(paths);
    return lang === 'ja'
        ? `前提 · ${quote(displayCommand(command), lang)} はリアクションコマンド（ポリシー ${policies.map((policy) => quote(policy, lang)).join('、') || 'なし'}、直接実行の経路 ${excluded} 件を除外）`
        : `Reaction assumption · ${displayCommand(command)} · policies ${policies.join(', ') || 'none'} · ${excluded} direct ${excluded === 1 ? 'path' : 'paths'} excluded`;
}

function reactionChangeText({ command, before, after }: ReturnType<typeof assumptionChanges>[number], lang: Lang): string {
    const name = identifier(displayCommand(command), lang);
    if (before && after) {
        const policies = (names: string[]) => names.map((id) => identifier(id, lang)).join(lang === 'ja' ? '、' : ', ') || (lang === 'ja' ? 'なし' : 'none');
        const transition = `${policies(before.policies)} → ${policies(after.policies)}`;
        return lang === 'ja' ? `${name} を実行するポリシーの変更 · ${transition}` : `Delivering policies changed for ${name} · ${transition}`;
    }
    const assumption = after ?? before!;
    const paths = distinctPathCount(assumption.paths);
    if (lang === 'ja') {
        if (!paths)
            return `${name} のリアクション指定を${after ? '追加' : '削除'}（ポリシー: ${assumption.policies.map((name) => quote(name, lang)).join('、') || 'なし'}）。`;
        return `${name} のリアクション指定を${after ? '追加' : '削除'}。直接実行の経路を ${paths} 件${after ? '除外' : '再検討'}（ポリシー: ${assumption.policies.map((name) => quote(name, lang)).join('、') || 'なし'}）。`;
    }
    const policies = `(policies: ${assumption.policies.join(', ') || 'none'})`;
    if (!paths) return `Reaction marker ${after ? 'added to' : 'removed from'} ${name} ${policies}`;
    return `${paths} direct ${paths === 1 ? 'path' : 'paths'} ${after ? 'no longer asked' : 'asked again'} because ${name} ${after ? 'became a reaction command' : 'is directly startable again'} ${policies}`;
}

type DecisionChange = Extract<Review['changes'][number], { kind: 'decision' }>;

function decisionLabel(value: DecisionChange['before'], lang: Lang): string {
    if (lang === 'en') return value;
    return {
        open: '未解決',
        refused: '拒否',
        refusedWhen: '条件付き拒否',
        refusedOnChange: '変更時に拒否',
        accepted: '許可',
        acceptedWhen: '条件付き許可',
        availability: '動作上は許可',
        required: '結果を確定',
        notApplicable: '対象外',
    }[value];
}

function changeLabel(change: string, lang: Lang) {
    if (lang === 'en') return change === 'matchingChanged' ? 'matching changed' : change;
    return (
        (
            { added: '追加', removed: '削除', changed: '変更', matchingChanged: '適用先の変更', new: '新規', touched: '変更の影響あり' } as Record<
                string,
                string
            >
        )[change] ?? change
    );
}

const questionLabel = (question: FindingGroup['question'], lang: Lang) => (lang === 'en' ? question : question === 'admission' ? '実行可否' : '結果');
const timingText = (timing: ReturnType<typeof decisionRow>['timing'], lang: Lang) =>
    timing === 'attempt' ? (lang === 'ja' ? '試行時' : 'at the attempt') : lang === 'ja' ? '後続処理後' : 'after follow-ups';

function decisionChangeLine(change: DecisionChange, lang: Lang, command: (id: string) => string) {
    const { before, after, order, question, editedRule } = change;
    const untouched = before !== 'open' && !editedRule ? (lang === 'ja' ? ' · ルール節の編集なし' : ' · no edited rule clause') : '';
    return `${decisionLabel(before, lang)} → ${decisionLabel(after, lang)}  ${command(order.first)} → ${command(order.second)} (${questionLabel(question, lang)})${untouched}`;
}

function requesterDecisionChanges(model: DomainModel, { ruleChanges, rules }: Review, decisions: ReturnType<typeof compareRequesterDecisions>, lang: Lang) {
    const declarations = new Map<string, (typeof ruleChanges)[number]>(ruleChanges.map((change) => [change.id, change]));
    const labels = new Map(rules.map(({ id, label }) => [id, label]));
    const ruleText = (id: string | undefined, phase: 'before' | 'after') => {
        const name = id && (declarations.get(id)?.[phase]?.label ?? labels.get(id));
        if (!name) return '';
        return lang === 'ja' ? `（ルール${quote(onOneLine(name), lang)}）` : ` (rule ${quote(onOneLine(name), lang)})`;
    };
    const admissions = decisions.filter(({ question }) => question === 'admission');
    return decisions.flatMap((change) => {
        if (change.editedRule || change.after === 'open') return [];
        if (change.before === 'open' && change.after === 'required') return [];
        const { first, second } = change.order;
        if (
            change.question === 'outcome' &&
            (change.before === 'notApplicable' || change.after === 'notApplicable') &&
            admissions.some(
                (admission) =>
                    admission.topic === change.topic &&
                    admission.order.first === first &&
                    admission.order.second === second &&
                    (change.before === 'notApplicable'
                        ? admission.before === 'refused' && admission.beforeRule === change.beforeRule
                        : admission.after === 'refused' && admission.afterRule === change.afterRule),
            )
        )
            return [];
        const command = (id: string) => {
            const [aggregate, name] = id.split(':');
            return commandWording(model, { aggregate, command: name }, lang);
        };
        const before = decisionLabel(change.before, lang);
        const after = decisionLabel(change.after, lang);
        const beforeRule = ruleText(change.beforeRule, 'before');
        const afterRule = change.afterRule === change.beforeRule && beforeRule ? '' : ruleText(change.afterRule, 'after');
        const row = (text: string) => ({
            topic: change.topic,
            identity: change.identity,
            text,
        });
        if (lang === 'ja') {
            return [
                row(
                    `今回の変更前は、${command(first)}の後の${command(second)}${change.question === 'outcome' ? 'の結果' : ''}は${before}${beforeRule}でしたが、現在は${after}${afterRule}です。この変更は意図どおりですか？`,
                ),
            ];
        }
        const phrase = (decision: DecisionChange['before'], phase: 'before' | 'after') => {
            const past = phase === 'before';
            if (decision === 'open') return past ? 'had no settled answer' : 'has no settled answer';
            if (decision === 'notApplicable') return past ? 'did not need an outcome decision' : 'does not need an outcome decision';
            if (decision === 'required') return past ? 'was determined' : 'is determined';
            const label = {
                refused: 'refused',
                accepted: 'accepted',
                refusedWhen: 'refused under certain conditions',
                refusedOnChange: 'refused when it changed the value',
                acceptedWhen: 'accepted under certain conditions',
                availability: 'accepted by the modeled behavior',
            }[decision];
            return `${past ? 'was' : 'is'} ${label}`;
        };
        const subject = change.question === 'outcome' ? `the outcome of ${command(second)}` : command(second);
        return [
            row(
                `Before this change, after ${command(first)}, ${subject} ${phrase(change.before, 'before')}${beforeRule}; now it ${phrase(change.after, 'after')}${afterRule}. Is that intended?`,
            ),
        ];
    });
}

function requesterReviewText({ changes }: Review, lang: Lang) {
    const headings: Record<string, [string, string]> = {
        decision: ['Decision flips', '判断の変更'],
        refusalCatalog: ['Refusal catalog changes', '拒否理由一覧の変更'],
        obligation: ['Obligation changes', '追加判断の変更'],
        coverage: ['Coverage changes', '適用範囲の変更'],
        dependency: ['Dependency changes', '依存関係の変更'],
    } as const;
    const groups = new Map<string, Set<string>>();
    for (const change of changes) {
        if (change.kind === 'unresolved' && change.change === 'added') continue;
        const kind =
            change.kind === 'refusalReplacement' ? 'refusalCatalog' : change.kind === 'decision' && change.before === 'open' ? 'nowDecided' : change.kind;
        const group = groups.get(kind) ?? new Set<string>();
        group.add(reviewChangeText(change, lang, true));
        groups.set(kind, group);
    }
    return [...groups].map(([kind, group]) => {
        const heading = headings[kind]?.[lang === 'ja' ? 1 : 0];
        const entries = [...group];
        const visible = entries.slice(0, 5);
        if (entries.length > visible.length) visible.push(moreChanges(entries.length - visible.length, lang));
        return [...(heading ? [heading] : []), ...visible].join('\n');
    });
}

function reviewChangeText(change: Review['changes'][number], lang: Lang, compact = false): string {
    const ja = lang === 'ja';
    const shown = (id: string) => {
        const name = compact ? shortId(id) : displayCommand(id);
        return ja ? quote(name, lang) : name;
    };
    switch (change.kind) {
        case 'decision': {
            const title = change.before === 'open' ? (ja ? '未編集のルールで判断が確定' : 'Untouched rule now decides') : ja ? '判断の変更' : 'Decision flip';
            return `${title} · ${decisionChangeLine(change, lang, shown)}`;
        }
        case 'refusalIdentity': {
            const title = change.renamedTo ? (ja ? '拒否理由の改名' : 'Refusal reason renamed') : ja ? '拒否理由の削除' : 'Refusal reason removed';
            const id = change.renamedTo ? `${identifier(change.rule, lang)} → ${identifier(change.renamedTo, lang)}` : identifier(change.rule, lang);
            const commands = change.commands.map(shown).join(ja ? '、' : ', ');
            return `${title}: ${id}${commands ? (ja ? `（対象: ${commands}）` : `, returned by ${commands}`) : ''}`;
        }
        case 'refusalCatalog':
            return `${ja ? '拒否理由一覧' : 'Refusal catalog'} · ${shown(change.command)} · ${shown(change.rule)} ${changeLabel(change.change, lang)}`;
        case 'refusalReplacement':
            return `${ja ? '拒否理由の置き換え' : 'Refusal reason replaced'}: ${identifier(change.before, lang)} → ${identifier(change.after, lang)} · ${shown(change.command)} · ${quote(onOneLine(change.beforeReading), lang)} → ${quote(onOneLine(change.afterReading), lang)}`;
        case 'obligation': {
            const line = (change.after ?? change.before)!;
            const status = (line: Obligation) => (line.dischargedBy ? identifier(line.dischargedBy.clause, lang) : obligationStatus(line, lang));
            const transition =
                change.before && change.after && status(change.before) !== status(change.after) ? ` · ${status(change.before)} → ${status(change.after)}` : '';
            const previousDetail =
                !ja && !compact && change.before && change.after && change.before.detail !== change.after.detail ? ` · Base ${change.before.detail}` : '';
            const order = 'order' in change ? `${shown(change.order.first)} → ${shown(change.order.second)}` : shown(change.policy);
            return `${ja ? '追加判断' : 'Obligation'} ${changeLabel(change.change, lang)} · ${order} · ${obligationText(line, lang, compact)}${transition}${previousDetail}`;
        }
        case 'dependency':
            return dependencyChangeText(change, lang, compact);
        case 'reactionMarker':
            return reactionChangeText(change, lang);
        case 'unresolved':
            return `${ja ? '未解決の経路' : 'Unresolved trace'} ${changeLabel(change.change, lang)} · ${shown(change.topic)}${change.reason ? ` · ${change.reason}` : ''}`;
        case 'stormingConflict':
            return ja
                ? `S035 を検出 · ${shown(change.command)} はリアクションコマンドですが、ストーミングでは直接実行されています。`
                : `S035 added · ${change.message}`;
        case 'coverage': {
            const metric = ja ? (change.metric === 'bears' ? '書き込みが条件に影響' : '値の変更が必須') : change.metric;
            const value = (value: typeof change.before): string =>
                !ja
                    ? value === null
                        ? '—'
                        : JSON.stringify(value)
                    : value === null
                      ? '未評価'
                      : Array.isArray(value)
                        ? value.map((entry) => (entry === null ? '不明' : entry ? 'はい' : 'いいえ')).join('、')
                        : value
                          ? 'はい'
                          : 'いいえ';
            return `${ja ? '適用範囲の変更' : 'Coverage changed'} · ${shown(change.clause)} · ${shown(change.order.first)} → ${shown(change.order.second)} · ${metric} ${value(change.before)} → ${value(change.after)}`;
        }
    }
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
            `${topic.label} [${identifier(topic.id, lang)}]${affected ? ` · ${affected}` : ''}`,
            ...(base === undefined ? report.reactionAssumptions.map((assumption) => `  ${reactionAssumptionText(assumption, lang)}`) : []),
            ...(topic.related ?? []).map((id) => `  ${lang === 'ja' ? '関連' : 'related'}: ${identifier(id, lang)}`),
            ...topicQuestions(model, evidence, findingGroups, lang).flatMap((question, index) => markdownQuestion(question, '  ', `${index + 1}. `)),
            ...pathNotes(model, findings, lang).map((note) => `  ${note}`),
            ...details.map((detail) => `  ${detail}`),
            lang === 'ja' ? '  検出項目:' : '  findings:',
            ...findings.flatMap((finding) => findingText(finding, lang)),
            ...evidenceText(findingGroups, bindingPaths, rules, lang),
        );
        const { openItems, answeredItems } = topicResults[0];
        if (base !== undefined) {
            const changed = new Set(report.reactionChanges?.map(({ command }) => command));
            for (const assumption of report.reactionAssumptions) {
                if (!changed.has(assumption.command)) lines.push(`  ${reactionAssumptionText(assumption, lang)}`);
            }
        }
        lines.push(lang === 'ja' ? `未解決 ${openItems} 件、回答済み ${answeredItems} 件。` : `${openItems} open, ${answeredItems} answered.`);
    } else if (delta) {
        lines.push(`${delta.label} [${identifier(delta.id, lang)}]`);
    }
    for (const { topic, obligation } of report.externalReactions ?? []) {
        if (!current && !delta && !lines.length) lines.push(identifier(topic, lang));
        lines.push(`  ${obligationText({ ...obligation, closable: false }, lang)}`);
        for (const rule of obligation.nearMisses ?? [])
            lines.push(lang === 'ja' ? `    追加判断を解決できないルール ${quote(rule.id, lang)}` : `    Near miss ${rule.id} · ${rule.detail}`);
    }
    if (formatter) {
        lines.push('', lang === 'ja' ? `## ${quote(base!, lang)}からの変更` : `## Changes against ${base}`);
        lines.push(...new Set(review.changes.map((change) => reviewChangeText(change, lang))));
        if (delta) {
            const evidence = questions.flatMap(({ findings }) => findings);
            const { bindingPaths } = missingBindings(model, evidence, reviewedQuestions(review, delta.orders), lang);
            for (const path of unresolvedPaths) bindingPaths.add(path);
            lines.push(...formatter.renderTopic(delta, bindingPaths));
        }
        for (const { from, to } of topicChanges ?? [])
            lines.push(`${lang === 'ja' ? 'トピック識別子の変更' : 'Topic ID changed'}: ${identifier(from, lang)} → ${identifier(to, lang)}`);
        for (const item of gone ?? []) lines.push(goneText(item, lang));
        lines.push(
            ...countSection(lang === 'ja' ? '解消された項目' : 'Removed open items', itemCounts(removedItems?.filter(({ status }) => status === 'open')), lang),
        );
        for (const { id } of [...review.rules, ...review.ruleChanges]) rules.delete(id);
        lines.push(...formatter.finish());
    }
    if (rules.size) {
        lines.push(
            '',
            lang === 'ja' ? '## ルール' : '## Rules',
            ...[...rules.values()].map(({ id, label, reading }) => `- ${identifier(id, lang)} ${quote(label, lang)}${lang === 'en' ? ` — ${reading}` : ''}`),
        );
    }
    return lines;
}

export function compactTopicText(model: DomainModel, report: ReturnType<typeof decisions>, lang: Lang = 'en', actors?: ReadonlyMap<string, string>): string[] {
    const { topic, questions, findingGroups, topicResults, externalReactions, review, base, gone, removedItems } = report;
    const ja = lang === 'ja';
    const id = identifier(topic!, lang);
    const current = questions[0]?.topic;
    const label = current?.label ?? review?.topics[0]?.label ?? gone?.[0]?.question.topic.label;
    const lines = [label ? `${label} [${id}]` : id];
    const action = (name: string) => {
        const [aggregate, command] = name.split(':');
        return command ? commandWording(model, { aggregate, command }, lang) : wording(elementOf(model, name), localName(name), lang);
    };
    const requester = current && requesterTopic(model, current, questions, findingGroups, lang, actors);
    const prompts = requester?.questions.map(({ text }) => text) ?? [];
    const prompted = new Set(requester?.questions.flatMap(({ itemIds }) => itemIds));
    for (const { first, second, items } of orderGroups(findingGroups)) {
        const order = `${identifier(displayCommand(first), lang)} → ${identifier(displayCommand(second), lang)}`;
        const details = items.map(({ question, evidence, status }) => {
            const answers = new Set<string>();
            const reported = evidence.some(
                ({ result }) => result?.answer?.basis === 'stated' || result?.obligations?.some(({ closable, dischargedBy }) => !closable && !dischargedBy),
            );
            const itemStatus = status === 'open' ? (ja ? '未解決' : 'open') : reported ? (ja ? '報告対象' : 'reported') : ja ? '回答済み' : 'answered';
            for (const { result } of evidence) {
                const answer = result?.answer;
                if (!answer) continue;
                const { decision, rule, reading, unknownTerms, reach, basis } = answer;
                const outcome = decision === 'required' ? onOneLine(reading) : undefined;
                const unknown = unknownTerms?.length && `${ja ? '不明' : 'unknown'}: ${unknownTerms.map(onOneLine).join(', ')}`;
                const states = !outcome && question === 'outcome' && reach?.join(', ');
                answers.add(
                    [decisionLabel(decision, lang), rule && identifier(rule.id, lang), outcome, states, basis === 'stated' && (ja ? '明記' : 'stated'), unknown]
                        .filter(Boolean)
                        .join(' · '),
                );
            }
            if (answers.size && evidence.some(({ result }) => !result?.answer)) answers.add(decisionLabel('open', lang));
            return `${questionLabel(question, lang)} ${itemStatus}${answers.size ? ` · ${[...answers].join(' / ')}` : ''}`;
        });
        lines.push(`  ${order} · ${details.join(' | ')}`);
        const remaining = items.filter(({ evidence, id }) => !prompted.has(id) && evidence.some(({ result }) => !result?.answer));
        if (remaining.length) {
            prompts.push(
                requesterPrompt(
                    action(first),
                    action(second),
                    first === second,
                    remaining.some(({ question }) => question === 'admission'),
                    remaining.some(({ question }) => question === 'outcome'),
                    false,
                    lang,
                ),
            );
        }
    }
    if (prompts.length) {
        lines.push(ja ? '質問:' : 'Open questions:', ...new Set(prompts.map((text) => `  ${onOneLine(text)}`)));
        if (requester?.followUps.length) lines.push(`  ${ja ? '後続処理' : 'Follow-ups'} · ${requester.followUps.join(ja ? '、' : ', ')}`);
    }
    const skipped = new Set(
        questions.flatMap(({ findings }) =>
            findings.flatMap(({ paths }) =>
                paths.flatMap(({ unresolvedReason, reactionEmitter }) => {
                    const reason = unresolvedReason ?? (reactionEmitter && 'reason' in reactionEmitter ? reactionEmitter.reason : undefined);
                    return reason ? [skippedScenarioText(reason, lang)] : [];
                }),
            ),
        ),
    );
    const scenarioNotes = [...(requester?.details ?? []), ...skipped];
    if (scenarioNotes.length) lines.push(ja ? 'シナリオの注記:' : 'Scenario notes:', ...scenarioNotes.map((detail) => `  ${detail}`));
    const obligations = new Map<string, { kind: Obligation['kind']; rules: Set<string> }>();
    for (const obligation of [
        ...findingGroups.flatMap(({ evidence }) => evidence.flatMap(({ result }) => result?.obligations ?? [])),
        ...(externalReactions ?? []).map(({ obligation }) => ({ ...obligation, closable: false })),
    ]) {
        const { kind, detail, dischargedBy, nearMisses } = obligation;
        if (dischargedBy) continue;
        const line = ja
            ? `  ${obligationText(obligation, lang, true)} · ${onOneLine(obligationQuestion(model, obligation, lang))}`
            : `  ${kind} · ${obligationStatus(obligation, lang)} · ${onOneLine(detail)}`;
        const row = obligations.get(line) ?? { kind, rules: new Set<string>() };
        for (const { id } of nearMisses ?? []) row.rules.add(identifier(id, lang));
        obligations.set(line, row);
    }
    if (obligations.size) {
        lines.push(ja ? '残る追加判断:' : 'Remaining obligations:');
        for (const [line, { kind, rules }] of obligations) {
            const names = [...rules].join(ja ? '、' : ', ');
            const suffix = ja ? `ルール ${names} ではこの追加判断を解決できません` : `near miss ${names} · does not discharge ${kind}`;
            lines.push(names ? `${line} · ${suffix}` : line);
        }
    }
    if (topicResults[0]) {
        const { openItems, answeredItems } = topicResults[0];
        lines.push(ja ? `未解決 ${openItems} 件、回答済み ${answeredItems} 件。` : `${openItems} open, ${answeredItems} answered.`);
    }
    if (review) {
        const changes = decisionReviewSummary(report, review, lang).lines;
        const removed = countSection(ja ? '解消された項目' : 'Removed open items', itemCounts(removedItems?.filter(({ status }) => status === 'open')), lang);
        const goneLines = [
            ...new Set(
                (gone ?? []).map(({ reason }) =>
                    reason === 'rule-level-off' ? (ja ? 'ルール設定が無効' : 'rule level off') : ja ? 'モデルの変更' : 'model changed',
                ),
            ),
        ];
        if (changes.length || removed.length || goneLines.length)
            lines.push(
                ja ? `## ${quote(base!, lang)}からの変更` : `## Changes against ${base}`,
                ...changes,
                ...removed,
                ...(goneLines.length ? [`  ${ja ? '削除' : 'Gone'} (${goneLines.join(', ')})`] : []),
            );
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

export function openDecisionReport(report: ReturnType<typeof decisions>) {
    const item = ({ id, topic, first, second, question, alternative }: FindingGroup) => ({
        id,
        topic,
        first,
        second,
        question,
        ...(alternative && { alternative }),
    });
    return {
        onlyOpen: true as const,
        ...(report.base !== undefined && { base: report.base }),
        open: report.categories.open,
        ...(report.undecidedRules && { undecidedRules: report.undecidedRules }),
        failing: report.categories.failing,
        items: report.findingGroups.filter(({ status }) => status === 'open').map(item),
        lines: report.openLines ?? [],
        persistent: (report.persistent ?? []).map(item),
    };
}

export function decisionSummary(report: ReturnType<typeof decisions>, errors: boolean, lang: Lang = 'en', onlyOpen = false): string[] {
    const { open, reported, answered, stated, failing } = report.categories;
    const ruleQuestions = report.undecidedRules ?? [];
    const outsideRuleCount = ruleQuestions.filter(({ outsideChange }) => outsideChange).length;
    const openCount = open.reduce((count, row) => count + row.items, ruleQuestions.length - outsideRuleCount);
    const reportedLines = reported.filter((row) => row.kind === 'lines');
    const reportedCount = reportedLines.reduce((count, row) => count + row.lines, 0);
    const assumptionCount = reported.length - reportedLines.length;
    const reportedTotal = reportedCount + assumptionCount + (report.policyNarrowing?.length ?? 0);
    const persistent = report.persistent?.length ?? 0;
    const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`;
    const failNote = failing && !errors ? ` (${failing} fail this check)` : '';
    const ja = lang === 'ja';
    const next = ja ? '次の操作' : 'next';
    const reportedByTopic = new Map(reportedLines.map(({ topic, lines }) => [topic, lines]));
    const total = ja
        ? `判断: 未解決 ${openCount + persistent + outsideRuleCount} 件${failing && !errors ? ` (終了コード 1 の対象 ${failing} 件)` : ''}${onlyOpen ? '' : `、報告 ${reportedTotal} 件、回答済み ${answered} 件 (明記済み ${stated} 件)`}。`
        : `decisions: ${openCount + persistent + outsideRuleCount} open${failNote}${onlyOpen ? '' : `, ${reportedTotal} reported, ${answered} answered (${stated} stated)`}.`;
    const lines = [
        total,
        ...ruleQuestions.map(({ id, label, target, fail, outsideChange }) => {
            const status = outsideChange ? (ja ? ' · 変更範囲外' : ' · outside this change') : fail ? (ja ? ' [失敗]' : ' [fail]') : '';
            return `  ${ja ? '未解決' : 'open'}      ${id} · ${onOneLine(label)} · ${target.replace(/[:#]/g, '.')}${status}`;
        }),
        ...open.map(({ topic, items, lines, fail }) => {
            const reported = onlyOpen ? 0 : reportedByTopic.get(topic);
            reportedByTopic.delete(topic);
            const counts = [
                items && (ja ? `未解決 ${items} 件` : count(items, 'item')),
                lines && (ja ? `追加判断 ${lines} 行` : count(lines, 'line')),
                reported && (ja ? `報告 ${reported} 行` : `${reported} reported`),
            ];
            return `  ${ja ? '未解決' : 'open'}      ${identifier(topic, lang)}  ${counts.filter(Boolean).join(', ')}${fail ? (ja ? ' [失敗]' : ' [fail]') : ''}`;
        }),
    ];
    const base = report.base === undefined ? '' : ` --base ${report.base}`;
    const fix = ja ? '次の操作: 先にエラーを修正してください。' : 'next: fix errors first.';
    const ask = ja ? `次の操作: \`dt ask${base}\` で質問をまとめてください。` : `next: \`dt ask${base}\` for the open decisions.`;
    if (onlyOpen) {
        const outside = new Map<string, number>();
        for (const { topic } of report.persistent ?? []) outside.set(topic, (outside.get(topic) ?? 0) + 1);
        for (const [topic, items] of [...outside].sort(([a], [b]) => a.localeCompare(b))) {
            const id = identifier(topic, lang);
            lines.push(ja ? `  未解決      ${id}  変更範囲外に ${items} 件` : `  open      ${id}  ${count(items, 'item')} outside this change`);
        }
        if (errors) lines.push(fix);
        else if (openCount) lines.push(ask);
        return lines;
    }
    lines.push(
        ...[...reportedByTopic].map(
            ([topic, lines]) => `  ${ja ? '報告' : 'reported'}  ${identifier(topic, lang)}  ${lang === 'ja' ? `${lines} 行` : count(lines, 'line')}`,
        ),
    );
    const narrowing = report.policyNarrowing ?? [];
    for (const { policy, rows, rules } of narrowing) {
        lines.push(
            ja
                ? `  報告  ポリシー ${policy} の配信可能な範囲が縮小 · ${rows.length} 件 · ルール ${rules.join(', ')}`
                : `  reported  Policy ${policy} delivery narrowed · ${count(rows.length, 'route')} lost · blocked under ${rules.join(', ')}`,
            ...rows.slice(0, 3).map((row) => `    ${row}`),
        );
        if (rows.length > 3) lines.push(`    ${moreChanges(rows.length - 3, lang)}`);
    }
    if (report.base === undefined && report.reactionAssumptions.length) {
        lines.push(
            lang === 'ja'
                ? `  報告  リアクションコマンド ${report.reactionAssumptions.length} 件（直接実行の経路 ${distinctPathCount(report.prunedPaths)} 件を除外）`
                : `  reported  ${count(report.reactionAssumptions.length, 'reaction command')} relied on (${count(distinctPathCount(report.prunedPaths), 'direct path')} excluded)`,
        );
    }
    if (persistent) lines.push(lang === 'ja' ? `  未解決      変更範囲外に ${persistent} 件` : `  open      ${count(persistent, 'item')} outside this change`);
    const changed = report.review && decisionReviewSummary(report, report.review, lang);
    if (changed?.lines.length) lines.push(ja ? '変更:' : 'changed:', ...changed.lines);
    const unmatched = report.unmatchedRules.map(({ id }) => id).sort();
    if (unmatched.length) {
        lines.push(
            ja
                ? `対応する検出項目のないルール ${unmatched.length} 件 ${compactIds(
                      unmatched.map((id) => quote(id, lang)),
                      5,
                      lang,
                  )}`
                : `unmatched rules ${unmatched.length} ${compactIds(unmatched)}`,
            `${next}: \`dt show ${unmatched[0]}\``,
        );
    }
    if (errors) lines.push(fix);
    else if (openCount) {
        const note = reportedCount
            ? lang === 'ja'
                ? ' 報告行の詳細は `dt show <topic> --full` で確認してください。'
                : ' Quote the reported lines in your final report (`dt show <topic> --full`).'
            : '';
        lines.push(ask + note);
    } else if (reportedCount) {
        lines.push(
            lang === 'ja'
                ? '次の操作: `dt show <topic> --full` で報告行を確認してください。'
                : 'next: quote the reported lines in your final report (`dt show <topic> --full`).',
        );
    } else if (changed?.lines.length || narrowing.length) {
        const command = changed?.topic && !narrowing.length ? `dt show ${changed.topic}${base}` : `dt check${base} --json`;
        lines.push(`${next}: \`${command}\``);
    } else if (reported.length) {
        lines.push(
            lang === 'ja' ? '次の操作: `dt show <topic> --full` で報告内容を確認してください。' : 'next: `dt show <topic> --full` for the reported lines.',
        );
    }
    if (!errors && (openCount || reportedCount) && narrowing.some(({ rows }) => rows.length > 3)) {
        lines.push(`${next}: \`dt check${base} --json\` ${ja ? 'で配信範囲の縮小をすべて確認してください。' : 'for all narrowed delivery routes.'}`);
    }
    return lines;
}

const moreChanges = (count: number, lang: Lang) => (lang === 'ja' ? `ほか ${count} 件` : `+${count} more`);

function compactIds(ids: string[], limit = 5, lang: Lang = 'en', separator = ', '): string {
    const visible = ids.slice(0, limit).join(separator);
    return ids.length > limit ? `${visible} ${moreChanges(ids.length - limit, lang)}` : visible;
}

function decisionReviewSummary(report: ReturnType<typeof decisions>, review: Review, lang: Lang) {
    const ja = lang === 'ja';
    const lines: string[] = [];
    const add = (unit: string, japanese: string, ids: Iterable<string>, { limit = 5, plural = unit + 's', separator = ', ' } = {}) => {
        const distinct = [...new Set(ids)].sort();
        if (!distinct.length) return;
        const count = ja ? `${japanese} ${distinct.length} 件` : `${distinct.length} ${distinct.length === 1 ? unit : plural}`;
        lines.push(`  ${count}  ${compactIds(distinct, limit, lang, separator)}`);
    };
    const decisions = new Map(
        review.changes.flatMap((change) =>
            change.kind === 'decision' ? [[JSON.stringify([change.item, change.before, change.after, change.editedRule]), change] as const] : [],
        ),
    );
    const command = (id: string) => identifier(shortId(id), lang);
    for (const newlyDecided of [false, true]) {
        const entries = [...decisions.values()].filter(({ before }) => (before === 'open') === newlyDecided);
        const count = entries.length;
        if (!count) continue;
        const heading = newlyDecided
            ? ja
                ? `未編集のルールで判断が確定 ${count} 件`
                : `Untouched rule now decides (${count})`
            : ja
              ? `判断の変更 ${count} 件`
              : `${count} decision flip${count === 1 ? '' : 's'}`;
        const visible = entries.slice(0, 5);
        lines.push(
            `  ${heading}`,
            ...visible.map((change) => `    ${report.topic ? '' : `${identifier(change.topic, lang)} · `}${decisionChangeLine(change, lang, command)}`),
        );
        if (count > visible.length) lines.push(`    ${moreChanges(count - visible.length, lang)}`);
    }
    const reasons = review.changes.filter((change) => change.kind === 'refusalIdentity');
    add(
        'refusal reason renamed',
        '拒否理由の改名',
        reasons.flatMap(({ rule, renamedTo }) => (renamedTo ? [`${identifier(rule, lang)} → ${identifier(renamedTo, lang)}`] : [])),
        { plural: 'refusal reasons renamed' },
    );
    add(
        'refusal reason removed',
        '拒否理由の削除',
        reasons.flatMap(({ rule, renamedTo }) => (renamedTo ? [] : [identifier(rule, lang)])),
        { plural: 'refusal reasons removed' },
    );
    add(
        'refusal catalog change',
        '拒否理由一覧の変更',
        review.changes.flatMap((change) =>
            change.kind === 'refusalReplacement'
                ? [reviewChangeText(change, lang)]
                : change.kind === 'refusalCatalog'
                  ? [identifier(displayCommand(change.command), lang)]
                  : [],
        ),
    );
    for (const action of ['added', 'removed', 'changed'] as const) {
        add(
            `topic with obligation ${action}`,
            `追加判断の${changeLabel(action, lang)}`,
            review.changes.flatMap((change) => (change.kind === 'obligation' && change.change === action ? [identifier(change.topic, lang)] : [])),
            { plural: `topics with obligations ${action}` },
        );
    }
    const markers = review.changes.filter((entry) => entry.kind === 'reactionMarker');
    const plainAdditions = [];
    for (const marker of markers) {
        if (markers.length > 1 && !marker.before && marker.after && !marker.after.paths.length) {
            plainAdditions.push(identifier(displayCommand(marker.command), lang));
        } else {
            lines.push(`  ${reactionChangeText(marker, lang)}`);
        }
    }
    add('reaction marker added', 'リアクション指定の追加', plainAdditions, { limit: plainAdditions.length, plural: 'reaction markers added' });
    for (const action of ['added', 'removed'] as const) {
        add(
            `topic with unresolved trace ${action}`,
            `未解決の経路の${changeLabel(action, lang)}`,
            review.changes.flatMap((change) => (change.kind === 'unresolved' && change.change === action ? [identifier(change.topic, lang)] : [])),
            { plural: `topics with unresolved traces ${action}` },
        );
    }
    add(
        'new S035 conflict',
        '新たな S035 の矛盾',
        review.changes.flatMap((change) => (change.kind === 'stormingConflict' && change.elementId ? [identifier(change.elementId, lang)] : [])),
    );
    add(
        'coverage change',
        '適用範囲の変更',
        review.changes.flatMap((change) => (change.kind === 'coverage' ? [`${identifier(change.clause, lang)} · ${identifier(change.topic, lang)}`] : [])),
    );
    for (const action of ['added', 'removed', 'changed'] as const) {
        if (report.topic) {
            lines.push(
                ...new Set(
                    review.changes.flatMap((change) =>
                        change.kind === 'dependency' && change.change === action ? [`  ${dependencyChangeText(change, lang, true)}`] : [],
                    ),
                ),
            );
            continue;
        }
        add(
            `dependency entry ${action}`,
            `依存関係の${changeLabel(action, lang)}`,
            review.changes.flatMap((change) => {
                if (change.kind !== 'dependency' || change.change !== action) return [];
                const entry = change.change === 'removed' ? change.before : change.after;
                return [`${identifier(displayCommand(change.command), lang)} · ${entry.rule} · ${entry.clause} · ${entry.participant}`];
            }),
            { plural: `dependency entries ${action}`, separator: ' / ' },
        );
    }
    const topics = [
        ...report.questions.map(({ topic }) => topic.id),
        ...review.topics.map(({ id }) => id),
        ...(report.gone ?? []).map(({ question }) => question.topic.id),
        ...review.changes.flatMap((change) => ('topic' in change ? [change.topic] : [])),
    ].sort();
    add('topic', 'トピック', report.topic ? [] : topics.map((id) => identifier(id, lang)));
    add(
        'topic ID',
        'トピック識別子の変更',
        (report.topicChanges ?? []).map(({ from, to }) => `${identifier(from, lang)} → ${identifier(to, lang)}`),
        { limit: 2 },
    );
    add(
        'rule',
        'ルール',
        review.ruleChanges.map(({ id }) => identifier(id, lang)),
    );
    add(
        'binding',
        '紐付け',
        (report.bindingChanges ?? []).map(({ id }) => identifier(id, lang)),
    );
    return { lines, topic: topics[0] };
}
