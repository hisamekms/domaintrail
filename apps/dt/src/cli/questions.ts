import { elementOf, outcomePatternText, policyQuestions, type DomainModel, type PolicyQuestion } from '@domaintrail/modeling';
import { compareQuestions, questionKey, type DecisionTrailer, type ReportQuestion, type TouchReason } from './question-baseline.js';

type QuestionModel = Parameters<typeof compareQuestions>[0];
export interface QuestionOptions {
    all?: boolean;
    open?: boolean;
    ask?: boolean;
    json?: boolean;
    base?: string;
    failOnOpen?: boolean;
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
const answerText = (answer: NonNullable<PolicyQuestion['answer']>): string =>
    answer.kind === 'compensate' ? `by ${answer.policy}` : JSON.stringify(answer.reason);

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

function businessQuestion({ first, second, sameCommand, followUps, blocked }: BusinessOrder, lang: Lang): string {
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
        const outcome = pending || failure ? `よい場合、${failure}${pending ? '最終的にどうなっていればよいですか？' : '代わりにどうすべきですか？'}` : '';
        return [...(pendingList.length ? [opening, pending, ...pendingList] : [opening + pending]), question + outcome, ...blockedList].join(
            pendingList.length || blockedList.length ? '\n' : '',
        );
    }
    const opening = sameCommand ? `Suppose two ${first} actions happen at once.` : `Suppose ${first} has already been done.`;
    const question = sameCommand ? 'Should both be allowed?' : `Should ${second} still be allowed then?`;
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
    const outcome = failure
        ? ` If so, ${failure} ${pending ? 'What should the final outcome be?' : 'What should happen instead?'}`
        : pending
          ? ' If so, what should the final outcome be?'
          : '';
    const lead = pendingList.length ? [opening, pending, ...pendingList] : [pending ? `${opening} ${pending}` : opening];
    return [...lead, question + outcome, ...blockedList].join(pendingList.length || blockedList.length ? '\n' : ' ');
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

function emitterWording(model: DomainModel, { emittedBy, event }: PolicyQuestion, eventLabel: string, lang: Lang) {
    const groups = new Map<string, { label: string; details: string[] }>();
    for (const { aggregate, command } of emittedBy) {
        const source = elementOf(model, aggregate);
        if (source?.kind !== 'aggregate') continue;
        const emitting = source.commands.find(({ name }) => name === command);
        if (!emitting) continue;
        const name = wording(emitting, command, lang);
        const outcomes = [
            ...emitting.outcomes,
            ...source.kinds.flatMap(({ cases }) => cases.filter((entry) => entry.command === command).flatMap((entry) => entry.outcomes)),
        ];
        const direct = emitting.emits.filter((emit) => emit.event === event);
        const patterns = [
            ...direct.flatMap(({ when }) => (when ? [when] : [])),
            ...outcomes.flatMap(({ from, to, emits }) => emits.filter((emit) => emit.event === event).map(({ when }) => when ?? { from, to: [to] })),
        ];
        const conditions = [...new Set(patterns.map(outcomePatternText))].join(' or ');
        const suffix = direct.some(({ when }) => !when) || !conditions ? '' : ` emits ${eventLabel} when ${conditions}`;
        const group = groups.get(aggregate) ?? { label: wording(source, aggregate, lang), details: [] };
        group.details.push(`${name} [${command}]${suffix}`);
        groups.set(aggregate, group);
    }
    return [...groups].map(([id, group]) => `${group.label} [${id}] via ${group.details.join(' or ')}`).join(' or ');
}

function describeScenario(
    model: DomainModel,
    question: ReportQuestion,
    topic: Topic,
    lang: Lang,
    { related, unrecorded, review }: { related?: string[]; unrecorded?: boolean; review?: TopicReview } = {},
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
    const transitions = pairs.map(({ from, to, kind }) => `from ${state(from)} to ${state(to)} [${kind ? `kind ${kind}: ` : ''}${from} -> ${to}]`);
    const eventLabel = wording(elementOf(model, event), event, lang);
    const emitters = emitterWording(model, question, eventLabel, lang);
    const issuers = runByPolicies.length ? `; run by ${runByPolicies.join(', ')}` : '';
    const delivery = `${delivered} [${aggregate}.${command}]`;
    const emitting = topic.emitter && { aggregate: topic.emitter.aggregate, command: topic.emitter.command };
    const initiators = { competing: initiator, ...(emitting && { emitting }) };
    const competingFirst = describeOrder(model, question, initiators, 'competingFirst', lang);
    const emitterName = emitting ? commandName(emitting) : event;
    const names = emitterName < commandName(initiator) ? [competingFirst.second, competingFirst.first] : [competingFirst.first, competingFirst.second];
    return {
        ...finding,
        topic: { id: topic.id, label: names.join(' / '), ...(related?.length && { related }), ...review },
        ...(alsoIn.length && { alsoIn }),
        ...(unrecorded && { unrecorded: true as const }),
        initiators,
        policyLabel: label(elementOf(model, policy), policy),
        scenario:
            `${competing} [${aggregate}.${after}${issuers}] moves ${wording(target, aggregate, lang)} ${transitions.join(' or ')} before ${eventLabel} [${event}] is emitted, or between the event and the delivery of ${delivery}, which can then no longer run. ` +
            `${emitters ? `Emitters: ${emitters}.` : 'No modeled emitter.'}`,
        ask: {
            competingFirst: businessQuestion(competingFirst, lang),
            eventFirst: businessQuestion(describeOrder(model, question, initiators, 'eventFirst', lang), lang),
        },
    };
}

type Finding = ReturnType<typeof describeScenario>;

const section = ({ scope, affected }: Finding['topic']) => (scope === 'existing' ? (affected?.tier === 'weak' ? 'weak' : 'existing') : 'introduced');
const sectionOrder = { introduced: 0, existing: 1, weak: 2 };

function groupTopics(findings: Finding[]) {
    const topics = new Map<string, Finding[]>();
    for (const finding of findings) {
        const members = topics.get(finding.topic.id) ?? [];
        members.push(finding);
        topics.set(finding.topic.id, members);
    }
    return [...topics.values()]
        .map((findings) => ({
            topic: findings[0].topic,
            findings,
            open: findings.some(({ answer }) => !answer),
            unrecorded: findings.some(({ unrecorded }) => unrecorded),
        }))
        .sort(
            (a, b) =>
                sectionOrder[section(a.topic)] - sectionOrder[section(b.topic)] ||
                Number(b.open) - Number(a.open) ||
                (a.topic.id < b.topic.id ? -1 : a.topic.id > b.topic.id ? 1 : 0),
        );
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

export function questionReport(current: QuestionModel, options: QuestionOptions, baseline?: QuestionModel & { decisions: DecisionTrailer[] }) {
    const all = policyQuestions(current.model);
    const lang = options.lang ?? 'en';
    const comparison = baseline && compareQuestions(current, baseline, all);
    const related = relatedTopics(all);
    const currentTopicIds = new Set(all.flatMap(({ topics }) => topics.map(({ id }) => id)));
    const recordedTopicIds = new Set(baseline?.decisions.map(({ topic }) => topic));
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
        const tier = renamedFrom || reasons.some(({ kind, commands }) => kind === 'policy' || commands?.length) ? 'strong' : 'weak';
        reviews.set(id, {
            scope: renamedFrom || comparison?.previousTopicIds.has(id) ? 'existing' : 'introduced',
            ...(renamedFrom && { renamedFrom }),
            ...((renamedFrom || reasons.length) && { affected: { tier, reasons } }),
        });
    }
    const selected = comparison?.topicIds;
    const inScope = all.filter(({ topics }) => !selected || topics.some(({ id }) => selected.has(id)));
    const questions = inScope.flatMap((question) =>
        question.topics
            .filter(({ id }) => !selected || selected.has(id))
            .map((topic) => {
                const finding = comparison?.changed.get(questionKey(question));
                const unrecorded = finding && hasNewAnswer(finding) && !recordedTopicIds.has(topic.id);
                return describeScenario(current.model, finding ?? question, topic, lang, {
                    related: related.get(topic.id),
                    unrecorded,
                    review: reviews.get(topic.id),
                });
            }),
    );
    const topics = groupTopics(questions);
    const openTopics = topics.filter(({ open }) => open).length;
    const open = inScope.filter(({ answer }) => !answer).length;
    const answers = { accept: 0, prevent: 0, compensate: 0 };
    for (const { answer } of inScope) if (answer) answers[answer.kind]++;
    return {
        questions: topics.filter(({ open, unrecorded }) => !options.open || open || unrecorded).flatMap(({ findings }) => findings),
        totals: {
            topics: topics.length,
            openTopics,
            answeredTopics: topics.length - openTopics,
            scenarios: inScope.length,
            open,
            untouchedOpen: all.filter(({ answer }) => !answer).length - open,
            answered: inScope.length - open,
            answers,
        },
        ...(baseline &&
            comparison &&
            options.base !== undefined && {
                base: options.base,
                gone: comparison.gone
                    .filter(({ question }) => !options.open || !question.answer)
                    .flatMap(({ question, reason }) =>
                        question.topics.map((topic) => ({ question: describeScenario(baseline.model, question, topic, lang), reason })),
                    ),
                decisions: baseline.decisions.map((decision) => ({
                    ...decision,
                    ...(!currentTopicIds.has(decision.topic) && { unknownTopic: true as const }),
                })),
                topicChanges: comparison.topicChanges,
            }),
    };
}

function topicQuestions(model: DomainModel, findings: Finding[], lang: Lang): string[] {
    const byOrder = new Map<string, BusinessOrder>();
    for (const finding of findings) {
        const { competing, emitting } = finding.initiators;
        const emitterName = emitting ? commandName(emitting) : finding.event;
        const competingName = commandName(competing);
        for (const order of orders) {
            const first = order === 'competingFirst' ? competingName : emitterName;
            const key = emitterName === competingName ? order : first;
            const next = describeOrder(model, finding, finding.initiators, order, lang);
            const existing = byOrder.get(key);
            if (existing) {
                for (const reaction of next.followUps) existing.followUps.add(reaction);
                for (const [reaction, blockers] of next.blocked) {
                    const merged = existing.blocked.get(reaction) ?? new Set<string>();
                    for (const blocker of blockers) merged.add(blocker);
                    existing.blocked.set(reaction, merged);
                }
            } else {
                byOrder.set(key, next);
            }
        }
    }
    // Match the topic heading's qualified-name order. For a repeated command,
    // ask about the competing action first.
    return [...byOrder].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, order]) => businessQuestion(order, lang));
}

function directCalls(model: DomainModel, findings: Finding[], lang: Lang): string[] {
    return [
        ...new Set(
            findings.flatMap(({ aggregate, after, initiators }) => {
                const competing = { aggregate, command: after };
                if (commandName(competing) === commandName(initiators.competing)) return [];
                const direct = commandWording(model, competing, lang);
                const initiator = commandWording(model, initiators.competing, lang);
                return [
                    lang === 'ja'
                        ? `${direct}は、${initiator}の後続処理としても、単独でも実行できます。`
                        : `${direct} can also be called directly, not only after ${initiator}.`,
                ];
            }),
        ),
    ].sort();
}

function proposals(model: DomainModel, findings: Finding[], lang: Lang): string[] {
    return [
        ...new Set(
            findings.flatMap(({ answer, ...finding }) => {
                if (!answer) return [];
                const reaction = commandWording(model, finding, lang);
                const competing = commandWording(model, { aggregate: finding.aggregate, command: finding.after }, lang);
                const compensation = answer.kind === 'compensate' ? wording(elementOf(model, answer.policy), localName(answer.policy), lang) : undefined;
                if (lang === 'ja') {
                    const proposal =
                        answer.kind === 'compensate'
                            ? `${compensation}で対応する。`
                            : `${answer.kind === 'accept' ? '後続処理を省く' : 'この組み合わせを防ぐ'}（${onOneLine(answer.reason)}）。`;
                    return [`${competing}の後に${reaction}を実行できない場合、${proposal}`];
                }
                const proposal =
                    answer.kind === 'compensate'
                        ? `follow up with ${compensation}.`
                        : `${answer.kind === 'accept' ? 'leave the follow-up step undone' : 'prevent this sequence'} (${onOneLine(answer.reason)}).`;
                return [`If ${reaction} cannot be done after ${competing}, ${proposal}`];
            }),
        ),
    ];
}

const proposalHeading = (lang: Lang) => (lang === 'ja' ? '開発者の提案（確認または修正してください）' : "The developer's proposal — confirm or change");
const openStatus = (lang: Lang) => (lang === 'ja' ? '未回答' : 'open');
const unrecordedStatus = (lang: Lang) => (lang === 'ja' ? '回答済み・決定の記録なし' : 'answered, no recorded decision');

const noTopics = (lang: Lang) => (lang === 'ja' ? '確認が必要なトピックはありません。' : 'No topics to review.');

function scopedSections<T extends { topic: Finding['topic'] }>(items: T[], render: (item: T) => string[], lang: Lang, openIds?: Set<string>): string[] {
    if (!items.length) return [noTopics(lang), ''];
    const headings = {
        introduced: lang === 'ja' ? '今回の変更で新たに生じたトピック' : 'Introduced by this change',
        existing: lang === 'ja' ? '今回の変更が影響する既存のトピック' : 'Existing topics this change affects',
        weak:
            lang === 'ja'
                ? openIds
                    ? '今回変更した集約の未回答トピック（一度だけ質問し、回答済みのものは表示しません）'
                    : '今回変更した集約のトピック'
                : openIds
                  ? 'Open topics on aggregates this change touched (asked once; answered topics stop appearing)'
                  : 'Topics on aggregates this change touched',
        record: lang === 'ja' ? '記録が必要な回答' : 'Answers to record',
    };
    const sections = items.map((item) => {
        const key = section(item.topic);
        return { item, key: key === 'weak' && openIds && !openIds.has(item.topic.id) ? 'record' : key };
    });
    return (['introduced', 'existing', 'weak', 'record'] as const).flatMap((key) => {
        const entries = sections.filter((entry) => entry.key === key);
        if (!entries.length) return [];
        return [`## ${headings[key]}`, '', ...entries.flatMap(({ item }) => [...render(item), ''])];
    });
}

export function scopedQuestionBlockers(report: ReturnType<typeof questionReport>, lang: Lang = 'en'): string[] {
    const ask =
        lang === 'ja'
            ? '依頼者に質問し、モデルの `after K:` に回答を書き、決定トレーラーを追加してください。'
            : 'Ask the requester, write the answer into the model (`after K:`), and add the decision trailer.';
    const record = lang === 'ja' ? '決定トレーラーを追加してください。' : 'Add the decision trailer.';
    return groupTopics(report.questions).flatMap(({ topic, open, unrecorded }) => {
        const statuses = [...(open ? [openStatus(lang)] : []), ...(unrecorded ? [unrecordedStatus(lang)] : [])];
        return statuses.length ? [`${topic.id} — ${statuses.join(' / ')}. ${open ? ask : record}`] : [];
    });
}

function hasNewAnswer({ answer, change }: Pick<ReportQuestion, 'answer' | 'change'>): boolean {
    return !!answer && (change === 'new' || change === 'answer-added' || change === 'answer-changed');
}

function latestDecision(decisions: DecisionTrailer[], topicIds: Set<string>): DecisionTrailer | undefined {
    // Git lists commits newest first. Within a commit, the last matching group wins.
    const newest = decisions.find(({ topic }) => topicIds.has(topic));
    return newest && decisions.findLast(({ commit, topic }) => commit === newest.commit && topicIds.has(topic));
}

export function questionSheet(
    model: DomainModel,
    { questions, base, decisions }: ReturnType<typeof questionReport>,
    lang: Lang = 'en',
    earlierDecisions: DecisionTrailer[] = [],
) {
    const topics = groupTopics(questions);
    const recorded = new Set(decisions?.map(({ topic }) => topic));
    const items = topics.flatMap(({ topic, findings, open, unrecorded }) => {
        const confirmation = !open && !unrecorded && topic.scope === 'existing' && topic.affected?.tier === 'strong' && !findings.some(hasNewAnswer);
        if (!open && !unrecorded && !confirmation) return [];
        const ids = new Set([topic.id, ...(topic.renamedFrom ?? [])]);
        if (confirmation && latestDecision(decisions ?? [], ids)) return [];
        const earlier = confirmation ? latestDecision(earlierDecisions, ids) : undefined;
        const pending = findings.filter(({ answer, unrecorded }) => !answer || unrecorded);
        const direct = confirmation ? [] : directCalls(model, findings, lang);
        return [
            {
                topic,
                questions: earlier ? [] : topicQuestions(model, confirmation ? findings : pending, lang),
                proposals: !confirmation && recorded.has(topic.id) ? [] : proposals(model, open || confirmation ? findings : pending, lang),
                ...(confirmation && { confirmation: earlier ? { asked: earlier.asked, answer: earlier.answer } : {} }),
                ...(direct.length && { direct }),
            },
        ];
    });
    const confirm =
        base === undefined ? topics.filter(({ open }) => !open).map(({ topic, findings }) => ({ topic, proposals: proposals(model, findings, lang) })) : [];
    return { items, ...(confirm.length && { confirm }) };
}

function markdownQuestion(question: string, indent: string, marker: string): string[] {
    const [first, ...rest] = question.split('\n');
    return [indent + marker + first, ...rest.map((line) => `${indent}${' '.repeat(marker.length)}${line}`)];
}

const topicReference = ({ label, id }: Finding['topic']) => `${label} (ref: ${id})`;

function reasonText({ kind, name, commands }: TouchReason, lang: Lang): string {
    const qualified = commands?.map((command) => `${name}.${command}`).join(', ');
    if (lang === 'ja') return qualified ? `コマンド ${qualified} を変更` : `${kind === 'policy' ? 'ポリシー' : '集約'} ${name} を変更`;
    if (qualified) return `${commands?.length === 1 ? 'command' : 'commands'} ${qualified} changed`;
    return kind === 'policy' ? `policy ${name} changed` : `another part of aggregate ${name} changed`;
}

function affectedText({ affected, renamedFrom }: Finding['topic'], lang: Lang): string | undefined {
    if (!affected) return undefined;
    const renames = renamedFrom?.join(', ');
    const reasons = affected.reasons.map((reason) => reasonText(reason, lang));
    if (renames) reasons.unshift(lang === 'ja' ? `既存（${renames} から改名）` : `existing (renamed from ${renames})`);
    const tier = lang === 'ja' ? (affected.tier === 'strong' ? '強' : '弱') : affected.tier;
    return `${lang === 'ja' ? '影響' : 'affected'}: ${tier} — ${[...new Set(reasons)].join(lang === 'ja' ? '、' : ', ')}`;
}

function sheetChanges(model: DomainModel, topic: Finding['topic'], lang: Lang): string[] {
    if (!topic.affected) return [];
    const changes = topic.affected.reasons.flatMap(({ kind, name, commands }) => {
        if (commands) return commands.map((command) => commandWording(model, { aggregate: name, command }, lang)).map(changed);
        const subject = wording(elementOf(model, name), localName(name), lang);
        return [kind === 'policy' ? changed(subject) : lang === 'ja' ? `今回の変更は${subject}に関係します。` : `This change touched ${subject}.`];
    });
    if (!changes.length) changes.push(lang === 'ja' ? 'このトピックで扱う操作が変わりました。' : 'The actions in this topic changed.');
    return [...new Set(changes)];

    function changed(subject: string): string {
        return lang === 'ja' ? `${subject}が変わりました。` : `${subject} changed.`;
    }
}

export function sheetText(
    model: DomainModel,
    { items, confirm }: ReturnType<typeof questionSheet>,
    { base, lang = 'en' }: QuestionOptions,
    findings: Finding[],
): string[] {
    if (!items.length && !confirm?.length) {
        return [noTopics(lang)];
    }
    const numbers = new Map(items.map(({ topic }, index) => [topic.id, index + 1]));
    const render = ({ topic, questions, proposals, direct, confirmation }: (typeof items)[number]) => {
        const number = `${numbers.get(topic.id)}. `;
        const indent = ' '.repeat(number.length);
        const confirmEarlier = lang === 'ja' ? '以前の回答が引き続き有効か確認してください。' : 'Please confirm the earlier answer still holds.';
        return [
            number + topicReference(topic),
            ...sheetChanges(model, topic, lang).map((change) => `${indent}- ${change}`),
            ...(confirmation ? [`${indent}- ${confirmEarlier}`] : []),
            ...(confirmation?.asked === undefined || confirmation.answer === undefined
                ? []
                : [
                      ...markdownQuestion(quote(confirmation.asked, lang), indent, lang === 'ja' ? '- 記録された質問: ' : '- Recorded Question: '),
                      ...markdownQuestion(quote(confirmation.answer, lang), indent, lang === 'ja' ? '- 記録された回答: ' : '- Recorded Answer: '),
                  ]),
            ...questions.flatMap((question) => markdownQuestion(question, indent, '- ')),
            ...(direct?.length ? [`${indent}- ${direct.join(lang === 'ja' ? '' : ' ')}`] : []),
            ...(proposals.length
                ? [
                      `${indent}- ${confirmation ? (lang === 'ja' ? 'モデルの回答' : 'Model answer') : proposalHeading(lang)}`,
                      ...proposals.map((proposal) => `${indent}  - ${proposal}`),
                  ]
                : []),
            ...(topic.related ?? []).flatMap((id) => {
                const related = numbers.get(id);
                return related === undefined ? [] : [`${indent}- ${lang === 'ja' ? '関連' : 'related'}: ${related}`];
            }),
        ];
    };
    const lines =
        base === undefined
            ? items.flatMap((item) => [...render(item), ''])
            : [
                  lang === 'ja'
                      ? '既存のトピックも含め、以下のすべての項目を質問してください。今回の変更で、既存のトピックでも起こることが変わり得ます。'
                      : 'Ask every item below, including existing topics, because this change can alter how they play out.',
                  '',
                  ...scopedSections(items, render, lang, new Set(findings.filter(({ answer }) => !answer).map(({ topic }) => topic.id))),
              ];
    if (confirm?.length) {
        lines.push(
            lang === 'ja' ? '提案を確認してください' : 'Please confirm these proposals',
            '',
            ...confirm.map(({ topic, proposals }) => `- ${topicReference(topic)} — ${proposals.join(' ')}`),
        );
    } else if (lines.at(-1) === '') {
        lines.pop();
    }
    return lines;
}

function goneText({ question }: { question: Finding }): string {
    const { policy, event, aggregate, command, after, file, line } = question;
    return `Gone (model changed): ${policy} (when ${event} -> ${aggregate}.${command}, after ${after})  ${file}:${line}`;
}

function findingText(question: Finding, options: QuestionOptions, lang: Lang): string[] {
    const { policy, policyLabel, scenario, after, answer, change, previousAnswer, touchedBy, file, line } = question;
    const touchReasons = touchedBy?.map(({ kind, name, commands }) => {
        const detail = commands ? ` (${commands.length === 1 ? 'command' : 'commands'} ${commands.join(', ')})` : '';
        return `${kind === 'policy' ? 'policy' : 'aggregate'} ${name} changed${detail}`;
    });
    const touchDetail = touchReasons?.length ? `: ${touchReasons.join('; ')}` : '';
    const changeText = {
        new: 'new',
        touched: `${answer ? 'touched, answered' : 'touched'}${touchDetail}`,
        'answer-added': `answered since ${options.base}`,
        'answer-changed': 'answer changed',
        reopened: 'reopened',
    };
    const decisionStatus = question.unrecorded ? ` · ${unrecordedStatus(lang)}` : '';
    const prefix = change ? `[${changeText[change]}${decisionStatus}] ` : '';
    const previous = previousAnswer ? ` (was ${previousAnswer.kind} ${answerText(previousAnswer)})` : '';
    const resolution = answer ? `${answer.kind} ${answerText(answer)}` : 'open';
    return [
        `    - ${prefix}${quote(policyLabel, lang)} [${policy}]  ${file}:${line}  after ${after}: ${resolution}${previous}`,
        ...(!answer || options.all ? [`      ${scenario}`] : []),
        ...(question.alsoIn ?? []).map((id) => `      also in topic ${id}`),
    ];
}

export function questionText(
    model: DomainModel,
    { questions, totals, base, gone, decisions, topicChanges }: ReturnType<typeof questionReport>,
    options: QuestionOptions,
): string[] {
    const lines: string[] = [];
    if (base !== undefined) lines.push(`State-transition conflicts against base ${base}:`, '');
    const lang = options.lang ?? 'en';
    const topics = groupTopics(questions);
    const render = ({ topic, findings, open, unrecorded }: (typeof topics)[number]) => {
        const status = open ? openStatus(lang) : unrecorded ? unrecordedStatus(lang) : lang === 'ja' ? '回答済み' : 'answered';
        const affected = affectedText(topic, lang);
        return [
            `${topic.label} [${topic.id}] — ${status}`,
            ...(affected ? [`  ${affected}`] : []),
            ...topicQuestions(model, findings, lang).flatMap((question, index) => markdownQuestion(question, '  ', `${index + 1}. `)),
            ...directCalls(model, findings, lang).map((note) => `  ${note}`),
            ...(unrecorded
                ? [
                      `  ${proposalHeading(lang)}`,
                      ...proposals(
                          model,
                          findings.filter((finding) => finding.unrecorded),
                          lang,
                      ).map((proposal) => `    - ${proposal}`),
                  ]
                : []),
            ...(topic.related ?? []).map((id) => `  related: ${id}`),
            '  findings:',
            ...findings.flatMap((finding) => findingText(finding, options, lang)),
        ];
    };
    lines.push(...(base === undefined ? topics.flatMap(render) : scopedSections(topics, render, lang)));
    for (const { from, to } of topicChanges ?? []) lines.push(`Topic ID changed: ${from} → ${to}`);
    for (const item of gone ?? []) lines.push(goneText(item));
    if (decisions?.length) {
        const byTopic = new Map<string, NonNullable<typeof decisions>>();
        for (const decision of decisions) {
            const group = byTopic.get(decision.topic) ?? [];
            group.push(decision);
            byTopic.set(decision.topic, group);
        }
        lines.push('Recorded decisions:');
        for (const [topic, group] of byTopic) {
            lines.push(`  ${topic}${group[0].unknownTopic ? ' (unknown topic)' : ''}`);
            for (const { commit, answer } of group) lines.push(`    ${commit.slice(0, 12)} ${answer.replaceAll('\n', '\n    ')}`);
        }
    }
    const { accept, prevent, compensate } = totals.answers;
    const untouched = totals.untouchedOpen ? ` (${totals.untouchedOpen} other open scenarios outside the topics touched since base ${base})` : '';
    lines.push(
        `${totals.topics} ${totals.topics === 1 ? 'topic' : 'topics'} (${totals.openTopics} open, ${totals.answeredTopics} answered), ` +
            `${totals.scenarios} ${totals.scenarios === 1 ? 'scenario' : 'scenarios'} (${totals.open} open, ${totals.answered} answered: ${accept} accept, ${prevent} prevent, ${compensate} compensate)${untouched}. State-transition conflicts only. See \`dt guide questions\`.`,
    );
    return lines;
}
