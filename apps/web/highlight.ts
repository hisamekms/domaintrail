export type TokenKind = 'keyword' | 'type' | 'primitive' | 'string' | 'number' | 'comment' | 'doc' | 'name' | 'plain';

export interface Token {
    kind: TokenKind;
    text: string;
}

const KEYWORDS = new Set([
    'shared',
    'context',
    'terms',
    'id',
    'primitive',
    'verified',
    'of',
    'for',
    'enum',
    'value',
    'union',
    'by',
    'entity',
    'aggregate',
    'state',
    'owns',
    'references',
    'from',
    'renamed',
    'moved',
    'emitter',
    'application',
    'create',
    'command',
    'requires',
    'else',
    'changes',
    'emits',
    'when',
    'errors',
    'persistent',
    'event',
    'error',
    'invariant',
    'fields',
    'with',
    'policy',
    'rule',
    'never',
    'settled',
    'allow',
    'while',
    'reaction',
    'is',
    'becomes',
    'in',
    'count',
    'exists',
    'all',
    'any',
    'length',
    'matches',
    'unique',
    'contains',
    'true',
    'false',
]);
const PRIMITIVES = new Set(['String', 'Int', 'Decimal', 'Bool', 'Timestamp', 'UUID', 'Date', 'Time', 'YearMonth', 'DateTime', 'ZonedDateTime', 'TimeZone']);

const TOKEN =
    /(\/\*[\s\S]*?\*\/)|(\/\/\/[^\n]*)|(\/\/[^\n]*)|("(?:\\.|[^"\\\n])*"?)|(\b\d+(?:\.\d+)?\b)|(@equivalentMutation\b)|([A-Za-z_]\w*)|(\s+|[^\sA-Za-z_\d"/@]+|[/@])/g;

const BLOCK_DECLARATIONS = new Set([
    'context',
    'enum',
    'value',
    'fields',
    'union',
    'entity',
    'aggregate',
    'state',
    'kind',
    'on',
    'invariant',
    'requires',
    'event',
    'error',
    'rule',
    'undecided',
]);

/** Find the next character in code by consuming each comment to its end. */
function nextCodeCharacter(source: string, from: number): string | undefined {
    let index = from;
    while (index < source.length) {
        if (/\s/.test(source[index])) index++;
        else if (source.startsWith('/*', index)) {
            const end = source.indexOf('*/', index + 2);
            if (end === -1) return undefined;
            index = end + 2;
        } else if (source.startsWith('//', index)) {
            const end = source.indexOf('\n', index + 2);
            if (end === -1) return undefined;
            index = end + 1;
        } else break;
    }
    return source[index];
}

/** Splits DSL source into lines of coloured tokens (comments may span lines). */
export function highlight(source: string): Token[][] {
    const lines: Token[][] = [[]];
    const push = (kind: TokenKind, text: string) => {
        const parts = text.split('\n');
        parts.forEach((part, i) => {
            if (i > 0) lines.push([]);
            if (part) lines[lines.length - 1].push({ kind, text: part });
        });
    };
    let previous = '';
    for (const m of source.matchAll(TOKEN)) {
        const [text, block, doc, comment, str, num, annotation, word] = m;
        const preceding = previous;
        if (!block && !doc && !comment && text.trim()) previous = text;
        if (block || comment) push('comment', text);
        else if (doc) push('doc', text);
        else if (str) push('string', text);
        else if (num) push('number', text);
        else if (annotation) push('keyword', text);
        else if (word) {
            // `id: OrderId` / `value: Int` are field names, not keywords
            const end = m.index + text.length;
            const isFieldName = /^\s*:/.test(source.slice(end, end + 16));
            // after `.` any word is a value or member name (`Op.and`, `Kind.String`, `-> Order.create`)
            const isMember = /\.\s*$/.test(source.slice(Math.max(0, m.index - 16), m.index));
            const isCommandName = /^\s*\(/.test(source.slice(end, end + 16)) && /\bcommand\s*$/.test(source.slice(Math.max(0, m.index - 16), m.index));
            const isComparisonName = (word === 'renamed' || word === 'moved') && !/^\s+from\b/.test(source.slice(end));
            const isMatch = word === 'match' && /^\s*\(/.test(source.slice(end));
            const isFirst = word === 'first' && !BLOCK_DECLARATIONS.has(preceding) && nextCodeCharacter(source, end) === '{';
            if (isComparisonName) push('name', text);
            else if ((isMatch || isFirst) && !isMember && !isCommandName) push('keyword', text);
            else if ((isMember || isCommandName) && (KEYWORDS.has(word) || PRIMITIVES.has(word))) push('name', text);
            else push(KEYWORDS.has(word) && !isFieldName ? 'keyword' : PRIMITIVES.has(word) ? 'primitive' : /^[A-Z]/.test(word) ? 'type' : 'name', text);
        } else push('plain', text);
    }
    return lines;
}
