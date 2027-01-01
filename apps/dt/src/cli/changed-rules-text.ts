import type { ChangedRules } from '@domaintrail/modeling';
import { ruleExcerpts } from './rule-excerpts.js';

const callerLimit = 6;

export function changedRulesText(report: ChangedRules | undefined, lang: 'en' | 'ja' = 'en'): string[] {
    // There is no report when a snapshot cannot be parsed.
    const { entries = [], otherDeclarations = 0, incomplete = true } = report ?? {};
    if (!incomplete && !entries.length) return [];
    const ja = lang === 'ja';
    const quote = (text: string) => (ja && text !== '—' ? `「${text}」` : text);
    const kindText = ja ? { added: '追加', removed: '削除', changed: '変更', renamed: '改名・移動' } : undefined;
    const compatibilityText = ja
        ? { strengthened: '受け入れる範囲が狭い', relaxed: '受け入れる範囲が広い', breaking: '互換性を損なう', unknown: undefined }
        : { strengthened: 'accepts less', relaxed: 'accepts more', breaking: 'breaking', unknown: undefined };
    const lines = [ja ? 'ルールの変更:' : 'Changed rules:'];
    if (incomplete) {
        lines.push(ja ? '  静的エラーがあるため、比較結果は不完全です。' : '  Comparison is incomplete because a snapshot has static errors.');
    }
    for (const { id, beforeId, rule, kind, compatibility, before, after, callers } of entries) {
        const address = beforeId && beforeId !== id ? `${quote(beforeId)} → ${quote(id)}` : quote(id);
        const status = [rule === 'select' && (ja ? '選択条件' : 'select'), kindText?.[kind] ?? kind, compatibilityText[compatibility]]
            .filter(Boolean)
            .join(ja ? '、' : ', ');
        const excerpt = ruleExcerpts(before, after);
        const omitted = ja ? `ほか${excerpt.omitted}か所の変更を省略` : `${excerpt.omitted} more change${excerpt.omitted === 1 ? '' : 's'} omitted`;
        const notes = [excerpt.omitted && omitted, excerpt.clipped && (ja ? '変更箇所の一部を省略' : 'edited text shortened')]
            .filter(Boolean)
            .join(ja ? '、' : ', ');
        const annotation = notes ? (ja ? `（${notes}）` : ` (${notes})`) : '';
        lines.push(`  ${address} (${status})  ${quote(excerpt.before)} → ${quote(excerpt.after)}${annotation}`);
        if (callers.length) {
            const names = callers
                .slice(0, callerLimit)
                .map(quote)
                .join(ja ? '、' : ', ');
            const remaining = callers.length - callerLimit;
            const more = remaining > 0 ? (ja ? `、ほか ${remaining} 件` : `, … (${remaining} more)`) : '';
            lines.push(`    ${ja ? '変更のない呼び出し元' : 'Unchanged callers'}: ${names}${more}`);
        }
    }
    if (entries.length && otherDeclarations) {
        lines.push(
            ja
                ? `  ほかの宣言の変更 ${otherDeclarations} 件。詳細は \`--json\` で確認できます。`
                : `  ${otherDeclarations} other declaration change${otherDeclarations === 1 ? '' : 's'} (see --json).`,
        );
    }
    return lines;
}
