import { displayWidth } from '@domaintrail/modeling';

const shortLimit = 88;
const excerptLimit = 120;
const contextWidth = 12;
const contextLimit = 24;
const editLimit = 3;

type Range = { start: number; end: number };
type Edit = { before: Range; after: Range };
type Token = { text: string; width: number };

/** Keep leading whitespace with its token, and keep literals and names whole. */
function tokensOf(text: string): Token[] {
    return Array.from(text.matchAll(/\s*(?:"(?:\\.|[^"\\])*"|\d+\.\d+|[\p{L}\p{M}\p{N}_]+|[=!<>]=|=>|->|&&|\|\||\?\?|\?\.|\.{2,3}|\S)|\s+$/gu), ([token]) => ({
        text: token,
        width: displayWidth(token),
    }));
}

function editsOf(before: Token[], after: Token[]) {
    const positions = new Map<string, { indexes: number[]; cursor: number }>();
    for (const [index, token] of after.entries()) {
        const matches = positions.get(token.text) ?? { indexes: [], cursor: 0 };
        matches.indexes.push(index);
        positions.set(token.text, matches);
    }

    const edits: Edit[] = [];
    let left = 0;
    let right = 0;
    while (left < before.length || right < after.length) {
        if (before[left]?.text === after[right]?.text) {
            left++;
            right++;
            continue;
        }
        // Resume at the nearest pair of equal tokens. Their combined distance bounds
        // how far to scan the old text for a closer match.
        let oldEnd = before.length;
        let newEnd = after.length;
        let distance = oldEnd - left + newEnd - right;
        for (let i = left; i < before.length && i - left < distance; i++) {
            const matches = positions.get(before[i]!.text);
            if (!matches) continue;
            while ((matches.indexes[matches.cursor] ?? Infinity) < right) matches.cursor++;
            const j = matches.indexes[matches.cursor];
            if (j === undefined || i - left + j - right >= distance) continue;
            distance = i - left + j - right;
            oldEnd = i;
            newEnd = j;
        }
        edits.push({ before: { start: left, end: oldEnd }, after: { start: right, end: newEnd } });
        if (edits.length > editLimit) return undefined;
        left = oldEnd;
        right = newEnd;
    }
    return edits;
}

function windowsOf(tokens: Token[], edits: Edit[]) {
    const edge = (at: number, limit: number, step: -1 | 1) => {
        let width = 0;
        while (at !== limit && width < contextWidth) {
            const token = tokens[step === -1 ? at - 1 : at]!;
            if (width >= contextWidth / 2 && width + token.width > contextLimit) break;
            width += token.width;
            at += step;
        }
        return at;
    };
    const windows: Edit[] = [];
    for (const [index, edit] of edits.entries()) {
        // Both sides share every token between edits. Expand using that common text.
        const min = edits[index - 1]?.before.end ?? 0;
        const max = edits[index + 1]?.before.start ?? tokens.length;
        const start = edge(edit.before.start, min, -1);
        const end = edge(edit.before.end, max, 1);
        const window = {
            before: { start, end },
            after: { start: edit.after.start - (edit.before.start - start), end: edit.after.end + (end - edit.before.end) },
        };
        const previous = windows.at(-1);
        if (previous && previous.before.end >= start) {
            previous.before.end = window.before.end;
            previous.after.end = window.after.end;
        } else windows.push(window);
    }
    return windows;
}

function excerpts(before: string, after: string) {
    const old = tokensOf(before);
    const next = tokensOf(after);
    const edits = editsOf(old, next);
    if (!edits) return undefined;
    const changedWidth = (tokens: Token[], side: 'before' | 'after') =>
        edits.flatMap((edit) => tokens.slice(edit[side].start, edit[side].end)).reduce((width, token) => width + token.width, 0);
    if (changedWidth(old, 'before') * 3 > displayWidth(before) || changedWidth(next, 'after') * 3 > displayWidth(after)) return undefined;

    const windows = windowsOf(old, edits);
    if (windows.length === 1 && windows[0]!.before.start === 0 && windows[0]!.before.end === old.length) return undefined;

    const textAt = (tokens: Token[], { start, end }: Range) =>
        tokens
            .slice(start, end)
            .map(({ text }) => text)
            .join('')
            .trimStart();
    let left = windows[0]!.before.start > 0 ? '… ' : '';
    let right = left;
    for (const [index, window] of windows.entries()) {
        const oldText = textAt(old, window.before);
        const newText = textAt(next, window.after);
        const gap = index < windows.length - 1 || window.before.end < old.length;
        const oldWidth = displayWidth(oldText);
        const newWidth = displayWidth(newText);
        left += oldText + (gap ? ' '.repeat(1 + Math.max(0, newWidth - oldWidth)) + '… ' : '');
        right += newText + (gap ? ' '.repeat(1 + Math.max(0, oldWidth - newWidth)) + '… ' : '');
    }
    if (Math.max(displayWidth(left), displayWidth(right)) > excerptLimit) return undefined;
    return { before: left.trimEnd(), after: right.trimEnd() };
}

export function ruleExcerpts(before: string | undefined, after: string | undefined) {
    const oneLine = (value: string | undefined) => value?.replaceAll(/\r\n?|\n/g, '\\n') ?? '—';
    const old = oneLine(before);
    const next = oneLine(after);
    const short = Math.max(displayWidth(old), displayWidth(next)) <= shortLimit;
    if (short) return { before: old, after: next };
    if (before !== undefined && after !== undefined && old !== next) {
        const excerpt = excerpts(old, next);
        if (excerpt) return excerpt;
    }
    const size = (value: string | undefined) => Array.from(value?.replaceAll(/\r\n?/g, '\n') ?? '').length;
    return { sizes: { before: size(before), after: size(after) } };
}
