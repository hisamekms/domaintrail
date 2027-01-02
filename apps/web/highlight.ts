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
    'undecided',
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
    'by',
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
const MEMBER_DECLARATIONS = new Set(['readonly', 'owns', 'references', 'invariant']);
const WORD_OPERATORS = new Set(['in', 'and', 'or', 'implies']);
const WORD = /[A-Za-z_]\w*/y;

/** Find the next code offset by consuming each comment to its end. */
function nextCodeOffset(source: string, from: number): number {
    let index = from;
    while (index < source.length) {
        if (/\s/.test(source[index])) index++;
        else if (source.startsWith('/*', index)) {
            const end = source.indexOf('*/', index + 2);
            if (end === -1) return source.length;
            index = end + 2;
        } else if (source.startsWith('//', index)) {
            const end = source.indexOf('\n', index + 2);
            if (end === -1) return source.length;
            index = end + 1;
        } else break;
    }
    return index;
}

function startsFirstExpression(source: string, from: number): boolean {
    const brace = nextCodeOffset(source, from);
    if (source[brace] !== '{') return false;

    const start = nextCodeOffset(source, brace + 1);
    if (source[start] === '}') return false;

    // Union variant bodies start with a field or member declaration. Match bindings start with a name.
    WORD.lastIndex = start;
    const word = WORD.exec(source);
    if (!word) return true;
    const next = nextCodeOffset(source, WORD.lastIndex);
    const following = source[next];
    if (following === ':' || following === ',' || following === '}') return false;
    if (!MEMBER_DECLARATIONS.has(word[0])) return true;

    // A member declaration starts with a keyword and a name. A condition can use that keyword as an operand.
    WORD.lastIndex = next;
    const name = WORD.exec(source);
    return !name || WORD_OPERATORS.has(name[0]);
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
            const isFirst = word === 'first' && !BLOCK_DECLARATIONS.has(preceding) && startsFirstExpression(source, end);
            const isUndecidedClause =
                (word === 'about' && /^\s+(?:command|function|state)\s/.test(source.slice(end))) || (word === 'function' && preceding === 'about');
            if (isComparisonName) push('name', text);
            else if ((isMatch || isFirst || isUndecidedClause) && !isMember && !isCommandName) push('keyword', text);
            else if ((isMember || isCommandName) && (KEYWORDS.has(word) || PRIMITIVES.has(word))) push('name', text);
            else push(KEYWORDS.has(word) && !isFieldName ? 'keyword' : PRIMITIVES.has(word) ? 'primitive' : /^[A-Z]/.test(word) ? 'type' : 'name', text);
        } else push('plain', text);
    }
    return lines;
}
