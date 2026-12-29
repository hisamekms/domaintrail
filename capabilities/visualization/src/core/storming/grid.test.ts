import { expect, test } from 'bun:test';
import { analyzeStormings } from '@domaintrail/storming';
import { GRID_SPACING, layoutGrid } from '../graph/grid.js';
import { sameText, type Graph, type LaidOutGraph } from '../graph/ir.js';
import { renderToGraph } from './graph.js';
import { projectView } from './render.js';
import { gridViolations } from '../../test-helpers.js';

const sources = [
    'test/fixtures/stages/convenience-store-stages.dtes',
    'site/examples/event-storming/flows/stormings/certificate.dtes',
    'site/examples/event-storming/exceptions/stormings/certificate.dtes',
    'site/examples/event-storming/design/stormings/certificate.dtes',
    'site/examples/event-storming/questions/stormings/certificate.dtes',
];

const levels = ['big-picture', 'design-level'] as const;
const spacings = ['normal', 'compact'] as const;

function synthetic(count: number): string {
    const declarations: string[] = ['actor Conservator', 'aggregate ClimateCabinet', 'event SpareSensorFiled'];
    const stages: string[] = [];
    for (let i = 0; i < count; i++) {
        const item = (name: string): string => `${name}${i}`;
        const [received, ready, catalogued, sealed, jammed, cleared] = [
            'SpecimenReceived',
            'SpecimenReady',
            'RecordFiled',
            'CabinetSealed',
            'CabinetJammed',
            'JamCleared',
        ].map(item);
        const [inspect, scan, release, inventory] = ['Inspect', 'Scan', 'Release', 'Inventory'].map(item);
        const label = i % 3 === 0 ? 'The specimen cabinet requires a second inspection before it can be closed' : 'Cabinet jam';
        declarations.push(
            ...[received, ready, catalogued, sealed, jammed, cleared].map((id) => `event ${id}`),
            `readmodel ${inventory} {\n  from ${received}\n  from ${ready}\n  from ${sealed}\n  from ${jammed}\n  from ${cleared}\n}`,
            ...[inspect, scan].map(
                (id) => `command ${id} {\n  by Conservator\n  reads ${inventory}\n  handledBy ClimateCabinet\n  emits ${ready}, ${jammed}\n}`,
            ),
            `command ${release} {\n  handledBy ClimateCabinet\n  emits ${cleared}\n}`,
            `policy ${item('OnJam')} {\n  on ${jammed}\n  reads ${inventory}\n  issues ${release}\n}`,
            `hotspot ${item('SensorReading')} {\n  on ${jammed}\n}`,
            `hotspot ${item('SealReading')} {\n  on ${sealed}\n}`,
        );
        stages.push(`stage ${item('Cabinet')}${i ? ` after Cabinet${i - 1}` : ''} {
  timeline ${item('Store')} {
    ${received}
    group ${item('ReadyToStore')} {
      ${ready}
      ${catalogued}
    }
    ${sealed}
  }
  exception ${item('Blocked')} "${label}" {
    ${received}
    ${jammed}
    ${cleared}
    then ${sealed}
  }
}`);
    }
    declarations.push('hotspot Ventilation {\n  on ClimateCabinet\n}');
    return `storming SpecimenStorage {\n${[...declarations, ...stages].join('\n')}\n}`;
}

async function checkStorming(content: string, measure: boolean): Promise<void> {
    const result = await analyzeStormings([{ path: 's.dtes', text: content }], undefined);
    expect(result.diagnostics.filter((d) => d.severity === 'error' && d.code !== 'S024' && d.code !== 'S027')).toEqual([]);
    const storming = result.stormings[0]!;
    expect(storming).toBeDefined();
    for (const level of levels) {
        for (const exceptions of [true, false]) {
            const graph = renderToGraph(projectView(storming, { level, ...(exceptions ? {} : { hidden: ['exceptions'] }) }), storming);
            expect(graph.grid).toBeDefined();
            const reordered = { ...graph, nodes: [...graph.nodes].reverse(), edges: [...graph.edges].reverse() };
            for (const spacing of spacings) {
                const start = performance.now();
                const layout = layoutGrid(graph, spacing);
                const elapsed = performance.now() - start;
                if (measure && level === 'design-level' && exceptions) {
                    expect(graph.nodes.length).toBeGreaterThan(350);
                    expect(graph.edges.length).toBeGreaterThan(550);
                    expect(elapsed).toBeLessThan(250);
                }
                expect(gridViolations(layout)).toEqual([]);
                const again = layoutGrid(reordered, spacing);
                expect(again.nodeLayout).toEqual(layout.nodeLayout);
                expect(again.edgeLayout).toEqual(layout.edgeLayout);
            }
        }
    }
}

for (const source of sources) {
    test(`grid geometry of ${source}`, async () => {
        await checkStorming(await Bun.file(source).text(), false);
    });
}

test('grid geometry of two cabinet stages with long and short captions', async () => {
    await checkStorming(synthetic(2), false);
});

test('grid geometry and routing time of a large storming', async () => {
    await checkStorming(synthetic(15), true);
});

test('lines from a common note may share its port but must take separate gutter tracks', () => {
    const g: LaidOutGraph = {
        id: 'Dispatch',
        signature: '',
        nodes: ['Packed', 'Sent', 'Held'].map((id) => ({ id, kind: 'esEvent', label: sameText(id), elementId: id, lines: [], width: 10, height: 10 })),
        edges: [
            { id: 'send', kind: 'esCausal', source: 'Packed', target: 'Sent' },
            { id: 'hold', kind: 'esCausal', source: 'Packed', target: 'Held' },
        ],
        nodeLayout: {
            Packed: { x: 0, y: 0, width: 10, height: 10 },
            Sent: { x: 60, y: 0, width: 10, height: 10 },
            Held: { x: 60, y: 20, width: 10, height: 10 },
        },
        edgeLayout: {
            send: {
                points: [
                    { x: 10, y: 5 },
                    { x: 20, y: 5 },
                    { x: 20, y: 15 },
                    { x: 40, y: 15 },
                    { x: 40, y: 5 },
                    { x: 60, y: 5 },
                ],
            },
            hold: {
                points: [
                    { x: 10, y: 5 },
                    { x: 24, y: 5 },
                    { x: 24, y: 25 },
                    { x: 60, y: 25 },
                ],
            },
        },
    };
    expect(gridViolations(g)).toEqual([]);
    g.edgeLayout['hold']!.points = [
        { x: 10, y: 5 },
        { x: 24, y: 5 },
        { x: 24, y: 15 },
        { x: 50, y: 15 },
        { x: 50, y: 25 },
        { x: 60, y: 25 },
    ];
    expect(gridViolations(g)).toEqual(['send shares a track with hold']);
});

test('widens the crowded gutters on either axis and keeps the minimum gaps elsewhere', () => {
    const count = 15;
    const side = 150;
    const graph: Graph = { id: 'Shelving', nodes: [], edges: [], grid: { cells: {}, frames: {} } };
    const note = (col: number, row: number): string => {
        const id = `note-${col}-${row}`;
        graph.nodes.push({ id, kind: 'esEvent', label: sameText(id), elementId: id, lines: [], width: side, height: side });
        graph.grid!.cells[id] = { col, row };
        return id;
    };
    const connect = (source: string, target: string): void => {
        graph.edges.push({ id: `${source}->${target}`, kind: 'esCausal', source, target });
    };
    for (let i = 0; i < count; i++) {
        connect(note(0, i), note(1, count + i));
        connect(note(3 + i, 2 * count), note(4 + count + i, 2 * count + 1));
    }
    note(2, 2 * count + 2);
    for (const spacing of spacings) {
        const layout = layoutGrid(graph, spacing);
        expect(gridViolations(layout)).toEqual([]);
        const x = (col: number, row: number): number => layout.nodeLayout[`note-${col}-${row}`]!.x;
        const y = (col: number, row: number): number => layout.nodeLayout[`note-${col}-${row}`]!.y;
        const min = GRID_SPACING[spacing];
        expect(x(1, count) - x(0, 0) - side).toBeGreaterThan(min.col + 20);
        expect(x(2, 2 * count + 2) - x(1, count) - side).toBe(min.col + 20);
        expect(y(4 + count, 2 * count + 1) - y(3, 2 * count) - side).toBeGreaterThan(min.row);
        expect(y(2, 2 * count + 2) - y(4 + count, 2 * count + 1) - side).toBe(min.row);
    }
});

test('a return to a group member clears the neighboring group’s outgoing lines', () => {
    const events = ['Cleared', 'Bud', 'Blossom', 'Tagged'];
    const groups = ['Cherry', 'Pear'];
    const graph: Graph = {
        id: 'Orchard',
        nodes: [
            ...events.map((id) => ({
                id,
                kind: 'esEvent' as const,
                label: sameText(id),
                elementId: id,
                lines: [],
                width: 150,
                height: 150,
                ...(id === 'Bud' && { parent: 'Cherry' }),
                ...(id === 'Blossom' && { parent: 'Pear' }),
            })),
            ...groups.map((id) => ({ id, kind: 'esGroup' as const, label: sameText(id), elementId: id, lines: [], width: 0, height: 0 })),
        ],
        edges: [
            { id: 'rejoin', kind: 'esRejoin', source: 'Cleared', target: 'Blossom' },
            { id: 'cause', kind: 'esCausal', source: 'Bud', target: 'Tagged' },
        ],
        grid: {
            cells: {
                Cleared: { col: 0, row: 0 },
                Cherry: { col: 0, row: 1 },
                Pear: { col: 1, row: 1 },
                Tagged: { col: 1, row: 2 },
            },
            frames: {},
        },
    };
    for (const spacing of spacings) expect(gridViolations(layoutGrid(graph, spacing))).toEqual([]);
});
