// The exceptions' lanes over a storming's canvas (view/exception-lanes.tsx): their bands and labels, what a label's
// press emphasizes, and what Escape ends.
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import * as visualization from '@domaintrail/visualization';
import { drawnLanes, escapeEnds, pressedLabel } from './exception-lanes';
import { bandOutline, exceptionBands } from './exception-band';
import { chooseTimeline, stormingDrawing, stormingGraph, type StormingChoice } from '../storming';
import type { Rect } from '../scene';
import { viewPayloads } from '../test-helpers';

const engine = new visualization.ElkLayoutEngine();
afterAll(() => engine.dispose());

const TEXT = `storming D "配車" {
  event Req "依頼を受け付けた"
  event Rej "取込に失敗した"
  event Alloc "配車を組んだ"
  event AllocFail "自動配車できなかった"
  event Assign "担当を割り当てた"
  event Collect "回収した"
  stage Intake "受付" {
    timeline IntakeMain "通常" { Req }
    exception IntakeErr "取込エラー" { Req Rej }
  }
  stage Allocation "配車" after Intake {
    timeline AllocMain "通常" { Alloc Assign }
    timeline AllocCollect "回収" { Assign Collect }
    exception AllocFailed "失敗" { Alloc AllocFail then Assign }
  }
}`;
const { stormings } = await visualization
    .createViewService({
        root: '/workspace',
        engine,
        workspace: { readSources: async () => [{ path: 'd.dtes', text: TEXT }] },
        layoutStore: { load: async () => new Map(), save: async () => {} },
        git: {
            resolveCommit: (ref) => Promise.reject(new Error(`no git: ${ref}`)),
            sourcesAt: async () => [],
            listRefs: async () => ({ branches: [], tags: [], commits: [] }),
            gitDirs: async () => undefined,
        },
    })
    .refresh();
const start: StormingChoice = { stormingId: 'D', level: 'design-level', timelines: {} };

describe('band geometry', () => {
    const note = (x: number, y: number): Rect => ({ x, y, w: 30, h: 30 });
    const covers = (bands: readonly Rect[], x: number, y: number): boolean => bands.some((r) => r.x <= x && x < r.x + r.w && r.y <= y && y < r.y + r.h);
    const oneLane = new Map([['A', ['First', 'Last']]]);

    test.each([32, 72])('fills a %ipx gap along a row', (gap) => {
        const notes = new Map([
            ['First', note(0, 0)],
            ['Last', note(30 + gap, 0)],
        ]);
        const band = exceptionBands(notes, oneLane, []).get('A')!;
        expect(covers(band, 30 + gap / 2, 15)).toBe(true);
        expect(bandOutline(band)).toBe(`M-14,-14H${74 + gap}V44H-14V-14Z`);
    });

    test.each([52, 72])('fills a %ipx gap along a column', (gap) => {
        const notes = new Map([
            ['First', note(0, 0)],
            ['Last', note(0, 30 + gap)],
        ]);
        const band = exceptionBands(notes, oneLane, []).get('A')!;
        expect(covers(band, 15, 30 + gap / 2)).toBe(true);
        expect(bandOutline(band)).toBe(`M-14,-14H44V${74 + gap}H-14V-14Z`);
    });

    test('leaves a gap when a foreign note or ghost stands between the notes', () => {
        const ends = new Map([
            ['First', note(0, 0)],
            ['Last', note(180, 0)],
        ]);
        const obstacle = note(90, 0);
        const withNote = exceptionBands(new Map([...ends, ['Foreign', obstacle]]), oneLane, []).get('A')!;
        const withGhost = exceptionBands(ends, oneLane, [obstacle]).get('A')!;
        for (const band of [withNote, withGhost]) {
            expect(covers(band, 70, 15)).toBe(false);
            expect(covers(band, 105, 15)).toBe(false);
            expect(covers(band, 145, 15)).toBe(false);
        }
    });

    test('leaves the gap when only another exception’s band reaches into it', () => {
        const notes = new Map([
            ['First', note(0, 0)],
            ['Last', note(180, 0)],
            ['Foreign', note(90, 50)],
        ]);
        const lanes = new Map([...oneLane, ['B', ['Foreign']]]);
        const bands = exceptionBands(notes, lanes, []);
        expect(covers(bands.get('B')!, 105, 40)).toBe(true);
        expect(covers(bands.get('A')!, 105, 15)).toBe(false);
    });

    test('keeps close neighbours split when their padding would meet across a blocked gap', () => {
        const notes = new Map([
            ['First', note(0, 0)],
            ['Last', note(0, 42)],
        ]);
        const ghost = { x: 22, y: 31, w: 3, h: 5 };
        const band = exceptionBands(notes, oneLane, [ghost]).get('A')!;
        expect(covers(band, 10, 36)).toBe(false);
        expect(bandOutline(band).match(/M/g)).toHaveLength(2);
    });

    test('allocates crossing gaps in lane order', () => {
        const notes = new Map([
            ['First', note(0, 60)],
            ['Last', note(180, 60)],
            ['Top', note(90, 0)],
            ['Bottom', note(90, 130)],
        ]);
        const across = ['First', 'Last'];
        const down = ['Top', 'Bottom'];
        const acrossFirst = exceptionBands(
            notes,
            new Map([
                ['A', across],
                ['B', down],
            ]),
            [],
        );
        const downFirst = exceptionBands(
            notes,
            new Map([
                ['B', down],
                ['A', across],
            ]),
            [],
        );
        expect(covers(acrossFirst.get('A')!, 105, 75)).toBe(true);
        expect(covers(acrossFirst.get('B')!, 105, 75)).toBe(false);
        expect(covers(downFirst.get('B')!, 105, 75)).toBe(true);
        expect(covers(downFirst.get('A')!, 105, 75)).toBe(false);
    });

    test('traces a combined outline without part of a shared side or a notch at the seam', () => {
        const rectangles = [
            { x: 0, y: 0, w: 40, h: 20 },
            { x: 10, y: 20, w: 20, h: 20 },
        ];
        expect(bandOutline(rectangles)).toBe('M0,0H40V20H30V40H10V20H0V0Z');
    });
});

describe('the lanes drawn', () => {
    test('finds exception lanes once for the whole drawing', () => {
        const graph = stormingDrawing(stormings, start, null)!;
        const { render } = stormingGraph(stormings, start)!;
        const { timelines } = stormings[0]!;
        const findLanes = spyOn(visualization, 'exceptionLanes');
        try {
            expect(drawnLanes(graph, render, timelines)).toHaveLength(2);
            expect(findLanes).toHaveBeenCalledTimes(1);
            expect(findLanes).toHaveBeenCalledWith(render, timelines);
        } finally {
            findLanes.mockRestore();
        }
    });

    test('a band round each exception’s own notes, its label the caption of the line into its lane', () => {
        const render = stormingGraph(stormings, start)!.render;
        const lanes = drawnLanes(stormingDrawing(stormings, start, null)!, render, stormings[0]!.timelines);
        expect(lanes.map((l) => l.exceptionId)).toEqual(['IntakeErr', 'AllocFailed']);
        for (const lane of lanes) {
            expect(lane.bands.length).toBeGreaterThan(0);
            expect(lane.bands.every((b) => b.w > 0 && b.h > 0)).toBe(true);
            expect(lane.outline).toStartWith('M');
            expect(lane.labels.length).toBe(1);
        }
    });

    test('none for an exception not drawn (one main flow shown without it): no band, no label', () => {
        const collect = chooseTimeline(start, 'D', 'AllocCollect');
        const lanes = drawnLanes(stormingDrawing(stormings, collect, null)!, stormingGraph(stormings, collect)!.render, stormings[0]!.timelines);
        expect(lanes.map((l) => l.exceptionId)).toEqual(['IntakeErr', 'AllocFailed']);
        const none = drawnLanes({ ...stormingDrawing(stormings, start, null)!, nodes: [] }, stormingGraph(stormings, start)!.render, stormings[0]!.timelines);
        expect(none).toEqual([]);
    });

    test('interleaved exceptions reserve their own notes and overlap only at a shared note', async () => {
        const [payload] = await viewPayloads([
            {
                path: 'interleaved.dtes',
                text: `storming S {
  event Start event Main event Shared event A1 event A2 event B1 event B2 event C1 event C2
  stage Work {
    timeline Normal { Start Main }
    exception A { Start Shared A1 A2 }
    exception B { Start Shared B1 B2 }
    exception C { Start C1 C2 }
  }
}`,
            },
        ]);
        const choice = { ...start, stormingId: 'S' };
        const graph = stormingDrawing(payload.stormings, choice, null)!;
        const { render } = stormingGraph(payload.stormings, choice)!;
        const { timelines } = payload.stormings[0]!;
        const owners = visualization.exceptionLanes(render, timelines);
        const order = ['Start', 'A1', 'Main', 'B1', 'C1', 'Shared', 'A2', 'B2', 'C2'];
        const nodeLayout = { ...graph.nodeLayout };
        const notes = new Map<string, Rect>();
        for (const n of graph.nodes) {
            const i = order.indexOf(n.elementId.split('/').at(-1)!);
            if (i < 0) continue;
            const box = { x: i * 16, y: i % 2 ? 0 : 5, width: 10, height: 10 };
            nodeLayout[n.id] = box;
            notes.set(n.id, { x: box.x, y: box.y, w: box.width, h: box.height });
        }
        const ghost = { x: 22, y: 12, w: 10, h: 10 };
        const lanes = drawnLanes({ ...graph, nodeLayout }, render, timelines, [ghost]);
        const overlaps = (a: Rect, b: Rect): boolean => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
        expect(notes.size).toBe(order.length);
        expect(lanes.map((l) => l.exceptionId)).toEqual(['A', 'B', 'C']);
        for (const lane of lanes) {
            const own = owners.get(lane.exceptionId)!.notes;
            expect(lane.bands.length).toBeGreaterThan(1);
            expect(lane.bands.some((b) => overlaps(b, ghost))).toBe(false);
            for (const [id, note] of notes) expect(lane.bands.some((b) => overlaps(b, note))).toBe(own.includes(id));
        }
        const shared = [...notes].find(([id]) => owners.get('A')!.notes.includes(id) && owners.get('B')!.notes.includes(id))![1];
        for (const [i, a] of lanes.entries()) {
            for (const b of lanes.slice(i + 1)) {
                const intersections = a.bands.flatMap((p) => b.bands.filter((q) => overlaps(p, q)).map((q) => [p, q]));
                if (a.exceptionId === 'A' && b.exceptionId === 'B') {
                    expect(intersections.some(([p]) => overlaps(p, shared))).toBe(true);
                    expect(intersections.every(([p, q]) => p === q)).toBe(true);
                } else {
                    expect(intersections).toEqual([]);
                }
            }
        }
    });
});

describe('a label pressed, and Escape', () => {
    test('a label emphasizes its exception; pressed again, ends it; one naming several goes through them', () => {
        expect(pressedLabel(['A'], undefined)).toBe('A');
        expect(pressedLabel(['A'], 'A')).toBeUndefined();
        expect(pressedLabel(['A'], 'B')).toBe('A');
        expect(pressedLabel(['A', 'B'], 'A')).toBe('B');
        expect(pressedLabel(['A', 'B'], 'B')).toBeUndefined();
    });

    test('Escape ends the stickies’ selection first, then the emphasis', () => {
        expect(escapeEnds(2)).toBe('selection');
        expect(escapeEnds(0)).toBe('emphasis');
    });
});
