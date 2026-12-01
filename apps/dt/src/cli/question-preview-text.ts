import { allFieldsOf, elementOf, type DeliveryPreview, type DomainModel, type WindowPreview } from '@domaintrail/modeling';
import { proseName } from './question-wording.js';

type Lang = 'en' | 'ja';
type Label = (id: string) => string;

export function quoteAnswerNote(lang: Lang): string {
    return lang === 'ja' ? '（モデルに記録できません。回答を報告に引用してください）' : ' (cannot be recorded in the model — quote the answer in your report)';
}

function effectField(model: DomainModel, aggregate: string, name: string, lang: Lang): string {
    const owner = elementOf(model, aggregate);
    const field = owner && allFieldsOf(owner).find((entry) => entry.name === name);
    const type = field?.type;
    const item = type?.kind === 'ref' ? elementOf(model, type.ref) : undefined;
    const fallback = item?.label || proseName(name);
    if (lang === 'ja' && type?.kind === 'primitive' && type.name === 'Timestamp' && owner?.kind === 'aggregate') {
        const state = owner.states.find(({ fields }) => fields.some((entry) => entry.name === name));
        if (!field?.label && state?.label) return `「${state.label}」の時刻`;
    }
    const text = (field?.label || fallback).replace(/\s+/g, ' ').trim();
    return lang === 'ja' ? `「${text}」` : `“${text}”`;
}

export function timingQuestion(model: DomainModel, second: string, windows: WindowPreview[], label: Label, lang: Lang): string {
    const unique = (values: string[]) => [...new Set(values)];
    const separator = lang === 'ja' ? '、' : ', ';
    const steps = unique(windows.flatMap(({ pending }) => pending.map((delivery) => label(delivery[2])))).join(separator);
    const quantities = windows.flatMap(({ downstream }) =>
        downstream.flatMap(([command, fields]) =>
            fields.map((field) => {
                const aggregate = command.split(':')[0];
                const lines = effectField(model, aggregate, field, lang);
                return lang === 'ja' ? `${label(command)}での${lines}ごとの数量` : `units per line for ${label(command)} from ${lines}`;
            }),
        ),
    );
    const named = new Map(
        windows.flatMap(({ fields }) => fields.map(([aggregate, field]) => [JSON.stringify([aggregate, field]), { aggregate, field }] as const)),
    );
    const titles = [...named.values()].map(({ aggregate, field }) => effectField(model, aggregate, field, lang));
    const fields = [...named.values()].map(({ aggregate, field }, index) => {
        const owner = elementOf(model, aggregate);
        const entry = owner && allFieldsOf(owner).find(({ name }) => name === field);
        const title = titles[index];
        const ambiguous = titles.indexOf(title) !== titles.lastIndexOf(title);
        const name = ambiguous ? (lang === 'ja' ? `${label(aggregate)}の${title}` : `${title} on ${label(aggregate)}`) : title;
        return { name, collection: entry && ['many', 'nonEmpty'].includes(entry.cardinality) };
    });
    const collections = unique(fields.flatMap(({ name, collection }) => (collection ? [name] : [])));
    const values = unique(fields.flatMap(({ name, collection }) => (collection ? [] : [name])));
    const entries = collections.length
        ? [lang === 'ja' ? `${collections.join(separator)}の明細と値` : `entries and values in ${collections.join(separator)}`]
        : [];
    const effects = unique([...values, ...entries, ...windows.flatMap(({ emits }) => emits.map(label)), ...quantities]).join(separator);
    const conditional = windows.some((window) => window.conditional);
    return lang === 'ja'
        ? `${conditional ? '実行が認められる場合、' : '両方が成功する場合、'}${effects}を含め、どうあるべきですか？ （甲）${second}の完了時、（乙）後続処理（${steps}）の完了後。`
        : `${conditional ? `Where ${second} goes ahead` : 'If both succeed'}, what should happen (a) when ${second} completes and (b) after follow-ups (${steps}), including ${effects}?`;
}

export function deliveryEffects(model: DomainModel, preview: DeliveryPreview, label: Label, lang: Lang): string {
    const aggregate = preview.delivery[2].split(':')[0];
    const owner = elementOf(model, aggregate);
    const state = (id: string) => {
        const text = (owner?.kind === 'aggregate' && owner.states.find(({ name }) => name === id)?.label) || proseName(id);
        return lang === 'ja' ? `「${text}」` : text;
    };
    const transitions = preview.transitions.flatMap(([, , from, to]) => {
        if (to && from !== to) return [from ? `${state(from)} → ${state(to)}` : state(to)];
        return from ? [lang === 'ja' ? `${state(from)}の場合` : `while ${state(from)}`] : [];
    });
    const fields = preview.fields.map((field) => effectField(model, aggregate, field, lang));
    const events = preview.events.map(({ id, subscribers }) => {
        const steps = [...new Set(subscribers.map((delivery) => label(delivery[2])))].join(lang === 'ja' ? '、' : ', ');
        if (!steps) return label(id);
        return lang === 'ja' ? `${steps}が待つ通知${label(id)}は未送信` : `${label(id)} would not reach ${steps}`;
    });
    const effects = [...new Set([...transitions, ...fields, ...events])].join(lang === 'ja' ? '、' : ', ');
    const entered = preview.enteredState ? `${state(preview.enteredState)} · ` : '';
    const note = preview.events.some(({ subscribers }) => subscribers.length) ? quoteAnswerNote(lang) : '';
    return entered + effects + note;
}
