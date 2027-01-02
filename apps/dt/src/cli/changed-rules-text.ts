import type { ChangedRules } from '@domaintrail/modeling';
import { ruleExcerpts } from './rule-excerpts.js';

type Entry = ChangedRules['entries'][number];

const callerLimit = 6;
const kinds = { added: '追加', removed: '削除', changed: '変更', renamed: '改名・移動' };
const compatibility = {
    en: { equivalent: undefined, strengthened: 'accepts less', relaxed: 'accepts more', breaking: 'breaking', unknown: undefined },
    ja: { equivalent: undefined, strengthened: '受け入れる範囲が狭い', relaxed: '受け入れる範囲が広い', breaking: '互換性を損なう', unknown: undefined },
};
const declarations = { aggregate: '集約', command: 'コマンド', function: '関数' };
const summaryLabels = [
    ['command', 'command', 'コマンド'],
    ['requires', 'requirement', '事前条件'],
    ['changes', 'assigned value', '代入値'],
    ['invariant', 'invariant', '不変条件'],
    ['ensures', 'postcondition', '事後条件'],
    ['select', 'selection', '選択条件'],
] as const;

type RuleEntry = Extract<Entry, { rule: string }>;
type Result = RuleEntry['comparison'];
const detailLabels = {
    en: { label: 'label', description: 'description', parameters: 'parameters', result: 'return type', externalReason: 'external check', error: 'error' },
    ja: { label: 'ラベル', description: '説明', parameters: 'パラメーター', result: '戻り値の型', externalReason: '外部チェック', error: 'エラー' },
};
const reasons = {
    'missing-expression': ['an expression is missing in one revision', '片方のリビジョンに式がありません'],
    'invalid-snapshot': ['a snapshot has errors', 'スナップショットにエラーがあります'],
    'changed-types': ['input or result types changed', '入力または結果の型が変わりました'],
    'missing-input': ['an input is missing in one revision', '片方のリビジョンに入力がありません'],
    'unsupported-expression': ['the comparison does not support this expression or its constraints', 'この式または制約は比較に未対応です'],
    budget: ['comparison budget reached', '比較の計算量の上限に達しました'],
    undecided: ['no proof or verified example was found', '証明または検証済みの例が得られませんでした'],
};

const constructs = {
    quantifier: ['uses a quantifier', '量化式を使用しています'],
    'regular-expression': ['uses a regular expression', '正規表現を使用しています'],
    arithmetic: ['uses unsupported arithmetic', '比較に未対応の算術式を使用しています'],
    rounding: ['uses rounding', '丸めを使用しています'],
    'numeric-literal': ['uses a numeric literal outside the comparison range', '比較範囲外の数値リテラルを使用しています'],
    'rule-clause': ['reads a participant state or change', '参加者の状態または変更を参照しています'],
    'aggregate-match': ['reads or matches an aggregate', '集約の読み取りまたはパターン照合を使用しています'],
    'structural-comparison': ['uses a structural value comparison or projection', '値の構造比較またはフィールド参照を使用しています'],
    'input-constraint': ['an input constraint could not be verified', '入力の制約を検証できませんでした'],
    'opaque-operation': ['the result depends on an unevaluated operation', '結果が評価できない演算に依存しています'],
    expression: ['uses an unsupported expression', '比較に未対応の式を使用しています'],
} satisfies Record<NonNullable<Extract<Result, { kind: 'not-compared' }>['construct']>, [string, string]>;

const compactEquivalent = (entry: Entry) => 'rule' in entry && entry.comparison.kind === 'same' && entry.detailChanges.length === 0;

function resultText(result: Result, rule: string, ja: boolean, separator: string): string {
    if (result.kind === 'not-compared') {
        const reason = result.construct ? constructs[result.construct] : reasons[result.reason];
        return ja ? `結果は未比較（${reason[1]}）` : `result not compared (${reason[0]})`;
    }
    const domain = result.domain && (ja ? '（両方のリビジョンで有効な入力に限る）' : ' (among inputs valid in both revisions)');
    if (result.kind === 'same') return (ja ? 'すべての入力で同じ結果' : 'same result for every input') + (domain ?? '');
    const { inputs, before, after } = result.example;
    const condition = rule !== 'function' && rule !== 'changes';
    const literal = (value: (typeof inputs)[number]['value']) =>
        value !== null && typeof value === 'object'
            ? 'enum' in value
                ? value.enum
                : 'decimal' in value
                  ? value.decimal
                  : ja
                    ? 'あり'
                    : 'present'
            : JSON.stringify(value);
    const valueText = (value: typeof before) =>
        condition && typeof value === 'boolean' ? (ja ? (value ? '受理' : '拒否') : value ? 'accepted' : 'refused') : literal(value);
    const assignment = inputs.map(({ name, value }) => `${name} = ${literal(value)}`).join(separator);
    const where = assignment ? `${assignment}${ja ? ' で ' : ': '}` : '';
    return `${ja ? '入力例' : 'one example'}${domain ?? ''}${ja ? '：' : ': '}${where}${valueText(before)} → ${valueText(after)}`;
}

function callerText(callers: RuleEntry['callers'], ja: boolean, separator: string): string[] {
    const same = callers.filter(({ comparison }) => comparison.kind === 'same');
    const examples = callers.filter(({ comparison }) => comparison.kind === 'different');
    const unknown = callers.filter(({ comparison }) => comparison.kind === 'not-compared');
    const lines = examples.map(({ id, comparison, rule }) => `    ${id} — ${resultText(comparison, rule, ja, separator)}`);
    if (same.length) {
        const reason = same.some(({ comparison }) => comparison.kind === 'same' && comparison.domain)
            ? ja
                ? '（一部は両方で有効な入力に限る）'
                : ' (some limited to inputs valid in both revisions)'
            : '';
        lines.push(
            ja
                ? `    すべての入力で同じ結果の呼び出し元 ${same.length} 件${reason}`
                : `    ${same.length} caller${same.length === 1 ? '' : 's'} with the same result for every input${reason}`,
        );
    }
    if (unknown.length) {
        const names = unknown
            .slice(0, callerLimit)
            .map(({ id }) => id)
            .join(separator);
        const remaining = unknown.length - callerLimit;
        const more = remaining > 0 ? (ja ? `、ほか ${remaining} 件` : `, … (${remaining} more)`) : '';
        lines.push(`    ${ja ? '変更のない呼び出し元' : 'Unchanged callers'}: ${names}${more}`);
    }
    return lines;
}

function entryText(entry: Entry, base: string | undefined, lang: 'en' | 'ja') {
    const ja = lang === 'ja';
    const separator = ja ? '、' : ', ';
    const { id, at, kind } = entry;
    const location = `${at.file}:${at.start.line}:${at.start.column}`;
    const baseNote = kind === 'removed' && (ja ? `比較元 ${base ?? ''}`.trimEnd() : `base ${base ?? ''}`.trimEnd());
    const whole = 'declaration' in entry ? entry.declaration : entry.rule === 'function' && (kind === 'added' || kind === 'removed') ? 'function' : undefined;
    const change = whole ? (ja ? `${declarations[whole]}の${kinds[kind]}` : `${kind === 'added' ? 'new' : 'removed'} ${whole}`) : ja ? kinds[kind] : kind;
    if ('declaration' in entry) {
        const counts = summaryLabels.flatMap(([key, singular, japanese]) => {
            const count = entry.counts[key];
            return count ? [ja ? `${japanese} ${count} 件` : `${count} ${singular}${count === 1 ? '' : 's'}`] : [];
        });
        const status = [change, baseNote].filter(Boolean).join(separator);
        return [`  ${location} - ${id} (${status}): ${counts.join(separator)}`];
    }

    const { beforeId, rule, before, after, callers, comparison, detailChanges } = entry;
    const address = beforeId && beforeId !== id ? `${beforeId} → ${id}` : id;
    const direction = entry.promisesLess ? (ja ? '保証が弱い' : 'promises less') : compatibility[lang][entry.compatibility];
    const status = [rule === 'select' && (ja ? '選択条件' : 'select'), change, direction, baseNote].filter(Boolean).join(separator);
    const lines = [`  ${location} - ${address} (${status})`];
    if (compactEquivalent(entry)) {
        const details = callerText(callers, ja, separator).map((line) => line.trim());
        return [`${lines[0]} — ${[resultText(comparison, rule, ja, separator), ...details].join(ja ? '。' : ' · ')}`];
    }
    const text = rule === 'emits' && (kind === 'added' || kind === 'removed') ? { before, after } : ruleExcerpts(before, after);
    const chars = (size: number) => (ja ? `${size} 文字` : `${size} character${size === 1 ? '' : 's'}`);
    if ('sizes' in text) {
        const { before: oldSize, after: newSize } = text.sizes;
        if (kind === 'added') lines[0] += `  (${chars(newSize)})`;
        else if (kind === 'removed') lines.push(`    - ${chars(oldSize)}`);
        else if (before === after) lines[0] += `  ${ja ? '本文に変更なし' : 'text unchanged'} (${chars(newSize)})`;
        else lines[0] += `  ${ja ? '書き換え' : 'rewritten'} (${chars(oldSize)} → ${chars(newSize)})`;
    } else {
        if (kind !== 'added') lines.push(`    - ${text.before}`);
        if (kind !== 'removed') lines.push(`    + ${text.after}`);
    }
    if (comparison.kind === 'same' && detailChanges.length && ('sizes' in text || before === after)) {
        const details = detailChanges.map((item) => detailLabels[lang][item]).join(separator);
        lines.push(ja ? `    変更項目：${details}` : `    changed details: ${details}`);
    }
    if (kind !== 'added' && kind !== 'removed' && !(comparison.kind === 'not-compared' && comparison.reason === 'missing-expression')) {
        lines.push(`    ${resultText(comparison, rule, ja, separator)}`);
    }
    lines.push(...callerText(callers, ja, separator));
    return lines;
}

export function changedRulesText(report: ChangedRules | undefined, base: string | undefined, lang: 'en' | 'ja' = 'en', showJsonHint = true): string[] {
    // There is no report when a snapshot cannot be parsed.
    const { entries = [], otherDeclarations = 0, incomplete = true } = report ?? {};
    if (!incomplete && !entries.length) return [];
    const ja = lang === 'ja';
    const lines = [ja ? 'ルールの変更:' : 'Changed rules:'];
    if (incomplete) {
        lines.push(ja ? '  静的エラーがあるため、比較結果は不完全です。' : '  Comparison is incomplete because a snapshot has static errors.');
    }
    const equivalent = entries.filter(compactEquivalent);
    lines.push(...entries.filter((entry) => !compactEquivalent(entry)).flatMap((entry) => entryText(entry, base, lang)));
    if (equivalent.length) {
        lines.push(ja ? '  結果が同じ変更:' : '  Changes with the same result:');
        lines.push(...equivalent.flatMap((entry) => entryText(entry, base, lang)));
    }
    if (entries.length && (otherDeclarations || showJsonHint)) {
        const hint = ja ? '宣言の差分全体は --json で確認できます。' : 'Use --json for the full declaration diff.';
        const other = ja ? `ほかの宣言の変更 ${otherDeclarations} 件。` : `${otherDeclarations} other declaration change${otherDeclarations === 1 ? '' : 's'}.`;
        lines.push(`  ${[otherDeclarations && other, showJsonHint && hint].filter(Boolean).join(' ')}`);
    }
    return lines;
}
