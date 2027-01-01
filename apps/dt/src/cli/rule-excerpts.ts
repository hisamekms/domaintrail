const expressionLimit = 88;
const expressionContext = 18;
const changeLimit = 4;
const operators = new Set(['==', '!=', '<=', '>=', '<', '>', '+', '-', '*', '/', '!', '&&', '||', '??', '?.', 'in', 'implies']);

type Range = { start: number; end: number };
type Token = Range & { text: string };
type Edit = { before: Range; after: Range; operator: boolean };

/** Keep whitespace with its token so the excerpts can reproduce the original text. */
function tokensOf(text: string): Token[] {
    return Array.from(text.matchAll(/\s*(?:[\p{L}\p{M}\p{N}_]+|[=!<>]=|=>|&&|\|\||\?\?|\?\.|\.{2,3}|\S)|\s+$/gu), (match) => ({
        text: match[0],
        start: match.index,
        end: match.index + match[0].length,
    }));
}

function editsOf(before: string, after: string): Edit[] {
    const old = tokensOf(before);
    const next = tokensOf(after);
    const positions = new Map<string, { indexes: number[]; cursor: number }>();
    for (const [index, token] of next.entries()) {
        const matches = positions.get(token.text) ?? { indexes: [], cursor: 0 };
        matches.indexes.push(index);
        positions.set(token.text, matches);
    }
    const range = (tokens: Token[], length: number, from: number, to: number): Range => {
        const start = tokens[from]?.start ?? length;
        return { start, end: to > from ? tokens[to - 1]!.end : start };
    };
    const hasOperator = (tokens: Token[], from: number, to: number) => tokens.slice(from, to).some(({ text }) => operators.has(text.trimStart()));

    const edits: Edit[] = [];
    let left = 0;
    let right = 0;
    while (left < old.length || right < next.length) {
        if (old[left]?.text === next[right]?.text) {
            left++;
            right++;
            continue;
        }
        // Resume at the nearest pair of equal tokens. Their combined distance bounds
        // how far to scan the old text for a closer match.
        let oldEnd = old.length;
        let newEnd = next.length;
        let distance = oldEnd - left + newEnd - right;
        for (let i = left; i < old.length && i - left < distance; i++) {
            const matches = positions.get(old[i]!.text);
            if (!matches) continue;
            while ((matches.indexes[matches.cursor] ?? Infinity) < right) matches.cursor++;
            const j = matches.indexes[matches.cursor];
            if (j === undefined || i - left + j - right >= distance) continue;
            distance = i - left + j - right;
            oldEnd = i;
            newEnd = j;
        }
        edits.push({
            before: range(old, before.length, left, oldEnd),
            after: range(next, after.length, right, newEnd),
            operator: hasOperator(old, left, oldEnd) || hasOperator(next, right, newEnd),
        });
        left = oldEnd;
        right = newEnd;
    }
    return edits;
}

function render(text: string, chars: string[], edits: Edit[], shown: Set<Edit>, side: 'before' | 'after') {
    if (chars.length <= expressionLimit) return { text, clipped: false };
    if (!edits.length) return { text: `${chars.slice(0, expressionLimit - 1).join('')}…`, clipped: false };

    const limit = Math.floor((expressionLimit - shown.size - 1) / shown.size);
    let excerpt = '';
    let end = 0;
    let clipped = false;
    for (const [index, edit] of edits.entries()) {
        if (!shown.has(edit)) continue;
        const span = edit[side];
        const previous = edits[index - 1]?.[side];
        const next = edits[index + 1]?.[side];
        // Split the common text between adjacent edits to avoid repeating context.
        const min = previous ? Math.floor((previous.end + span.start) / 2) : 0;
        const max = next ? Math.floor((span.end + next.start) / 2) : text.length;
        const prefix = Array.from(text.slice(min, span.start)).slice(-expressionContext);
        const suffix = Array.from(text.slice(span.end, max)).slice(0, expressionContext);
        const changed = Array.from(text.slice(span.start, span.end));
        if (changed.length > limit) {
            const head = Math.floor(limit / 2);
            const tail = limit - head - 1;
            if (span.start > end) excerpt += '…';
            excerpt += `${changed.slice(0, head).join('')}…${changed.slice(-tail).join('')}`;
            end = span.end;
            clipped = true;
            continue;
        }
        const room = limit - changed.length;
        const leftSize = Math.min(prefix.length, Math.max(Math.floor(room / 2), room - suffix.length));
        const left = prefix.slice(prefix.length - leftSize).join('');
        const right = suffix.slice(0, room - leftSize).join('');
        if (span.start - left.length > end) excerpt += '…';
        excerpt += `${left}${changed.join('')}${right}`;
        end = span.end + right.length;
    }
    if (end < text.length) excerpt += '…';
    return { text: excerpt, clipped };
}

export function ruleExcerpts(before: string | undefined, after: string | undefined) {
    const oneLine = (value: string | undefined) => value?.replaceAll(/\r\n?|\n/g, '\\n') ?? '—';
    const old = oneLine(before);
    const next = oneLine(after);
    const oldChars = Array.from(old);
    const newChars = Array.from(next);
    if (oldChars.length <= expressionLimit && newChars.length <= expressionLimit) return { before: old, after: next, omitted: 0, clipped: false };
    const edits = editsOf(old, next);
    // Keep operator edits visible when a rename also changes many occurrences of a parameter.
    const shown = new Set([...edits.filter(({ operator }) => operator), ...edits.filter(({ operator }) => !operator)].slice(0, changeLimit));
    const left = render(old, oldChars, edits, shown, 'before');
    const right = render(next, newChars, edits, shown, 'after');
    return { before: left.text, after: right.text, omitted: edits.length - shown.size, clipped: left.clipped || right.clipped };
}
