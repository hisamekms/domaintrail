import type { ChangedRules } from '@domaintrail/modeling';
import { ruleExcerpts } from './rule-excerpts.js';

type Entry = ChangedRules['entries'][number];

const callerLimit = 6;
const kinds = { added: '追加', removed: '削除', changed: '変更', renamed: '改名・移動' };
const compatibility = {
    en: { strengthened: 'accepts less', relaxed: 'accepts more', breaking: 'breaking', unknown: undefined },
    ja: { strengthened: '受け入れる範囲が狭い', relaxed: '受け入れる範囲が広い', breaking: '互換性を損なう', unknown: undefined },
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

    const { beforeId, rule, before, after, callers } = entry;
    const address = beforeId && beforeId !== id ? `${beforeId} → ${id}` : id;
    const status = [rule === 'select' && (ja ? '選択条件' : 'select'), change, compatibility[lang][entry.compatibility], baseNote]
        .filter(Boolean)
        .join(separator);
    const text = ruleExcerpts(before, after);
    const chars = (size: number) => (ja ? `${size} 文字` : `${size} character${size === 1 ? '' : 's'}`);
    const lines = [`  ${location} - ${address} (${status})`];
    if ('sizes' in text) {
        const { before: oldSize, after: newSize } = text.sizes;
        if (kind === 'added') lines.push(`    + ${chars(newSize)}`);
        else if (kind === 'removed') lines.push(`    - ${chars(oldSize)}`);
        else if (before === after) lines[0] += `  ${ja ? '本文に変更なし' : 'text unchanged'} (${chars(newSize)})`;
        else lines[0] += `  ${ja ? '書き換え' : 'rewritten'} (${chars(oldSize)} → ${chars(newSize)})`;
    } else {
        if (kind !== 'added') lines.push(`    - ${text.before}`);
        if (kind !== 'removed') lines.push(`    + ${text.after}`);
    }
    if (callers.length) {
        const names = callers.slice(0, callerLimit).join(separator);
        const remaining = callers.length - callerLimit;
        const more = remaining > 0 ? (ja ? `、ほか ${remaining} 件` : `, … (${remaining} more)`) : '';
        lines.push(`    ${ja ? '変更のない呼び出し元' : 'Unchanged callers'}: ${names}${more}`);
    }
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
    lines.push(...entries.flatMap((entry) => entryText(entry, base, lang)));
    if (entries.length && (otherDeclarations || showJsonHint)) {
        const hint = ja ? '宣言の差分全体は --json で確認できます。' : 'Use --json for the full declaration diff.';
        const other = ja ? `ほかの宣言の変更 ${otherDeclarations} 件。` : `${otherDeclarations} other declaration change${otherDeclarations === 1 ? '' : 's'}.`;
        lines.push(`  ${[otherDeclarations && other, showJsonHint && hint].filter(Boolean).join(' ')}`);
    }
    return lines;
}
