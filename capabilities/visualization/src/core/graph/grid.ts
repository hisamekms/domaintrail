/**
 * Layout for the grid of an Event Storming with stages or exceptions. Columns are time, main flows run along one
 * row, and the other flows hang from it on lanes. Columns have a common width, and each row fits its tallest cell.
 * Stage frames surround their cells. Group cells stack their notes inside their frame.
 *
 * Steps along a clear row join straight across. Branches leave from below their step and enter the lane from its
 * left. A return leaves from below and goes back into its target from below, or from the side for a group member.
 * Other connections run straight between unobstructed neighbors or turn through the gutters around the cells.
 *
 * Routes reserve tracks before the grid is sized. Overlapping runs get separate tracks in their gutter, and the
 * gutter grows only when its tracks or captions need the space. Captions sit above the lane entrances, clear of
 * the notes and routes. End segments may share a port at a common note. The same graph gives the same layout.
 */
import { planGridRoutes, sizeGutter, type GridBox } from './grid-routes.js';
import { graphSignature, type Graph, type GraphNode, type LaidOutGraph, type LayoutSpacing, type NodeLayout } from './ir.js';

/** Minimum gaps between columns, stages and rows, the space before loose notes, and the padding of frames. */
export const GRID_SPACING: Record<LayoutSpacing, { col: number; stage: number; row: number; loose: number; pad: number; head: number }> = {
    normal: { col: 72, stage: 64, row: 72, loose: 72, pad: 40, head: 46 },
    compact: { col: 32, stage: 24, row: 52, loose: 24, pad: 12, head: 40 },
};
/** A group's frame: its padding, its heading and the space between its notes. */
const GROUP_PAD = 10;
const GROUP_HEAD = 30;
const GROUP_GAP = 12;
/** Space around everything. */
const MARGIN = 20;

export function layoutGrid(graph: Graph, spacing: LayoutSpacing = 'normal'): LaidOutGraph {
    const grid = graph.grid!;
    const gaps = GRID_SPACING[spacing];
    const frameFoot = gaps.row / 2 + 16;
    const byId = new Map(graph.nodes.map((n) => [n.id, n]));
    const members = new Map<string, GraphNode[]>();
    for (const n of graph.nodes) if (n.parent !== undefined && byId.has(n.parent)) members.set(n.parent, [...(members.get(n.parent) ?? []), n]);
    for (const group of members.values()) group.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const noteSide = Math.max(1, ...graph.nodes.map((n) => n.width));
    const colWidth = noteSide + 2 * GROUP_PAD;
    const frames = Object.entries(grid.frames).sort(([, a], [, b]) => a.from - b.from);
    const loose = (row: number): boolean => grid.looseRow !== undefined && row >= grid.looseRow;

    // Position boxes within their cells, without committing to positions of the rows or columns.
    const cells = Object.entries(grid.cells).filter(([id]) => byId.has(id));
    const rows = [...new Set(cells.map(([, c]) => c.row))].sort((a, b) => a - b);
    const rowIndex = new Map(rows.map((row, i) => [row, i]));
    const heights = rows.map(() => 0);
    const boxes = new Map<string, GridBox>();
    for (const [id, c] of cells) {
        const n = byId.get(id)!;
        const row = rowIndex.get(c.row)!;
        const col = c.col;
        const inside = members.get(id);
        let width = n.width;
        let height = n.height;
        if (inside?.length) {
            width = colWidth;
            let y = GROUP_HEAD;
            for (const m of inside) {
                boxes.set(m.id, { x: GROUP_PAD, y, width: m.width, height: m.height, col, row, member: true });
                y += m.height + GROUP_GAP;
            }
            height = y - GROUP_GAP + GROUP_PAD;
        }
        boxes.set(id, { x: (colWidth - width) / 2, y: 0, width, height, col, row });
        heights[row] = Math.max(heights[row]!, height);
    }

    // A column's gutters line up through the frames and the loose notes below them.
    const boundaries = new Set(frames.map(([, f]) => f.to + 1));
    const lastCol = Math.max(-1, ...cells.map(([, c]) => c.col), ...frames.map(([, f]) => f.to));
    const minimum = (col: number): number => (col === 0 || col > lastCol ? gaps.pad + gaps.col / 2 : gaps.col + (boundaries.has(col) ? gaps.stage : 0));
    const baseX: number[] = [];
    let base = MARGIN;
    for (let col = 0; col <= lastCol + 1; col++) {
        base += minimum(col);
        baseX.push(base);
        base += colWidth;
    }
    const routes = planGridRoutes(graph.edges, boxes, noteSide, colWidth, baseX);

    const xAt: number[] = [];
    let x = MARGIN;
    for (let col = 0; col <= lastCol + 1; col++) {
        const index = 2 * col;
        const { size, tracksAt } = sizeGutter(routes.columns.get(index), minimum(col), 'column');
        xAt[index] = x + tracksAt;
        xAt[index + 1] = x + size;
        x += size + colWidth;
    }

    const yAt: number[] = [];
    const feet: number[] = [];
    let y = MARGIN + (frames.length ? gaps.head : 0);
    for (let row = 0; row <= rows.length; row++) {
        const minimum = row === 0 ? 0 : row === rows.length ? frameFoot : gaps.row;
        const index = 2 * row;
        const { size, tracksAt, tracksEnd } = sizeGutter(routes.rows.get(index), minimum, 'row');
        if (row > 0) feet[row - 1] = Math.max(frameFoot, tracksEnd);
        yAt[index] = y + tracksAt;
        y += size;
        if (row > 0 && row < rows.length && loose(rows[row]!) && !loose(rows[row - 1]!)) y += gaps.loose + frameFoot;
        yAt[index + 1] = y;
        y += heights[row] ?? 0;
    }

    const nodeLayout: Record<string, NodeLayout> = {};
    for (const [id, b] of boxes) {
        nodeLayout[id] = { x: xAt[2 * b.col + 1]! + b.x, y: yAt[2 * b.row + 1]! + b.y, width: b.width, height: b.height };
    }
    // Frames go from the first row to the last of their own cells, with space for the tracks below it.
    const top = yAt[1]!;
    for (const [id, f] of frames) {
        const own = cells.filter(([, c]) => c.col >= f.from && c.col <= f.to && !loose(c.row));
        const last = Math.max(-1, ...own.map(([, c]) => rowIndex.get(c.row)!));
        const x0 = xAt[2 * f.from + 1]! - gaps.pad;
        const x1 = xAt[2 * f.to + 1]! + colWidth + gaps.pad;
        const bottom = last < 0 ? top + noteSide + frameFoot : yAt[2 * last + 1]! + heights[last]! + feet[last]!;
        nodeLayout[id] = { x: x0, y: top - gaps.head, width: x1 - x0, height: bottom - top + gaps.head };
    }
    return { ...graph, nodeLayout, edgeLayout: routes.layout(xAt, yAt), signature: graphSignature(graph), ...(spacing === 'compact' && { spacing }) };
}
