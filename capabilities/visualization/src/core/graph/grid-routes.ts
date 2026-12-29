import { maxUnits, TRANSITION_LINE_HEIGHT, type EdgeLayout, type GraphEdge, type NodeLayout, type Point } from './ir.js';

const TRACK_PITCH = 6;
const TRACK_PAD = 6;
const CAPTION_GAP = 4;
const LABEL_CHAR_WIDTH = 7.6;
const SIDE_PORT_OFFSET = 6;
const REJOIN_PORT_OFFSET = 14;

/** A note or group relative to its cell's top left. Rows are indexed in physical order. */
export interface GridBox extends NodeLayout {
    col: number;
    row: number;
    member?: true;
}

/** An axis alternates gutters (even indices) and cells (odd indices). */
interface Position {
    index: number;
    offset: number;
}
interface Bend {
    x: Position;
    y: Position;
}
type Side = -1 | 1;
interface Track {
    position: Position;
    low: number;
    high: number;
    /** Where the connected segments lie relative to the gutter. */
    approach: number;
}
interface Gutter {
    tracks: Track[];
    captionSpace: number;
}

const cell = (index: number, offset: number): Position => ({ index: 2 * index + 1, offset });
const gutter = (index: number): Position => ({ index: 2 * index, offset: 0 });

function gutterAt(gutters: Map<number, Gutter>, index: number): Gutter {
    let g = gutters.get(index);
    if (!g) {
        g = { tracks: [], captionSpace: 0 };
        gutters.set(index, g);
    }
    return g;
}

function reserve(gutters: Map<number, Gutter>, position: Position, a: Position, b: Position, sideA: Side, sideB: Side): void {
    gutterAt(gutters, position.index).tracks.push({
        position,
        low: Math.min(a.index, b.index),
        high: Math.max(a.index, b.index),
        approach: sideA + sideB,
    });
}

/**
 * Pack the runs in start order. A track can be reused once its previous run ends strictly before this one starts.
 * Endpoints in the same cell or gutter are treated as overlapping, since their offsets may change as gutters widen.
 * Put runs with both turns on the same side nearer that side, with shorter runs nearest to reduce crossings.
 */
export function sizeGutter(g: Gutter | undefined, minimum: number, axis: 'column' | 'row'): { size: number; tracksAt: number; tracksEnd: number } {
    if (!g) return { size: minimum, tracksAt: 0, tracksEnd: 0 };
    const lanes: { end: number; runs: Track[]; priority: number }[] = [];
    g.tracks.sort((a, b) => a.low - b.low || b.high - a.high || a.approach - b.approach);
    for (const run of g.tracks) {
        let lane = lanes.find((l) => l.end < run.low);
        if (!lane) {
            lane = { end: -1, runs: [], priority: 0 };
            lanes.push(lane);
        }
        lane.end = run.high;
        lane.runs.push(run);
        lane.priority += run.approach / (1 + run.high - run.low);
    }
    lanes.sort((a, b) => a.priority / a.runs.length - b.priority / b.runs.length);
    for (const [i, lane] of lanes.entries()) for (const run of lane.runs) run.position.offset = i * TRACK_PITCH;

    const span = Math.max(0, lanes.length - 1) * TRACK_PITCH;
    const size = Math.max(minimum, g.captionSpace + (lanes.length ? span + 2 * TRACK_PAD : 0));
    const free = size - g.captionSpace;
    const tracksAt = (axis === 'column' ? g.captionSpace : 0) + (free - span) / 2;
    return { size, tracksAt, tracksEnd: lanes.length ? tracksAt + span + TRACK_PAD : 0 };
}

/** Plans routes in grid coordinates before either axis is sized. */
export function planGridRoutes(edges: readonly GraphEdge[], boxes: ReadonlyMap<string, GridBox>, noteSide: number, colWidth: number, baseX: readonly number[]) {
    const columns = new Map<number, Gutter>();
    const rows = new Map<number, Gutter>();
    const plans = new Map<string, { bends: Bend[]; label?: GridBox }>();
    const ordered = [...edges].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const occupied = new Set([...boxes.values()].map((b) => `${b.row}:${b.col}`));
    const captions = new Map<number, GridBox[][]>();
    const labels = new Map<string, GridBox>();
    const left = (b: GridBox): number => baseX[b.col]! + b.x;
    // Stack captions with overlapping spans. The minimum column positions suffice because widening a gutter only
    // moves captions farther apart. Horizontal tracks run above the caption strip.
    for (const e of ordered) {
        const b = boxes.get(e.target);
        if (!b || !e.label) continue;
        const width = Math.ceil(maxUnits(e.label) * LABEL_CHAR_WIDTH) + 8;
        const stack = captions.get(b.row) ?? [];
        let line = stack.findIndex((items) =>
            items.every((item) => left(item) >= left(b) + width + CAPTION_GAP || left(b) >= left(item) + item.width + CAPTION_GAP),
        );
        if (line < 0) line = stack.push([]) - 1;
        const y = -(line + 1) * (TRANSITION_LINE_HEIGHT + CAPTION_GAP);
        const label = { x: b.x, y, width, height: TRANSITION_LINE_HEIGHT, col: b.col, row: b.row };
        stack[line]!.push(label);
        captions.set(b.row, stack);
        labels.set(e.id, label);
        const above = gutterAt(rows, gutter(b.row).index);
        above.captionSpace = Math.max(above.captionSpace, -y + CAPTION_GAP);
    }

    const clear = (a: GridBox, b: GridBox): boolean => {
        for (let col = Math.min(a.col, b.col) + 1; col < Math.max(a.col, b.col); col++) {
            if (occupied.has(`${a.row}:${col}`)) return false;
        }
        return true;
    };
    const center = (b: GridBox): number => b.y + Math.min(b.height, noteSide) / 2;
    const sidePort = (b: GridBox, side: Side, offset: number): Bend => ({
        x: cell(b.col, side === -1 ? b.x : b.x + b.width),
        y: cell(b.row, center(b) + offset),
    });
    const bottomPort = (b: GridBox, offset = 0): Bend => ({
        x: cell(b.col, b.x + b.width / 2 + offset),
        y: cell(b.row, b.y + b.height),
    });
    const before = (b: GridBox, side: Side): Position => gutter(b.col + (side === 1 ? 1 : 0));

    for (const e of ordered) {
        const a = boxes.get(e.source);
        const b = boxes.get(e.target);
        if (!a || !b) continue;
        const label = labels.get(e.id);
        plans.set(e.id, { bends: route(e, a, b), ...(label && { label }) });
    }
    // A long caption can extend across empty gutters. At the first gutter with a vertical run through the caption's
    // strip, move the tracks past the caption. Any later gutter will then clear it too.
    for (const label of labels.values()) {
        const end = left(label) + label.width + CAPTION_GAP;
        const strip = gutter(label.row).index;
        for (let col = label.col + 1; col < baseX.length; col++) {
            const start = baseX[col - 1]! + colWidth;
            if (start >= end) break;
            const g = columns.get(gutter(col).index);
            if (!g?.tracks.some((t) => t.low <= strip && t.high > strip)) continue;
            g.captionSpace = Math.max(g.captionSpace, end - start);
            break;
        }
    }

    function route(e: GraphEdge, a: GridBox, b: GridBox): Bend[] {
        const right: Side = b.col > a.col ? 1 : -1;
        const towardA = right === 1 || a.col === b.col ? -1 : 1;
        if (e.kind === 'esRejoin') {
            const from = bottomPort(a, REJOIN_PORT_OFFSET);
            const under = gutter(a.row + 1);
            // A group member joins through its side so the return never runs through a sibling.
            if (b.member) return enterLane(from, under, b, -SIDE_PORT_OFFSET);
            const to = bottomPort(b);
            if (a.row === b.row) {
                reserve(rows, under, from.x, to.x, -1, -1);
                return [from, { x: from.x, y: under }, { x: to.x, y: under }, to];
            }
            const back = gutter(b.col);
            const below = gutter(b.row + 1);
            reserve(rows, under, from.x, back, -1, a.row < b.row ? 1 : -1);
            reserve(columns, back, under, below, from.x.index < back.index ? -1 : 1, 1);
            reserve(rows, below, back, to.x, a.row < b.row ? -1 : 1, -1);
            return [from, { x: from.x, y: under }, { x: back, y: under }, { x: back, y: below }, { x: to.x, y: below }, to];
        }
        if ((e.kind === 'esSequence' || e.kind === 'esException') && b.row > a.row) {
            return enterLane(bottomPort(a), gutter(a.row + 1), b, 0);
        }

        if (a.row === b.row && a.col !== b.col && center(a) === center(b) && clear(a, b)) {
            return [sidePort(a, right, 0), sidePort(b, towardA, 0)];
        }
        if (a.col === b.col && a.row !== b.row && !a.member && !b.member) {
            const down = a.row < b.row;
            const [upper, lower] = down ? [a, b] : [b, a];
            const x = left(lower) + lower.width / 2;
            const blocked = captions.get(lower.row)?.some((line) => line.some((label) => x >= left(label) && x <= left(label) + label.width));
            if (lower.row === upper.row + 1 && !blocked) {
                const top = { x: cell(lower.col, lower.x + lower.width / 2), y: cell(lower.row, lower.y) };
                const bottom = bottomPort(upper);
                return down ? [bottom, top] : [top, bottom];
            }
        }

        // Side ports facing into the same gutter have different heights. Stubs at a common note can share its port.
        const from = sidePort(a, right, right * SIDE_PORT_OFFSET);
        const to = sidePort(b, towardA, towardA * SIDE_PORT_OFFSET + (e.source === e.target ? 2 : 0));
        const out = before(a, right);
        const into = before(b, towardA);
        if (out.index === into.index) {
            reserve(columns, out, from.y, to.y, right === 1 ? -1 : 1, towardA === 1 ? -1 : 1);
            return [from, { x: out, y: from.y }, { x: out, y: to.y }, to];
        }
        const across = gutter(a.row === b.row ? a.row + 1 : Math.max(a.row, b.row));
        const fromAbove = from.y.index < across.index;
        const toAbove = to.y.index < across.index;
        reserve(columns, out, from.y, across, right === 1 ? -1 : 1, right);
        reserve(rows, across, out, into, fromAbove ? -1 : 1, toAbove ? -1 : 1);
        reserve(columns, into, across, to.y, towardA, towardA === 1 ? -1 : 1);
        return [from, { x: out, y: from.y }, { x: out, y: across }, { x: into, y: across }, { x: into, y: to.y }, to];
    }

    function enterLane(from: Bend, under: Position, b: GridBox, offset: number): Bend[] {
        const into = gutter(b.col);
        const to = sidePort(b, -1, offset);
        reserve(rows, under, from.x, into, -1, under.index < to.y.index ? 1 : -1);
        reserve(columns, into, under, to.y, from.x.index < into.index ? -1 : 1, 1);
        return [from, { x: from.x, y: under }, { x: into, y: under }, { x: into, y: to.y }, to];
    }

    return {
        columns,
        rows,
        layout(x: readonly number[], y: readonly number[]): Record<string, EdgeLayout> {
            return Object.fromEntries(
                [...plans].map(([id, { bends, label }]) => {
                    const points: Point[] = bends.map((p) => ({ x: x[p.x.index]! + p.x.offset, y: y[p.y.index]! + p.y.offset }));
                    if (!label) return [id, { points }];
                    return [
                        id,
                        {
                            points,
                            label: {
                                x: x[cell(label.col, 0).index]! + label.x,
                                y: y[cell(label.row, 0).index]! + label.y,
                                width: label.width,
                                height: label.height,
                            },
                        },
                    ];
                }),
            );
        },
    };
}
