import { elementOf, outcomePatternText, policyQuestions, type DomainModel, type PolicyQuestion } from '@domaintrail/modeling';
import { compareQuestions, type GoneQuestion, type ReportQuestion } from './question-baseline.js';

type QuestionModel = Parameters<typeof compareQuestions>[0];
export interface QuestionOptions {
    all?: boolean;
    open?: boolean;
    json?: boolean;
    base?: string;
    failOnOpen?: boolean;
}

export function questionReport(current: QuestionModel, options: QuestionOptions, baseline?: QuestionModel) {
    const all = policyQuestions(current.model);
    const comparison = baseline && compareQuestions(current, baseline, all);
    const inScope: ReportQuestion[] = comparison ? comparison.changed : all;
    const open = inScope.filter(({ answer }) => !answer);
    const answered = inScope.filter(({ answer }) => answer);
    const answers = { accept: 0, prevent: 0, compensate: 0 };
    for (const { answer } of answered) answers[answer!.kind]++;
    return {
        questions: (options.open ? open : [...open, ...answered]).map((question) => describeScenario(current.model, question)),
        totals: {
            policies: new Set(inScope.map(({ policy }) => policy)).size,
            open: open.length,
            untouchedOpen: comparison?.untouchedOpen ?? 0,
            answered: answered.length,
            answers,
        },
        ...(baseline &&
            comparison &&
            options.base !== undefined && {
                base: options.base,
                gone: comparison.gone
                    .filter(({ question }) => !options.open || !question.answer)
                    .map(({ question, reason }) => ({ question: describeScenario(baseline.model, question), reason })),
            }),
    };
}

const onOneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();
const label = (item: { label?: string; name: string } | undefined, fallback: string): string => onOneLine(item?.label || item?.name || fallback);
const wording = (item: { label?: string; name: string } | undefined, fallback: string): string => `“${label(item, fallback)}”`;
const answerText = (answer: NonNullable<PolicyQuestion['answer']>): string =>
    answer.kind === 'compensate' ? `by ${answer.policy}` : JSON.stringify(answer.reason);

function emitterWording(model: DomainModel, { emittedBy, event }: PolicyQuestion, eventLabel: string) {
    const groups = new Map<string, { label: string; names: string[]; details: string[] }>();
    for (const { aggregate, command } of emittedBy) {
        const source = elementOf(model, aggregate);
        if (source?.kind !== 'aggregate') continue;
        const emitting = source.commands.find(({ name }) => name === command);
        if (!emitting) continue;
        const name = wording(emitting, command);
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
        const group = groups.get(aggregate) ?? { label: wording(source, aggregate), names: [], details: [] };
        group.names.push(name);
        group.details.push(`${name} [${command}]${suffix}`);
        groups.set(aggregate, group);
    }
    return {
        names: [...groups.values()].map((group) => `${group.names.join(' or ')} on ${group.label}`).join(' or '),
        details: [...groups].map(([id, group]) => `${group.label} [${id}] via ${group.details.join(' or ')}`).join(' or '),
    };
}

function describeScenario(model: DomainModel, question: ReportQuestion) {
    const { policy, event, aggregate, command, after, pairs, runByPolicies } = question;
    const target = elementOf(model, aggregate);
    const competing = wording(target?.kind === 'aggregate' ? target.commands.find(({ name }) => name === after) : undefined, after);
    const delivered = wording(target?.kind === 'aggregate' ? target.commands.find(({ name }) => name === command) : undefined, command);
    const state = (name: string) => wording(target?.kind === 'aggregate' ? target.states.find((s) => s.name === name) : undefined, name);
    const transitions = pairs.map(({ from, to, kind }) => `from ${state(from)} to ${state(to)} [${kind ? `kind ${kind}: ` : ''}${from} -> ${to}]`);
    const destination = [...new Set(pairs.map(({ to }) => state(to)))].join(' or ');
    const eventLabel = wording(elementOf(model, event), event);
    const emitters = emitterWording(model, question, eventLabel);
    const issuers = runByPolicies.length ? `; run by ${runByPolicies.join(', ')}` : '';
    const delivery = `${delivered} [${aggregate}.${command}]`;
    const subject = emitters.names ? `${emitters.names} still succeed` : 'the event still occur';
    return {
        ...question,
        policyLabel: label(elementOf(model, policy), policy),
        scenario:
            `${competing} [${aggregate}.${after}${issuers}] moves ${wording(target, aggregate)} ${transitions.join(' or ')} before ${eventLabel} [${event}] is emitted, or between the event and the delivery of ${delivery}, which is then rejected. ` +
            `${emitters.details ? `Emitters: ${emitters.details}.` : 'No modeled emitter.'}`,
        ask: {
            emitting: `After ${competing}, with ${wording(target, aggregate)} now ${destination}, may ${subject}?`,
            rejected: `If so, what should happen when ${delivered} is rejected?`,
        },
    };
}

function goneText({ question }: GoneQuestion): string {
    const { policy, event, aggregate, command, after, file, line } = question;
    return `Gone (model changed): ${policy} (when ${event} -> ${aggregate}.${command}, after ${after})  ${file}:${line}`;
}

export function questionText({ questions, totals, base, gone }: ReturnType<typeof questionReport>, options: QuestionOptions): string[] {
    const lines: string[] = [];
    if (base !== undefined) lines.push(`State-transition conflicts against base ${base}:`);
    for (const question of questions) {
        const { policy, policyLabel, scenario, ask, after, answer, change, previousAnswer, touchedBy, file, line } = question;
        const touchReasons = touchedBy?.map(({ kind, name, commands }) => {
            const detail = commands ? ` (${commands.length === 1 ? 'command' : 'commands'} ${commands.join(', ')})` : '';
            return `${kind === 'policy' ? 'policy' : 'aggregate'} ${name} changed${detail}`;
        });
        const touchDetail = touchReasons?.length ? `: ${touchReasons.join('; ')}` : '';
        const changeText = {
            new: 'new',
            touched: `${answer ? 'touched, answered' : 'touched'}${touchDetail}`,
            'answer-added': `answered since ${base}`,
            'answer-changed': 'answer changed',
            reopened: 'reopened',
        };
        const prefix = change ? `[${changeText[change]}] ` : '';
        const location = `${file}:${line}`;
        const previous = previousAnswer ? ` (was ${previousAnswer.kind} ${answerText(previousAnswer)})` : '';
        const confirm = change === 'touched' ? 'confirm the answer still holds.' : 'confirm with the requester if it is a business decision.';
        if (answer && !options.all) {
            const status = change === 'touched' || change === 'answer-added' ? answer.kind : `answered (${answer.kind}):`;
            lines.push(`${prefix}${policy}  ${location}  after ${after}: ${status} ${answerText(answer)}${previous}; ${confirm}`);
        } else {
            const resolution = answer ? `${answer.kind} ${answerText(answer)}${previous}; ${confirm}` : 'accept "…" | prevent "…" | compensate by <Policy>';
            lines.push(
                `${prefix}“${policyLabel}” [${policy}]  ${location}${!answer ? previous : ''}`,
                `  Scenario: ${scenario}`,
                `  Ask: (a) ${ask.emitting} (b) ${ask.rejected}`,
                `  Answer (b) in the model: after ${after}: ${resolution}`,
            );
        }
    }
    for (const item of gone ?? []) lines.push(goneText(item));
    if (questions.some(({ emittedBy, answer }) => emittedBy.length && (!answer || options.all))) {
        lines.push('If (a) is no, guard the emitter with the target aggregate’s fact passed as a parameter or verified type. See `dt guide verified`.');
    }
    const { accept, prevent, compensate } = totals.answers;
    const untouched = totals.untouchedOpen
        ? ` (${totals.untouchedOpen} other open scenarios not touched since base ${base}; run \`dt questions --open\` to list them)`
        : '';
    lines.push(
        `${totals.open} open, ${totals.answered} answered (${accept} accept, ${prevent} prevent, ${compensate} compensate) in ${totals.policies} ${totals.policies === 1 ? 'policy' : 'policies'}${untouched}. State-transition conflicts only. See \`dt guide questions\`.`,
    );
    return lines;
}
