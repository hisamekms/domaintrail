import type { Rect } from '../scene';

/** Room around an exception's notes. */
const PAD = 14;

const right = (r: Rect): number => r.x + r.w;
const bottom = (r: Rect): number => r.y + r.h;
const overlaps = (a: Rect, b: Rect): boolean => a.x < right(b) && b.x < right(a) && a.y < bottom(b) && b.y < bottom(a);

/** The pieces of a rectangle outside `cut`, with disjoint interiors. */
function subtract(box: Rect, cut: Rect): Rect[] {
    const x0 = Math.max(box.x, cut.x);
    const y0 = Math.max(box.y, cut.y);
    const x1 = Math.min(right(box), right(cut));
    const y1 = Math.min(bottom(box), bottom(cut));
    if (x0 >= x1 || y0 >= y1) return [box];
    return [
        { x: box.x, y: box.y, w: box.w, h: y0 - box.y },
        { x: box.x, y: y1, w: box.w, h: bottom(box) - y1 },
        { x: box.x, y: y0, w: x0 - box.x, h: y1 - y0 },
        { x: x1, y: y0, w: right(box) - x1, h: y1 - y0 },
    ].filter((r) => r.w > 0 && r.h > 0);
}

interface Gap {
    box: Rect;
    before: Rect;
    after: Rect;
    across: boolean;
}

/** Gaps between neighbouring notes in one row, including the band's padding above and below. */
function rowGaps(notes: readonly Rect[]): Gap[] {
    const sorted = [...notes].sort((a, b) => a.y - b.y || a.x - b.x);
    const gaps: Gap[] = [];
    for (let i = 1; i < sorted.length; i++) {
        const [a, b] = [sorted[i - 1]!, sorted[i]!];
        if (a.y === b.y && right(a) < b.x) {
            gaps.push({ box: { x: right(a), y: a.y - PAD, w: b.x - right(a), h: Math.min(a.h, b.h) + 2 * PAD }, before: a, after: b, across: true });
        }
    }
    return gaps;
}

/** Gaps between neighbouring notes in one column, centred just as the layout centres its notes. */
function columnGaps(notes: readonly Rect[]): Gap[] {
    const centre = (r: Rect): number => r.x + r.w / 2;
    const sorted = [...notes].sort((a, b) => centre(a) - centre(b) || a.y - b.y);
    const gaps: Gap[] = [];
    for (let i = 1; i < sorted.length; i++) {
        const [a, b] = [sorted[i - 1]!, sorted[i]!];
        if (centre(a) === centre(b) && bottom(a) < b.y) {
            gaps.push({
                box: { x: Math.max(a.x, b.x) - PAD, y: bottom(a), w: Math.min(a.w, b.w) + 2 * PAD, h: b.y - bottom(a) },
                before: a,
                after: b,
                across: false,
            });
        }
    }
    return gaps;
}

/** Allocate a disjoint set of band rectangles. A rectangle around a shared note belongs to all its exceptions. */
export function exceptionBands(notes: ReadonlyMap<string, Rect>, lanes: ReadonlyMap<string, readonly string[]>, ghosts: readonly Rect[]): Map<string, Rect[]> {
    const owners = new Map<string, Set<string>>();
    const bands = new Map<string, Rect[]>();
    const gaps = new Map<string, Gap[]>();
    const padding = new Map<Rect, { left: number; right: number; top: number; bottom: number }>();
    const pad = (note: Rect) => {
        const sides = padding.get(note) ?? { left: PAD, right: PAD, top: PAD, bottom: PAD };
        padding.set(note, sides);
        return sides;
    };
    for (const [lane, ids] of lanes) {
        bands.set(lane, []);
        for (const id of ids) {
            const names = owners.get(id) ?? new Set();
            names.add(lane);
            owners.set(id, names);
        }
        const own = [...new Set(ids)].flatMap((id) => notes.get(id) ?? []);
        const neighbours = [...rowGaps(own), ...columnGaps(own)];
        gaps.set(lane, neighbours);
        // Close neighbours (such as notes within a group) still need an open gap until a bridge is approved.
        for (const { box, before, after, across } of neighbours) {
            const span = across ? box.w : box.h;
            if (span > 2 * PAD) continue;
            const limit = span / 3;
            const [exit, enter] = across ? (['right', 'left'] as const) : (['bottom', 'top'] as const);
            const [a, b] = [pad(before), pad(after)];
            a[exit] = Math.min(a[exit], limit);
            b[enter] = Math.min(b[enter], limit);
        }
    }
    const occupied: { box: Rect; lanes: ReadonlySet<string> }[] = [];
    for (const [id, note] of notes) {
        const names = owners.get(id);
        if (!names) continue;
        const sides = pad(note);
        const area = { x: note.x - sides.left, y: note.y - sides.top, w: note.w + sides.left + sides.right, h: note.h + sides.top + sides.bottom };
        let pieces = [area];
        for (const [other, box] of notes) if (other !== id && overlaps(area, box)) pieces = pieces.flatMap((r) => subtract(r, box));
        for (const box of ghosts) if (overlaps(area, box)) pieces = pieces.flatMap((r) => subtract(r, box));
        for (const { box } of occupied) if (overlaps(area, box)) pieces = pieces.flatMap((r) => subtract(r, box));
        for (const lane of names) bands.get(lane)!.push(...pieces);
        for (const box of pieces) occupied.push({ box, lanes: names });
    }

    // All notes and their halos get space before bridges. If two bridges would cross, the first lane keeps the gap.
    const obstacles = [...notes.values(), ...ghosts];
    for (const [lane, neighbours] of gaps) {
        const names = new Set([lane]);
        for (const { box: gap } of neighbours) {
            if (obstacles.some((box) => overlaps(gap, box))) continue;
            const touching = occupied.filter(({ box }) => overlaps(gap, box));
            if (touching.some((region) => !region.lanes.has(lane))) continue;
            let pieces = [gap];
            for (const { box } of touching) pieces = pieces.flatMap((r) => subtract(r, box));
            bands.get(lane)!.push(...pieces);
            for (const box of pieces) occupied.push({ box, lanes: names });
        }
    }
    return bands;
}

type Side = { to: string; command: string; direction: number };

/** Trace the union of rectangles with disjoint interiors. Opposite edges cancel, including partial seams. */
export function bandOutline(rectangles: readonly Rect[]): string {
    const horizontal = new Map<number, Map<number, number>>();
    const vertical = new Map<number, Map<number, number>>();
    const record = (lines: typeof horizontal, at: number, start: number, end: number, direction: 1 | -1): void => {
        const offsets = lines.get(at) ?? new Map();
        offsets.set(start, (offsets.get(start) ?? 0) + direction);
        offsets.set(end, (offsets.get(end) ?? 0) - direction);
        lines.set(at, offsets);
    };
    // A subtraction can recover the same vertex by two arithmetic paths. Snap away floating-point slivers.
    const snap = (n: number): number => Math.round(n * 1e6) / 1e6;
    for (const r of rectangles) {
        const [x0, y0, x1, y1] = [snap(r.x), snap(r.y), snap(right(r)), snap(bottom(r))];
        if (x0 >= x1 || y0 >= y1) continue;
        record(horizontal, y0, x0, x1, 1);
        record(horizontal, y1, x0, x1, -1);
        record(vertical, x0, y0, y1, -1);
        record(vertical, x1, y0, y1, 1);
    }

    const outgoing = new Map<string, Side[]>();
    const collect = (lines: typeof horizontal, across: boolean): void => {
        for (const [at, offsets] of lines) {
            let direction = 0;
            let previous = 0;
            for (const [offset, change] of [...offsets].sort(([a], [b]) => a - b)) {
                if (!change) continue;
                if (direction) {
                    const [start, end] = direction > 0 ? [previous, offset] : [offset, previous];
                    const from = across ? `${start},${at}` : `${at},${start}`;
                    const to = across ? `${end},${at}` : `${at},${end}`;
                    const sides = outgoing.get(from) ?? [];
                    sides.push({ to, command: `${across ? 'H' : 'V'}${end}`, direction: (across ? 0 : 1) + (direction < 0 ? 2 : 0) });
                    outgoing.set(from, sides);
                }
                direction += change;
                previous = offset;
            }
        }
    };
    collect(horizontal, true);
    collect(vertical, false);

    const path: string[] = [];
    for (const [start, remaining] of outgoing) {
        while (remaining.length) {
            path.push(`M${start}`);
            let side = remaining.pop();
            while (side) {
                path.push(side.command);
                if (side.to === start) break;
                const next = outgoing.get(side.to)!;
                // At a corner shared by two loops, turn toward the interior of the current one.
                const turn = (side.direction + 1) % 4;
                const at = next.findIndex((candidate) => candidate.direction === turn);
                [side] = at < 0 ? next.splice(0, 1) : next.splice(at, 1);
            }
            path.push('Z');
        }
    }
    return path.join('');
}
