import { elementOf, policyQuestions, questionAnswers, type DomainModel, type PolicyQuestion } from '@domaintrail/modeling';
import { modelFindingGroups, topicFindings, type FindingGroup } from './question-items.js';
import { bindingChangesText, compareBindings } from './question-bindings.js';
import { compareQuestions, questionKey, type ReportQuestion, type TouchReason } from './question-baseline.js';

type QuestionModel = Parameters<typeof compareQuestions>[0] & {
    diagnostics?: readonly { severity: string; elementId?: string }[];
};
export interface QuestionOptions {
    ask?: boolean;
    json?: boolean;
    base?: string;
    failOnTopics?: boolean;
    lang?: 'ja' | 'en';
}

type CommandRef = PolicyQuestion['initiator'];
type Topic = PolicyQuestion['topics'][number];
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

type Lang = NonNullable<QuestionOptions['lang']>;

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
    question: Pick<PolicyQuestion, 'event' | 'aggregate' | 'command' | 'after'>,
    initiators: { competing: CommandRef; emitting?: CommandRef },
    order: Order,
    lang: Lang,
): BusinessOrder {
    const competing = commandWording(model, initiators.competing, lang);
    const emitting = initiators.emitting
        ? commandWording(model, initiators.emitting, lang)
        : wording(elementOf(model, question.event), localName(question.event), lang);
    const reaction = commandWording(model, question, lang);
    const blocker = commandWording(model, { aggregate: question.aggregate, command: question.after }, lang);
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

export function questionReport(current: QuestionModel, options: QuestionOptions, baseline?: QuestionModel) {
    const all = policyQuestions(current.model);
    const lang = options.lang ?? 'en';
    const comparison = baseline && compareQuestions(current, baseline, all);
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
    const selected = comparison?.topicIds;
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
    const invalid = new Set(current.diagnostics?.flatMap(({ severity, elementId }) => (severity === 'error' && elementId ? [elementId] : [])));
    const coverage = questionAnswers(current.model, current.sourceModel, invalid);
    const allGroups = [...modelFindingGroups(all, coverage).values()];
    const groups = allGroups.filter(({ topic }) => !selected || selected.has(topic));
    const persistent = allGroups.filter(({ id, status }) => comparison && status === 'open' && !comparison.affectedItems.has(id));
    const topicResults = topics.map(({ topic, findings }) => {
        const items = groups.filter((group) => group.topic === topic.id);
        const openItems = items.filter(({ status }) => status === 'open').length;
        return { topic: topic.id, label: topic.label, openItems, answeredItems: items.length - openItems, scenarios: findings.length };
    });
    return {
        questions: topics.flatMap(({ findings }) => findings),
        findingGroups: groups,
        totals: { topics: topics.length, scenarios: inScope.length, items: groups.length },
        topicResults,
        unmatchedRules: coverage.unmatched(),
        ...(baseline &&
            comparison &&
            options.base !== undefined && {
                base: options.base,
                gone: comparison.gone.flatMap(({ question, reason }) =>
                    question.topics.map((topic) => ({ question: describeScenario(baseline.model, question, topic, lang), reason })),
                ),
                topicChanges: comparison.topicChanges,
                bindingChanges: compareBindings(baseline.model, current.model),
                affectedItemIds: [...comparison.affectedItems].sort(),
                removedItems: comparison.removedItems,
                removedFindings: referencedFindings(comparison.previous, comparison.removedItems),
                persistent,
                persistentFindings: referencedFindings(
                    all,
                    persistent.filter(({ topic }) => !comparison.topicIds.has(topic)),
                ),
            }),
    };
}

function referencedFindings(questions: PolicyQuestion[], items: FindingGroup[]) {
    const ids = new Set(items.flatMap(({ evidence }) => evidence.map(({ findingId }) => findingId)));
    return questions.flatMap(({ findings }) => findings.filter(({ id }) => ids.has(id)));
}

function topicQuestions(model: DomainModel, findings: Scenario[], items: FindingGroup[], lang: Lang): string[] {
    const byOrder = new Map<string, { wording: BusinessOrder; admission: boolean; outcome: boolean }>();
    const allOpen = items.every(({ evidence }) => evidence.every(({ result }) => !result?.answer));
    const open = items.filter(({ status }) => status === 'open');
    for (const finding of findings) {
        for (const evidence of finding.findings) {
            for (const path of allOpen ? evidence.paths.slice(0, 1) : evidence.paths) {
                for (const order of orders) {
                    const pathFirst = order === 'competingFirst';
                    const matching = open.filter((item) =>
                        item.evidence.some(
                            ({ findingId, pathId, order: direction, result }) =>
                                findingId === evidence.id && pathId === path.id && direction === (pathFirst ? 'pathFirst' : 'emitterFirst') && !result?.answer,
                        ),
                    );
                    if (!matching.length) continue;
                    const { emitting } = finding.initiators;
                    const emitterName = emitting ? commandName(emitting) : finding.event;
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
    }
    return [...byOrder].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, row]) => businessQuestion(row.wording, lang, row.admission, row.outcome));
}

function pathNotes(model: DomainModel, scenarios: Scenario[], lang: Lang): string[] {
    const paths = new Map<string, string>();
    for (const { findings } of scenarios) {
        for (const { paths: findingPaths } of findings) {
            for (const { id, kind, initiator, edges } of findingPaths) {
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
                paths.set(id, [note, ...suffix].join(' → '));
            }
        }
    }
    return [...paths.values()];
}

const noTopics = (lang: Lang) => (lang === 'ja' ? '確認が必要なトピックはありません。' : 'No topics to review.');

function scopedSections<T extends { topic: Scenario['topic'] }>(items: T[], render: (item: T) => string[], lang: Lang): string[] {
    if (!items.length) return [noTopics(lang), ''];
    const headings = {
        introduced: lang === 'ja' ? '今回の変更で新たに生じたトピック' : 'Introduced by this change',
        existing: lang === 'ja' ? '今回の変更が影響する既存のトピック' : 'Existing topics this change affects',
    };
    return (['introduced', 'existing'] as const).flatMap((key) => {
        const entries = items.filter(({ topic }) => topic.scope === key);
        return entries.length ? [`## ${headings[key]}`, '', ...entries.flatMap((item) => [...render(item), ''])] : [];
    });
}

export function questionSheet(model: DomainModel, report: ReturnType<typeof questionReport>, lang: Lang = 'en') {
    return {
        items: groupTopics(report.questions)
            .filter(({ topic }) => report.topicResults.some((result) => result.topic === topic.id && result.openItems))
            .map(({ topic, findings }) => {
                const groups = report.findingGroups.filter((item) => item.topic === topic.id);
                const details = missingBindings(model, findings, groups, lang).details;
                return {
                    topic,
                    questions: topicQuestions(model, findings, groups, lang),
                    paths: pathNotes(model, findings, lang),
                    ...(details.length && { details }),
                };
            }),
        ...(report.base !== undefined && { base: report.base, bindingChanges: report.bindingChanges, persistent: itemCounts(report.persistent) }),
    };
}

function missingBindings(model: DomainModel, scenarios: Scenario[], groups: FindingGroup[], lang: Lang) {
    const openPaths = new Set(
        groups.flatMap(({ evidence }) => evidence.flatMap(({ findingId, pathId, result }) => (result?.answer ? [] : [`${findingId}/${pathId}`]))),
    );
    const bindingPaths = new Set<string>();
    const details = new Set<string>();
    for (const { findings } of scenarios) {
        for (const { id, edge, paths } of findings) {
            for (const path of paths) {
                const relation = path.targetRelation;
                const key = `${id}/${path.id}`;
                if (relation.kind === 'sameInstance' || !openPaths.has(key)) continue;
                bindingPaths.add(key);
                const subject = wording(elementOf(model, edge.target.aggregate), localName(edge.target.aggregate), lang);
                if (relation.kind === 'possiblyDifferent') {
                    const root = wording(elementOf(model, relation.root), localName(relation.root), lang);
                    details.add(
                        lang === 'ja'
                            ? `同じ${root}でも、後続処理は別々の${subject}に対して行われることがあります。`
                            : `The follow-up actions can affect different ${subject} records for the same ${root}.`,
                    );
                    continue;
                }
                const event = wording(elementOf(model, edge.event), localName(edge.event), lang);
                details.add(
                    lang === 'ja'
                        ? `${event}がどの${subject}に関する出来事か、現在のモデルでは特定できません。`
                        : `The model cannot tell which ${subject} the event ${event} concerns.`,
                );
            }
        }
    }
    return { bindingPaths, details: [...details] };
}

function markdownQuestion(question: string, indent: string, marker: string): string[] {
    const [first, ...rest] = question.split('\n');
    return [indent + marker + first, ...rest.map((line) => `${indent}${' '.repeat(marker.length)}${line}`)];
}

const topicReference = ({ label, id }: Scenario['topic']) => `${label} (ref: ${id})`;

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

function sheetChanges(model: DomainModel, topic: Scenario['topic'], lang: Lang): string[] {
    if (!topic.affected) return [];
    const changes = topic.affected.reasons.flatMap(({ kind, name, commands }) => {
        if (commands) return commands.map((command) => commandWording(model, { aggregate: name, command }, lang)).map(changed);
        const subject = wording(elementOf(model, name), localName(name), lang);
        return [kind === 'policy' ? changed(subject) : lang === 'ja' ? `今回の変更は${subject}に関係します。` : `This change touched ${subject}.`];
    });
    if (!changes.length) changes.push(lang === 'ja' ? 'このトピックの検出内容が変わりました。' : 'The findings for this topic changed.');
    return [...new Set(changes)];

    function changed(subject: string): string {
        return lang === 'ja' ? `${subject}が変わりました。` : `${subject} changed.`;
    }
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

function persistentText(counts: ReturnType<typeof itemCounts> = [], lang: Lang) {
    return countSection(lang === 'ja' ? '引き続き未回答の項目' : 'Persistent open items', counts, lang);
}

export function sheetText(
    model: DomainModel,
    { items, persistent, bindingChanges }: ReturnType<typeof questionSheet>,
    { base, lang = 'en' }: QuestionOptions,
): string[] {
    const numbers = new Map(items.map(({ topic }, index) => [topic.id, index + 1]));
    const render = ({ topic, questions, paths, details }: (typeof items)[number]) => {
        const number = `${numbers.get(topic.id)}. `;
        const indent = ' '.repeat(number.length);
        return [
            number + topicReference(topic),
            ...sheetChanges(model, topic, lang).map((change) => `${indent}- ${change}`),
            ...questions.flatMap((question) => markdownQuestion(question, indent, '- ')),
            ...paths.map((path) => `${indent}- ${path}`),
            ...(details ?? []).flatMap((detail) => markdownQuestion(detail, indent, '- ')),
            ...(topic.related ?? []).flatMap((id) => {
                const related = numbers.get(id);
                return related === undefined
                    ? []
                    : [
                          `${indent}- ${lang === 'ja' ? '関連' : 'Related topic'} ${related}${lang === 'ja' ? '（同じ事例を扱うトピック）' : ' (covers the same scenario)'}`,
                      ];
            }),
        ];
    };
    const lines = base === undefined ? (items.length ? items.flatMap((item) => [...render(item), '']) : [noTopics(lang)]) : scopedSections(items, render, lang);
    if (lines.at(-1) === '') lines.pop();
    const bindings = bindingChanges?.length
        ? [
              lang === 'ja'
                  ? `どの対象に後続処理を行うかに関する設定が${bindingChanges.length}件変わりました。`
                  : `Binding changes affected how follow-up actions find their targets (${bindingChanges.length} changes).`,
          ]
        : [];
    return [...lines, ...bindings, ...persistentText(persistent, lang)];
}

function goneText({ question }: { question: Scenario }): string {
    const { policy, event, aggregate, command, after, file, line } = question;
    return `Gone (model changed): ${policy} (when ${event} -> ${aggregate}.${command}, after ${after})  ${file}:${line}`;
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

function evidenceText(groups: FindingGroup[], bindingPaths: ReadonlySet<string>): string[] {
    return groups.flatMap(({ first, second, question, status, evidence }) => {
        const entries = new Set<string>();
        const rules = new Map<string, { heading: string; details: Set<string> }>();
        for (const { result, findingId, pathId } of evidence) {
            const answer = result?.answer;
            if (answer) {
                entries.add(
                    `${answer.rule ? `${answer.rule.id} “${answer.rule.label}” — ` : ''}${answer.reading} (${answer.assurance}${answer.witness ? `, ${answer.witness}` : ''})`,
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
                const rule = rules.get(id) ?? { heading: `Related rule ${id} “${label}” — ${reading}`, details: new Set() };
                rule.details.add(detail);
                rules.set(id, rule);
            }
        }
        for (const { heading, details } of rules.values()) {
            entries.add(`${heading} (${[...details].join('. ')})${status === 'open' ? '; question open' : ''}`);
        }
        return entries.size
            ? [`  ${first} → ${second} · ${question} · ${status}`, ...[...entries].flatMap((entry) => entry.split('\n').map((line) => `    ${line}`))]
            : [];
    });
}

export function questionText(
    model: DomainModel,
    {
        questions,
        totals,
        topicResults,
        findingGroups,
        unmatchedRules,
        base,
        gone,
        topicChanges,
        bindingChanges,
        removedItems,
        persistent,
    }: ReturnType<typeof questionReport>,
    options: QuestionOptions,
): string[] {
    const lines: string[] = [];
    if (base !== undefined) lines.push(`State-transition conflicts against base ${base}:`, '');
    const lang = options.lang ?? 'en';
    const open = topicResults.filter(({ openItems }) => openItems);
    const closed = topicResults.filter(({ openItems }) => !openItems);
    const topics = groupTopics(questions).filter(({ topic }) => open.some((result) => result.topic === topic.id));
    const render = ({ topic, findings }: (typeof topics)[number]) => {
        const affected = affectedText(topic, lang);
        const groups = findingGroups.filter((item) => item.topic === topic.id);
        const { details, bindingPaths } = missingBindings(model, findings, groups, lang);
        return [
            `${topic.label} [${topic.id}]`,
            ...(affected ? [`  ${affected}`] : []),
            ...(topic.related ?? []).map((id) => `  related: ${id}`),
            ...topicQuestions(model, findings, groups, lang).flatMap((question, index) => markdownQuestion(question, '  ', `${index + 1}. `)),
            ...pathNotes(model, findings, lang).map((note) => `  ${note}`),
            ...details.map((detail) => `  ${detail}`),
            '  findings:',
            ...findings.flatMap((finding) => findingText(finding, lang)),
            ...evidenceText(groups, bindingPaths),
        ];
    };
    lines.push(...(base === undefined ? topics.flatMap(render) : scopedSections(topics, render, lang)));
    if (!totals.topics && base === undefined) lines.push('No finding detected.');
    if (closed.length) {
        lines.push(
            '',
            '## Answered topics',
            ...closed.map(({ topic, label, answeredItems }) => `- ${label} [${topic}] · ${answeredItems} answered items (stated, not tested)`),
        );
    }
    if (unmatchedRules.length) {
        lines.push('', '## Rules with no matching finding', ...unmatchedRules.map(({ id, label, reading }) => `- ${id} “${label}” — ${reading}`));
    }
    for (const { from, to } of topicChanges ?? []) lines.push(`Topic ID changed: ${from} → ${to}`);
    for (const item of gone ?? []) lines.push(goneText(item));
    lines.push(...bindingChangesText(bindingChanges));
    lines.push(...countSection(lang === 'ja' ? '解消された項目' : 'Removed open items', itemCounts(removedItems), lang));
    lines.push(...persistentText(itemCounts(persistent), lang));
    lines.push(
        `${open.length} ${open.length === 1 ? 'topic' : 'topics'}${closed.length ? ` open, ${closed.length} closed` : ''}, ` +
            `${totals.scenarios} ${totals.scenarios === 1 ? 'scenario' : 'scenarios'}, ${open.reduce((sum, row) => sum + row.openItems, 0)} open items. State-transition conflicts only. See \`dt guide questions\`.`,
    );
    return lines;
}
