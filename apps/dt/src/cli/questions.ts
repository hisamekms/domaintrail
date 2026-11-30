import { elementOf, policyQuestions, type DomainModel, type PolicyQuestion } from '@domaintrail/modeling';
import { modelFindingGroups, topicFindings, type FindingGroup } from './question-items.js';
import { bindingChangesText, compareBindings } from './question-bindings.js';
import { compareQuestions, questionKey, type ReportQuestion, type TouchReason } from './question-baseline.js';

type QuestionModel = Parameters<typeof compareQuestions>[0];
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
    const allGroups = [...(comparison?.currentItems ?? modelFindingGroups(all)).values()];
    const groups = allGroups.filter(({ topic }) => !selected || selected.has(topic));
    const persistent = allGroups.filter(({ id }) => comparison && !comparison.affectedItems.has(id));
    return {
        questions: topics.flatMap(({ findings }) => findings),
        findingGroups: groups,
        totals: { topics: topics.length, scenarios: inScope.length, items: groups.length },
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

function topicQuestions(model: DomainModel, findings: Scenario[], lang: Lang): string[] {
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
        items: groupTopics(report.questions).map(({ topic, findings }) => ({
            topic,
            questions: topicQuestions(model, findings, lang),
            paths: pathNotes(model, findings, lang),
        })),
        ...(report.base !== undefined && { base: report.base, bindingChanges: report.bindingChanges, persistent: itemCounts(report.persistent) }),
    };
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
    const render = ({ topic, questions, paths }: (typeof items)[number]) => {
        const number = `${numbers.get(topic.id)}. `;
        const indent = ' '.repeat(number.length);
        return [
            number + topicReference(topic),
            ...sheetChanges(model, topic, lang).map((change) => `${indent}- ${change}`),
            ...questions.flatMap((question) => markdownQuestion(question, indent, '- ')),
            ...paths.map((path) => `${indent}- ${path}`),
            ...(topic.related ?? []).flatMap((id) => {
                const related = numbers.get(id);
                return related === undefined ? [] : [`${indent}- ${lang === 'ja' ? '関連' : 'Related topic'} ${related}`];
            }),
        ];
    };
    const lines = base === undefined ? (items.length ? items.flatMap((item) => [...render(item), '']) : [noTopics(lang)]) : scopedSections(items, render, lang);
    if (lines.at(-1) === '') lines.pop();
    return [...lines, ...bindingChangesText(bindingChanges), ...persistentText(persistent, lang)];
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

export function questionText(
    model: DomainModel,
    { questions, totals, base, gone, topicChanges, bindingChanges, removedItems, persistent }: ReturnType<typeof questionReport>,
    options: QuestionOptions,
): string[] {
    const lines: string[] = [];
    if (base !== undefined) lines.push(`State-transition conflicts against base ${base}:`, '');
    const lang = options.lang ?? 'en';
    const topics = groupTopics(questions);
    const render = ({ topic, findings }: (typeof topics)[number]) => {
        const affected = affectedText(topic, lang);
        return [
            `${topic.label} [${topic.id}]`,
            ...(affected ? [`  ${affected}`] : []),
            ...(topic.related ?? []).map((id) => `  related: ${id}`),
            ...topicQuestions(model, findings, lang).flatMap((question, index) => markdownQuestion(question, '  ', `${index + 1}. `)),
            ...pathNotes(model, findings, lang).map((note) => `  ${note}`),
            '  findings:',
            ...findings.flatMap((finding) => findingText(finding, lang)),
        ];
    };
    lines.push(...(base === undefined ? topics.flatMap(render) : scopedSections(topics, render, lang)));
    for (const { from, to } of topicChanges ?? []) lines.push(`Topic ID changed: ${from} → ${to}`);
    for (const item of gone ?? []) lines.push(goneText(item));
    lines.push(...bindingChangesText(bindingChanges));
    lines.push(...countSection(lang === 'ja' ? '解消された項目' : 'Removed open items', itemCounts(removedItems), lang));
    lines.push(...persistentText(itemCounts(persistent), lang));
    lines.push(
        `${totals.topics} ${totals.topics === 1 ? 'topic' : 'topics'}, ` +
            `${totals.scenarios} ${totals.scenarios === 1 ? 'scenario' : 'scenarios'}, ${totals.items} open items. State-transition conflicts only. See \`dt guide questions\`.`,
    );
    return lines;
}
