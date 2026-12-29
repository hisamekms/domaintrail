// Helpers of Visualization's unit tests: analyzed models and checks on grid layout geometry.
import { readdir, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { analyze, type Analysis } from '@domaintrail/analysis';
import { type Diagnostic, type SourceFile } from '@domaintrail/kernel';
import type { LaidOutGraph, NodeLayout, Point } from './core/graph/ir.js';

export const EXAMPLES = path.join(import.meta.dir, '..', '..', '..', 'examples', 'shop');

/** Analyzes inline sources; keys are file names. */
export function check(files: Record<string, string>): Promise<Analysis> {
    return analyze(Object.entries(files).map(([p, text]) => ({ path: p, text })));
}

/** Analyzes a single context body wrapped in `context Sales { ... }`. */
export function checkSales(body: string): Promise<Analysis> {
    return check({ 'sales.dt': `context Sales {\n${body}\n}\n` });
}

export const codes = (a: Analysis): string[] => a.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code);

export function only(a: Analysis, code: string): Diagnostic[] {
    return a.diagnostics.filter((d) => d.code === code);
}

/** The `.dt` and `.dtes` sources of examples/shop, as `dt check` finds them (sorted, without generated/). */
export async function exampleSources(): Promise<SourceFile[]> {
    const found: string[] = [];
    const walk = async (dir: string): Promise<void> => {
        for (const entry of await readdir(dir, { withFileTypes: true })) {
            if (entry.isDirectory()) {
                if (!['node_modules', '.git', '.domaintrail', 'generated'].includes(entry.name)) await walk(path.join(dir, entry.name));
            } else if (/\.(dt|dtes)$/.test(entry.name)) found.push(path.relative(EXAMPLES, path.join(dir, entry.name)));
        }
    };
    await walk(EXAMPLES);
    return Promise.all(found.sort().map(async (p) => ({ path: p, text: await readFile(path.join(EXAMPLES, p), 'utf8') })));
}

interface Segment {
    id: string;
    /** The notes where this segment starts or ends the route. */
    ports: string[];
    fixed: number;
    low: number;
    high: number;
    vertical: boolean;
}

function passesThrough(s: Segment, b: NodeLayout): boolean {
    const [across, along, width, length] = s.vertical ? [b.x, b.y, b.width, b.height] : [b.y, b.x, b.height, b.width];
    return s.fixed > across && s.fixed < across + width && s.low < along + length && s.high > along;
}

function overlaps(a: NodeLayout, b: NodeLayout): boolean {
    return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function onBoundary(p: Point, b: NodeLayout): boolean {
    return (
        ((p.x === b.x || p.x === b.x + b.width) && p.y >= b.y && p.y <= b.y + b.height) ||
        ((p.y === b.y || p.y === b.y + b.height) && p.x >= b.x && p.x <= b.x + b.width)
    );
}

/** Checks the drawn geometry, including hidden lines and the notes inside groups. */
export function gridViolations(g: LaidOutGraph): string[] {
    const out: string[] = [];
    const tracks = new Map<string, Segment[]>();
    const notes: [string, NodeLayout][] = [];
    const captions = Object.entries(g.edgeLayout).flatMap(([id, e]) => (e.label ? [[id, e.label] as const] : []));
    for (const n of g.nodes) {
        const box = g.nodeLayout[n.id];
        if (!box) out.push(`no layout for ${n.id}`);
        else if (n.kind !== 'esStage' && n.kind !== 'esGroup') notes.push([n.id, box]);
    }
    for (const e of g.edges) {
        const layout = g.edgeLayout[e.id];
        if (!layout || layout.points.length < 2) {
            out.push(`no route for ${e.id}`);
            continue;
        }
        if (e.label && !layout.label) out.push(`no caption for ${e.id}`);
        const a = g.nodeLayout[e.source];
        const b = g.nodeLayout[e.target];
        const startsAtSource = a && onBoundary(layout.points[0]!, a);
        const endsAtTarget = b && onBoundary(layout.points.at(-1)!, b);
        if (a && !startsAtSource) out.push(`${e.id} starts away from its source`);
        if (b && !endsAtTarget) out.push(`${e.id} ends away from its target`);
        for (let i = 1; i < layout.points.length; i++) {
            const [p, q] = [layout.points[i - 1]!, layout.points[i]!];
            const vertical = p.x === q.x;
            if (!vertical && p.y !== q.y) {
                out.push(`${e.id} has a diagonal segment`);
                continue;
            }
            const [from, to] = vertical ? [p.y, q.y] : [p.x, q.x];
            if (from === to) continue;
            const ports: string[] = [];
            if (i === 1 && startsAtSource) ports.push(e.source);
            if (i === layout.points.length - 1 && endsAtTarget) ports.push(e.target);
            const s = {
                id: e.id,
                ports,
                fixed: vertical ? p.x : p.y,
                low: Math.min(from, to),
                high: Math.max(from, to),
                vertical,
            };
            const key = `${vertical}:${s.fixed}`;
            const line = tracks.get(key);
            if (line) line.push(s);
            else tracks.set(key, [s]);
            for (const [id, box] of notes) if (id !== e.source && id !== e.target && passesThrough(s, box)) out.push(`${e.id} crosses note ${id}`);
            for (const [id, box] of captions) if (id !== e.id && passesThrough(s, box)) out.push(`${e.id} crosses caption ${id}`);
        }
    }
    for (const line of tracks.values()) {
        line.sort((a, b) => a.low - b.low);
        for (const [i, a] of line.entries()) {
            for (let j = i + 1; j < line.length && line[j]!.low < a.high; j++) {
                const b = line[j]!;
                if (a.id === b.id || a.ports.some((port) => b.ports.includes(port))) continue;
                out.push(`${a.id} shares a track with ${b.id}`);
            }
        }
    }
    for (const [i, [id, box]] of captions.entries()) {
        for (const [n, b] of notes) if (overlaps(box, b)) out.push(`caption ${id} covers note ${n}`);
        for (const [other, b] of captions.slice(i + 1)) if (overlaps(box, b)) out.push(`caption ${id} covers caption ${other}`);
    }
    return out;
}
