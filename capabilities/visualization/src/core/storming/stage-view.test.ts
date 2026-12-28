// The views of a storming with stages (docs/dtes-v0.1.md §3.7, §6, §10): the projection of the user's storming in
// stages, its grid and the layout of the grid (`layoutGrid`), and the same storming without stages, unchanged.
import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { analyzeStormings, type Storming } from '@domaintrail/storming';
import { layoutGrid } from '../graph/grid.js';
import { gridViolations } from './grid-test-helpers.js';
import type { LaidOutGraph, NodeLayout } from '../graph/ir.js';
import type { RenderEventNode, RenderGraph, ViewOptions } from './ir.js';
import { renderToGraph, stormingGraphId, stormingViewKey } from './graph.js';
import { projectView } from './render.js';

const FIXTURES = path.join(import.meta.dir, '..', '..', '..', '..', '..', 'test', 'fixtures', 'stages');
const read = (name: string): Promise<string> => readFile(path.join(FIXTURES, name), 'utf8');

async function parse(text: string): Promise<Storming> {
    const a = await analyzeStormings([{ path: 's.dtes', text }], undefined);
    // an incomplete design (S024, S027) is drawn as written
    expect(a.diagnostics.filter((d) => d.severity === 'error' && d.code !== 'S024' && d.code !== 'S027')).toEqual([]);
    return a.stormings[0]!;
}

const STAGED = await parse(await read('convenience-store-stages.dtes'));
const ORIGINAL = await parse(await read('convenience-store.dtes'));

const BP: ViewOptions = { level: 'big-picture' };
const DL: ViewOptions = { level: 'design-level' };

const eventNodes = (g: RenderGraph): RenderEventNode[] => g.nodes.filter((n): n is RenderEventNode => n.type === 'event');
const nodesOf = (g: RenderGraph, eventId: string): RenderEventNode[] => eventNodes(g).filter((n) => n.eventId === eventId);
const only = (g: RenderGraph, eventId: string): RenderEventNode => {
    const list = nodesOf(g, eventId);
    expect(list.map((n) => n.eventId)).toEqual([eventId]);
    return list[0]!;
};
const eventOf = (g: RenderGraph, id: string): string => {
    const n = g.nodes.find((x) => x.id === id);
    return n?.type === 'event' ? n.eventId : id;
};
/** The chain into an event note: the command's note that causes it and the note of its aggregate the `emits` comes out of. */
const chainInto = (g: RenderGraph, eventNode: string): { command: string; aggregate?: string } => {
    const emits = g.edges.find((e) => e.type === 'semantic' && e.kind === 'emits' && e.target === eventNode)!;
    const source = g.nodes.find((n) => n.id === emits.source)!;
    return source.type === 'element' && source.kind === 'aggregate' ? { command: `n:${source.use}`, aggregate: source.id } : { command: source.id };
};
/** The element IDs of the element nodes of a view, each once. */
const elementsOf = (g: RenderGraph): string[] => [...new Set(g.nodes.flatMap((n) => (n.type === 'element' ? [n.elementId] : [])))].sort();
const edgesOf = (g: RenderGraph, type: 'rejoin' | 'stage'): string[] =>
    g.edges
        .filter((e) => e.type === type)
        .map((e) => `${eventOf(g, e.source)} -> ${eventOf(g, e.target)}`)
        .sort();

const laidOut = (render: RenderGraph, storming: Storming): LaidOutGraph => layoutGrid(renderToGraph(render, storming));

/** The main flows of the stages in time order. */
const MAIN = [
    'ResidentCertificateRequested',
    'IssuanceMethodResearched',
    'RequiredContentConfirmed',
    'RequiredCopiesConfirmed',
    'LeftWithMyNumberCard',
    'ConvenienceStoreVisited',
    'GovernmentServiceMenuSelected',
    'MyNumberCardRead',
    'PinEntered',
    'IssuingMunicipalitySelected',
    'CertificateOptionsSelected',
    'RequestDetailsConfirmed',
    'FeePaid',
    'CertificateDataCreated',
    'IssuanceRecorded',
    'CertificateIssuedAtMultiCopier',
    'MyNumberCardCollected',
    'CertificateContentChecked',
    'CertificateSubmitted',
    'CertificateAccepted',
];

const inside = (a: NodeLayout, b: NodeLayout): boolean => a.x >= b.x && a.y >= b.y && a.x + a.width <= b.x + b.width && a.y + a.height <= b.y + b.height;

describe('the integrated canvas of a storming with stages', () => {
    const render = projectView(STAGED, BP);
    const laid = laidOut(render, STAGED);
    const at = (eventId: string): NodeLayout => laid.nodeLayout[only(render, eventId).id]!;

    test('the stages in time order, each a frame; the main flows one straight row, strictly left to right through every stage', () => {
        expect(render.nodes.filter((n) => n.type === 'stage').map((n) => n.id)).toEqual(['st:Issuance', 'st:Preparation', 'st:Submission']);
        const frames = ['st:Preparation', 'st:Issuance', 'st:Submission'].map((id) => laid.nodeLayout[id]!);
        for (let i = 1; i < frames.length; i++) expect(frames[i - 1]!.x + frames[i - 1]!.width).toBeLessThan(frames[i]!.x);
        const main = MAIN.map(at);
        for (let i = 1; i < main.length; i++) {
            expect(main[i]!.y).toBe(main[0]!.y);
            expect(main[i - 1]!.x + main[i - 1]!.width).toBeLessThan(main[i]!.x);
        }
        // every step of a main flow in its stage's frame, on row 0
        for (const id of MAIN.slice(0, 5)) expect(inside(at(id), frames[0]!)).toBe(true);
        for (const id of MAIN.slice(17)) expect(inside(at(id), frames[2]!)).toBe(true);
        for (const id of MAIN) expect(render.grid!.cells[only(render, id).id]!.row).toBe(0);
    });

    test('an exception hangs below the step it branches off from, flows right and stays in its stage’s frame', () => {
        const mainY = at('ConvenienceStoreVisited').y;
        const issuance = laid.nodeLayout['st:Issuance']!;
        const exceptions = eventNodes(render).filter((n) => !MAIN.includes(n.eventId));
        expect(exceptions.length).toBeGreaterThan(0);
        for (const n of exceptions) {
            const l = laid.nodeLayout[n.id]!;
            expect(l.y).toBeGreaterThan(mainY);
            const stage = n.id.startsWith('s:Submission:') ? 'st:Submission' : 'st:Issuance';
            expect(inside(l, laid.nodeLayout[stage]!)).toBe(true);
        }
        // PinLocked branches off MyNumberCardRead: one column to its right, below it
        const read = at('MyNumberCardRead');
        const locked = at('PinLocked');
        expect(locked.x).toBeGreaterThan(read.x + read.width);
        expect(locked.x).toBeLessThan(at('IssuingMunicipalitySelected').x);
        expect(inside(locked, issuance)).toBe(true);
    });

    test('an exception from the middle of a main flow shares its branch step: the event is drawn once, for both timelines', () => {
        const read = only(render, 'MyNumberCardRead');
        expect(read.occurrences.map((o) => `${o.timelineId}[${o.stepPath.join('.')}]`)).toEqual([
            'IssuanceFlow[2]',
            'PinForgottenBranch[0]',
            'PinLockedBranch[0]',
        ]);
        expect(only(render, 'ConvenienceStoreVisited').occurrences.map((o) => o.timelineId)).toEqual([
            'IssuanceFlow',
            'MaintenanceDayBranch',
            'MultiCopierNotSupportedBranch',
            'OutsideServiceHoursBranch',
        ]);
        // what the exceptions go on to is theirs: each drawn on its own lane
        expect(nodesOf(render, 'PinResetAtCityOffice')).toHaveLength(2);
        expect(nodesOf(render, 'VisitPostponed')).toHaveLength(2);
    });

    test('`after` joins the end of a stage’s main flow to the start of the next one’s', () => {
        expect(edgesOf(render, 'stage')).toEqual(['LeftWithMyNumberCard -> ConvenienceStoreVisited', 'MyNumberCardCollected -> CertificateContentChecked']);
    });

    test('`then` returns from an exception’s last step to a step of a main flow: of its stage, a later one or an earlier one', () => {
        expect(edgesOf(render, 'rejoin')).toEqual([
            'HeadedToSupportedStore -> ConvenienceStoreVisited',
            'PinResetAtCityOffice -> PinEntered',
            'PinResetAtCityOffice -> PinEntered',
            'ReissueDecided -> ConvenienceStoreVisited',
            'RequestedFromDomicileOffice -> CertificateContentChecked',
            'VisitPostponed -> ConvenienceStoreVisited',
            'VisitPostponed -> ConvenienceStoreVisited',
        ]);
        // the rejoin's route ends at the bottom of its target
        const e = render.edges.find((x) => x.type === 'rejoin' && eventOf(render, x.source) === 'RequestedFromDomicileOffice')!;
        const end = laid.edgeLayout[e.id]!.points.at(-1)!;
        const target = at('CertificateContentChecked');
        expect(end).toEqual({ x: target.x + target.width / 2, y: target.y + target.height });
    });

    test('each exception’s lane is captioned with its label, and its time order drawn as an exception’s, on the edge into its first step', () => {
        const graph = renderToGraph(render, STAGED);
        const captions = graph.edges.filter((e) => e.label).map((e) => e.label!.ja.label);
        const kindOf = (from: string, to: string): string | undefined =>
            graph.edges.find((e) => e.kind !== 'esRejoin' && eventOf(render, e.source) === from && eventOf(render, e.target) === to)?.kind;
        expect(kindOf('MyNumberCardRead', 'PinLocked')).toBe('esException');
        // an exception's lane is entered from the left, its caption above its first note
        const laid = layoutGrid(graph);
        const into = graph.edges.find((e) => e.kind === 'esException' && e.label?.ja.label === '暗証番号のロック')!;
        const first = laid.nodeLayout[into.target]!;
        expect(laid.edgeLayout[into.id]!.label).toMatchObject({ x: first.x });
        expect(laid.edgeLayout[into.id]!.label!.y).toBeLessThan(first.y);
        expect(laid.edgeLayout[into.id]!.points.at(-1)).toEqual({ x: first.x, y: first.y + first.height / 2 });
        expect(kindOf('MyNumberCardRead', 'PinEntered')).toBe('esSequence');
        expect(kindOf('LeftWithMyNumberCard', 'ConvenienceStoreVisited')).toBe('esSequence');
        expect(captions.sort()).toEqual(
            [
                '利用時間外',
                'メンテナンス日',
                'コピー機が非対応',
                'カードの期限切れ',
                'カードの破損（チップ）',
                '暗証番号を忘れた',
                '暗証番号のロック',
                '交付先が対象外',
                '提出先で受け取ってもらえない',
            ].sort(),
        );
    });

    test('no edge crosses a note: every route runs through the gutters between the cells', () => {
        for (const options of [BP, DL]) {
            const g = laidOut(projectView(STAGED, options), STAGED);
            expect(gridViolations(g)).toEqual([]);
        }
    });

    test('canonical: the order the exceptions are written in changes nothing (R06)', async () => {
        const reordered: Storming = {
            ...STAGED,
            elements: STAGED.elements.map((el) => (el.kind === 'stage' ? { ...el, timelines: [el.timelines[0]!, ...el.timelines.slice(1).reverse()] } : el)),
        };
        const strip = (g: RenderGraph): unknown => JSON.parse(JSON.stringify(g));
        expect(strip(projectView(reordered, BP))).toEqual(strip(render));
        expect(laidOut(projectView(reordered, BP), reordered).nodeLayout).toEqual(laid.nodeLayout);
    });

    test('its graph ID and view key are those of the integrated canvas', () => {
        expect(stormingGraphId(STAGED.id, render.options)).toBe('storming:ConvenienceStoreIssuance:big-picture:*');
        expect(stormingViewKey(render.options)).toBe('big-picture|');
    });
});

describe('the view of one stage', () => {
    const render = projectView(STAGED, { level: 'big-picture', stageId: 'Issuance' });
    const laid = laidOut(render, STAGED);

    test('its main flow and its exceptions, in its frame, from column 0', () => {
        expect(render.options).toEqual({ level: 'big-picture', stageId: 'Issuance' });
        expect(render.nodes.filter((n) => n.type === 'stage').map((n) => n.id)).toEqual(['st:Issuance']);
        expect(eventNodes(render).every((n) => n.id.startsWith('s:Issuance:'))).toBe(true);
        expect(nodesOf(render, 'LeftWithMyNumberCard')).toEqual([]);
        expect(render.grid!.cells[only(render, 'ConvenienceStoreVisited').id]).toEqual({ col: 0, row: 0 });
        for (const n of eventNodes(render)) expect(inside(laid.nodeLayout[n.id]!, laid.nodeLayout['st:Issuance']!)).toBe(true);
        expect(gridViolations(laid)).toEqual([]);
    });

    test('no `after`; a `then` to another stage is not drawn, one within it is', () => {
        expect(edgesOf(render, 'stage')).toEqual([]);
        expect(edgesOf(render, 'rejoin')).not.toContain('RequestedFromDomicileOffice -> CertificateContentChecked');
        expect(edgesOf(render, 'rejoin')).toContain('PinResetAtCityOffice -> PinEntered');
    });

    test('its graph ID and view key name the stage', () => {
        expect(stormingGraphId(STAGED.id, render.options)).toBe('storming:ConvenienceStoreIssuance:big-picture:@Issuance');
        expect(stormingViewKey(render.options)).toBe('big-picture|@Issuance');
    });

    test('a timeline of a stage is viewed as any timeline: its occurrences and their order, without a grid', () => {
        const one = projectView(STAGED, { level: 'big-picture', timelineId: 'PinLockedBranch' });
        expect(one.grid).toBeUndefined();
        expect(eventNodes(one).map((n) => n.eventId)).toEqual(['MyNumberCardRead', 'PinLocked', 'PinResetAtCityOffice']);
    });
});

describe('a storming without stages is drawn as before', () => {
    test('no grid, no frame, the prefix-merged canvas', () => {
        const render = projectView(ORIGINAL, BP);
        expect(render.grid).toBeUndefined();
        expect(render.nodes.some((n) => n.type === 'stage')).toBe(false);
        expect(renderToGraph(render, ORIGINAL).grid).toBeUndefined();
    });
});

describe('stages and `level design`', () => {
    const text = `storming L {
  event A
  event B {
    level design
  }
  event C
  event D {
    level design
  }
  event E
  event X
  event Y
  stage P {
    timeline Main {
      A
      B
      C
      D
      E
    }
    exception FromHidden {
      B
      X
      then D
    }
    exception Hidden {
      C
      Y
    }
  }
}
`;
    test('at Big Picture a hidden branch step branches off from the nearest visible step before it; a hidden `then` target returns to the next visible one', async () => {
        const s = await parse(text);
        const bp = projectView(s, BP);
        expect(nodesOf(bp, 'B')).toEqual([]);
        expect(nodesOf(bp, 'D')).toEqual([]);
        const seq = bp.edges.filter((e) => e.type === 'sequence').map((e) => `${eventOf(bp, e.source)}->${eventOf(bp, e.target)}`);
        expect(seq.sort()).toEqual(['A->C', 'A->X', 'C->E', 'C->Y'].sort());
        expect(edgesOf(bp, 'rejoin')).toEqual(['X -> E']);
        const laid = laidOut(bp, s);
        expect(gridViolations(laid)).toEqual([]);
        // at Design Level, as written
        const dl = projectView(s, DL);
        expect(edgesOf(dl, 'rejoin')).toEqual(['X -> D']);
        const dlSeq = dl.edges.filter((e) => e.type === 'sequence').map((e) => `${eventOf(dl, e.source)}->${eventOf(dl, e.target)}`);
        expect(dlSeq.sort()).toEqual(['A->B', 'B->C', 'B->X', 'C->D', 'C->Y', 'D->E'].sort());
    });
});

describe('Design Level elements in a view of stages', () => {
    const text = `storming D {
  event Placed
  event Paid
  event Failed
  event Retried
  actor Customer
  aggregate Order
  command Pay {
    by Customer
    handledBy Order
    emits Paid
    emits Failed
  }
  command Retry {
    emits Retried
  }
  policy RetryFailed {
    on Failed
    issues Retry
  }
  hotspot Limit "何回まで？" {
    on Failed
  }
  readmodel Lonely
  stage Ordering {
    timeline Main {
      Placed
      Paid
    }
    exception Failure {
      Placed
      Failed
      Retried
      then Paid
    }
  }
}
`;
    test('read left to right in the band above their event’s lane: command → aggregate → event → policy; the others below every stage', async () => {
        const s = await parse(text);
        const render = projectView(s, DL);
        const cells = render.grid!.cells;
        const cell = (id: string) => cells[id]!;
        const at = (eventId: string) => cell(only(render, eventId).id);
        // Pay emits Paid (the main flow) and Failed (the exception's lane), alternatives at one step: one chain, in the
        // band above the topmost lane, into both (ADR 0032 §13)
        const { command, aggregate } = chainInto(render, only(render, 'Paid').id);
        expect(chainInto(render, only(render, 'Failed').id)).toEqual({ command, aggregate });
        expect(render.nodes.find((n) => n.id === command)).toMatchObject({ elementId: 'Pay' });
        expect(command).toBe('n:Pay');
        expect(cell(command).row).toBe(at('Paid').row - 1);
        expect(cell(aggregate!)).toEqual({ col: cell(command).col + 1, row: cell(command).row });
        expect(cell(aggregate!).col).toBe(at('Paid').col - 1);
        expect(at('Failed').col).toBe(at('Paid').col);
        // the actor stuck on top of its command
        expect(cell(`n:Customer@${command.slice(2)}`)).toEqual({ col: cell(command).col, row: cell(command).row - 1 });
        expect(at('Failed').row).toBeGreaterThan(at('Paid').row);
        // the hotspot on top of its event; the policy after its trigger, before the command it issues
        expect(cell('n:Limit')).toEqual({ col: at('Failed').col, row: at('Failed').row - 1 });
        expect(cell('n:RetryFailed')).toEqual({ col: at('Failed').col + 1, row: at('Failed').row - 1 });
        expect(cell('n:Retry')).toEqual({ col: at('Retried').col - 1, row: at('Retried').row - 1 });
        expect(cell('n:RetryFailed').col).toBeLessThan(cell('n:Retry').col);
        expect(cell('n:Lonely').row).toBe(render.grid!.looseRow!);
        expect(gridViolations(laidOut(render, s))).toEqual([]);
        // Big Picture: the hotspot only, on top of its event
        const bp = projectView(s, BP);
        expect(Object.keys(bp.grid!.cells).filter((id) => id.startsWith('n:'))).toEqual(['n:Limit']);
        expect(bp.grid!.cells['n:Limit']).toEqual({ col: bp.grid!.cells[only(bp, 'Failed').id]!.col, row: bp.grid!.cells[only(bp, 'Failed').id]!.row - 1 });
    });

    test('an actor, read model or aggregate used by several commands: a note beside each command note, its edge to the next cell', async () => {
        const s = await parse(
            text
                .replace('  command Retry {\n    emits Retried\n  }', '  readmodel Cart\n  command Retry {\n    handledBy Order\n    emits Retried\n  }')
                .replace('    on Failed\n    issues Retry', '    on Failed\n    reads Cart\n    issues Retry'),
        );
        const render = projectView(s, DL);
        const cells = render.grid!.cells;
        const commands = render.nodes.filter((n) => n.type === 'element' && n.kind === 'command').map((n) => n.id);
        expect(commands).toEqual(['n:Pay', 'n:Retry']);
        for (const command of commands) {
            const c = cells[command]!;
            const key = command.slice(2);
            // Retry, which a policy issues, has no actor
            if (key !== 'Retry') expect(cells[`n:Customer@${key}`]).toEqual({ col: c.col, row: c.row - 1 });
            expect(cells[`n:Order@${key}`]).toEqual({ col: c.col + 1, row: c.row });
        }
        expect(cells['n:Customer@Retry']).toBeUndefined();
        // the read model the policy looks at: just before the policy, on its row (ADR 0032 §9), and none by the command
        expect(cells['n:Cart@RetryFailed']).toEqual({ col: cells['n:RetryFailed']!.col - 1, row: cells['n:RetryFailed']!.row });
        expect(cells['n:Cart@Retry']).toBeUndefined();
        expect(render.edges.find((e) => e.type === 'semantic' && e.kind === 'reads')).toMatchObject({ source: 'n:Cart@RetryFailed', target: 'n:RetryFailed' });
        expect(cells['n:Customer']).toBeUndefined();
        const g = laidOut(render, s);
        // every edge between a copy and its command joins neighbouring cells
        for (const e of render.edges.filter((x) => x.type === 'semantic' && ['by', 'reads', 'handledBy'].includes(x.kind))) {
            const [a, b] = [cells[e.source]!, cells[e.target]!];
            expect(Math.abs(a.col - b.col) + Math.abs(a.row - b.row)).toBe(1);
        }
        expect(gridViolations(g)).toEqual([]);
    });

    test('alternatives at one step share their notes: one command into both outcomes, one policy after both (ADR 0032 §13)', async () => {
        const s = await parse(`storming A {
  event ClockedIn
  event Passed
  event Detected
  event RollCalled
  actor Manager
  aggregate Check
  aggregate RollCall
  readmodel Results { from Passed, Detected }
  command Import { handledBy Check emits Passed, Detected }
  command Conduct { handledBy RollCall emits RollCalled }
  policy AfterCheck { on Passed, Detected reads Results issues Conduct by Manager }
  hotspot Why { on Detected }
  stage Attendance {
    timeline Normal { ClockedIn Passed RollCalled }
    exception Found { ClockedIn Detected then RollCalled }
  }
}
`);
        const render = projectView(s, DL);
        const cells = render.grid!.cells;
        const at = (eventId: string) => cells[only(render, eventId).id]!;
        expect(at('Detected').col).toBe(at('Passed').col);
        // one note of each, in the band above the main flow
        const notes = (elementId: string) => render.nodes.filter((n) => n.type === 'element' && n.elementId === elementId).map((n) => n.id);
        for (const [element, ids] of [
            ['Import', ['n:Import']],
            ['AfterCheck', ['n:AfterCheck']],
            ['Results', ['n:Results@AfterCheck']],
            ['Manager', ['n:Manager@AfterCheck']],
        ] as const)
            expect(notes(element)).toEqual([...ids]);
        expect(cells['n:Import']!.row).toBe(at('Passed').row - 1);
        expect(cells['n:AfterCheck']!.row).toBe(at('Passed').row - 1);
        // its lines join the event notes of both lanes: the aggregate emits both; the read model is fed by both, which
        // trigger the policy through it (ADR 0032 §12)
        const lines = render.edges.filter((e) => e.type === 'semantic').map((e) => `${e.kind}:${eventOf(render, e.source)}->${eventOf(render, e.target)}`);
        expect(lines).toEqual(
            expect.arrayContaining([
                'emits:n:Check@Import->Passed',
                'emits:n:Check@Import->Detected',
                'readmodel-from:Passed->n:Results@AfterCheck',
                'readmodel-from:Detected->n:Results@AfterCheck',
                'reads:n:Results@AfterCheck->n:Manager@AfterCheck',
                'by:n:Manager@AfterCheck->n:AfterCheck',
                'issues:n:AfterCheck->n:Conduct',
            ]),
        );
        expect(lines.filter((l) => l.startsWith('on:'))).toEqual([]);
        // a hotspot on an event stays on its own note
        expect(cells['n:Why']).toEqual({ col: at('Detected').col, row: at('Detected').row - 1 });
        expect(gridViolations(laidOut(render, s))).toEqual([]);
    });

    test("a command's `on` runs from the event to the actor beside the command, at the step before (ADR 0032 §14)", async () => {
        const s = await parse(`storming A {
  event ClockedIn
  event Passed
  event Detected
  actor Staff
  aggregate Check
  command Import { by Staff on ClockedIn handledBy Check emits Passed, Detected }
  stage Attendance {
    timeline Normal { ClockedIn Passed }
    exception Found { ClockedIn Detected }
  }
}
`);
        for (const options of [DL, { ...DL, stageId: 'Attendance' }, { ...DL, timelineId: 'Normal' }, { ...DL, timelineId: 'Found' }]) {
            const render = projectView(s, options);
            const lines = render.edges.filter((e) => e.type === 'semantic').map((e) => `${e.kind}:${eventOf(render, e.source)}->${eventOf(render, e.target)}`);
            expect(lines).toEqual(expect.arrayContaining(['command-on:ClockedIn->n:Staff@Import', 'by:n:Staff@Import->n:Import']));
            expect(lines.filter((l) => l.startsWith('command-on:'))).toHaveLength(1);
        }
        const render = projectView(s, DL);
        const cells = render.grid!.cells;
        // the actor still stands on top of its command, the line comes from the step before
        expect(cells['n:Staff@Import']).toEqual({ col: cells['n:Import']!.col, row: cells['n:Import']!.row - 1 });
        expect(cells[only(render, 'ClockedIn').id]!.col).toBeLessThan(cells['n:Import']!.col);
    });

    test('the cause of an event, with its actor and aggregate, in every view of it: the stages, the stage, a main flow and an exception', async () => {
        const s = await parse(text);
        // Pay emits Paid (the main flow) and Failed (the exception); no policy issues it
        const views: [ViewOptions, string][] = [
            [DL, 'Paid'],
            [{ ...DL, stageId: 'Ordering' }, 'Paid'],
            [{ ...DL, timelineId: 'Main' }, 'Paid'],
            [{ ...DL, timelineId: 'Failure' }, 'Failed'],
        ];
        for (const [options, eventId] of views) {
            const render = projectView(s, options);
            const event = only(render, eventId).id;
            const { command, aggregate } = chainInto(render, event);
            const key = command.slice(2);
            expect(render.nodes.find((n) => n.id === command)).toMatchObject({ elementId: 'Pay' });
            expect(aggregate).toBe(`n:Order@${key}`);
            const ids = render.edges.filter((e) => e.type === 'semantic').map((e) => `${e.kind}:${e.source}->${e.target}`);
            expect(ids).toEqual(expect.arrayContaining([`by:n:Customer@${key}->${command}`, `handledBy:${command}->${aggregate}`]));
            // never an emits from the command itself: it goes through its aggregate
            expect(render.edges.some((e) => e.type === 'semantic' && e.kind === 'emits' && e.source === command)).toBe(false);
            if (render.grid) {
                const cells = render.grid.cells;
                expect(cells[command]!.col).toBeLessThan(cells[aggregate!]!.col);
                expect(cells[aggregate!]!.col).toBeLessThan(cells[event]!.col);
                expect(gridViolations(laidOut(render, s))).toEqual([]);
            }
            // Big Picture: none of them
            const bp = projectView(s, { ...options, level: 'big-picture' });
            expect(elementsOf(bp)).not.toContain('Pay');
        }
        // Failed is not in the main flow: its emits is not drawn there
        const main = projectView(s, { ...DL, timelineId: 'Main' });
        expect(main.edges.some((e) => e.type === 'semantic' && e.kind === 'emits' && eventOf(main, e.target) === 'Failed')).toBe(false);
    });

    test('the cause of a step of the convenience store (EnterPin) in the stages, the stage, its main flow and an exception', async () => {
        const s = await parse(
            (await read('convenience-store-stages.dtes')).replace(
                '  stage Preparation',
                [
                    '  actor Resident',
                    '  aggregate Card',
                    '  command EnterPin {\n    by Resident\n    handledBy Card\n    emits PinEntered\n  }',
                    '  command ResetPin {\n    by Resident\n    emits PinResetAtCityOffice\n  }',
                    '  stage Preparation',
                ].join('\n'),
            ),
        );
        const has = (options: ViewOptions, ids: string[]): void => {
            const render = projectView(s, options);
            expect(elementsOf(render)).toEqual(expect.arrayContaining(ids));
            if (render.grid) expect(gridViolations(laidOut(render, s))).toEqual([]);
        };
        const enterPin = ['EnterPin', 'Resident', 'Card'];
        const resetPin = ['ResetPin', 'Resident'];
        has(DL, [...enterPin, ...resetPin]);
        has({ ...DL, stageId: 'Issuance' }, [...enterPin, ...resetPin]);
        has({ ...DL, timelineId: 'IssuanceFlow' }, enterPin);
        has({ ...DL, timelineId: 'PinLockedBranch' }, resetPin);
        const stage = projectView(s, { ...DL, stageId: 'Issuance' });
        const pinEntered = only(stage, 'PinEntered').id;
        expect(chainInto(stage, pinEntered)).toEqual({ command: 'n:EnterPin', aggregate: 'n:Card@EnterPin' });
        expect(stage.grid!.cells['n:Card@EnterPin']).toEqual({ col: stage.grid!.cells[pinEntered]!.col - 1, row: stage.grid!.cells[pinEntered]!.row - 1 });
    });
});

describe('the grammar of ADR 0032 in a view of stages', () => {
    const text = `storming G {
  event Asked
  event Allocated
  event Notified {
    from Bank
  }
  external Batch
  external Bank
  readmodel Requests {
    from Asked
  }
  command Allocate {
    by Batch
    reads Requests
    handledBy Bank
    emits Allocated
  }
  hotspot Why "なぜ外部？" {
    on Allocate
  }
  stage S {
    timeline Main {
      Asked
      Allocated
      Notified
    }
  }
}
`;
    test('read model → issuer above its command, the external system handling it, a hotspot on the command above the chain', async () => {
        const s = await parse(text);
        const render = projectView(s, DL);
        const cells = render.grid!.cells;
        const at = (eventId: string) => cells[only(render, eventId).id]!;
        const command = cells['n:Allocate']!;
        expect(command.row).toBe(at('Allocated').row - 1);
        // the issuer on top of its command; the read model it looks at on the issuer's row, on the left
        expect(cells['n:Batch@Allocate']).toEqual({ col: command.col, row: command.row - 1 });
        expect(cells['n:Requests@Allocate']).toEqual({ col: command.col - 1, row: command.row - 1 });
        // the handler, an external system, between the command and its event
        expect(cells['n:Bank@Allocate']).toEqual({ col: command.col + 1, row: command.row });
        expect(cells['n:Bank@Allocate']!.col).toBe(at('Allocated').col - 1);
        // the hotspot on the command, above its chain
        expect(cells['n:Why']).toEqual({ col: command.col, row: command.row - 2 });
        // the external system an event comes from: in the handler's column, above the event
        const source = render.nodes.find((n) => n.type === 'element' && n.elementId === 'Bank' && n.use === only(render, 'Notified').id)!;
        expect(cells[source.id]).toEqual({ col: at('Notified').col - 1, row: at('Notified').row - 1 });
        const edges = render.edges.filter((e) => e.type === 'semantic').map((e) => `${e.kind}:${e.source}->${e.target}`);
        expect(edges).toEqual(
            expect.arrayContaining([
                'reads:n:Requests@Allocate->n:Batch@Allocate',
                `readmodel-from:${only(render, 'Asked').id}->n:Requests@Allocate`,
                `emits:n:Bank@Allocate->${only(render, 'Allocated').id}`,
                `event-from:${source.id}->${only(render, 'Notified').id}`,
                'hotspot-on:n:Why->n:Allocate',
            ]),
        );
        expect(gridViolations(laidOut(render, s))).toEqual([]);
        // Big Picture: a hotspot on a command is not drawn
        expect(Object.keys(projectView(s, BP).grid!.cells).filter((id) => id.startsWith('n:'))).toEqual([]);
    });
});

describe('a handler shared by the chains converging on one event note, in a view of stages', () => {
    const text = `storming M {
  event Requested
  event Rejected
  event Next
  actor Clerk
  external Orders
  aggregate Request
  aggregate Inbox
  command Receive {
    by Orders
    handledBy Request
    emits Requested, Rejected
  }
  command Upload {
    by Clerk
    handledBy Request
    emits Requested, Rejected
  }
  command Create {
    by Clerk
    handledBy Request
    emits Requested
  }
  command Note {
    by Clerk
    handledBy Inbox
    emits Requested
  }
  stage S {
    timeline Main {
      group Got {
        Requested
        Rejected
      }
      Next
    }
  }
}
`;
    test('one handler per event note, at the middle of the rows of its commands, next to each other; no crossings', async () => {
        const s = await parse(text);
        const render = projectView(s, DL);
        const cells = render.grid!.cells;
        const merged = render.nodes.filter((n) => n.type === 'element' && n.commands);
        // before Requested: Receive, Upload and Create through Request; before Rejected: Receive and Upload
        expect(merged.map((n) => [n.id.replace(/@\*.*\//, '@*…/'), n.type === 'element' && n.commands])).toEqual([
            ['n:Request@*…/Rejected', ['Receive', 'Upload']],
            ['n:Request@*…/Requested', ['Create', 'Receive', 'Upload']],
        ]);
        // Note goes through its own handler, Inbox: never merged with another one
        expect(cells['n:Inbox@Note']).toBeDefined();
        for (const m of merged) {
            const rows = m.type === 'element' ? m.commands!.map((c) => cells[`n:${c}`]!.row) : [];
            const [low, high] = [Math.min(...rows), Math.max(...rows)];
            expect(cells[m.id]!.row).toBeGreaterThanOrEqual(low);
            expect(cells[m.id]!.row).toBeLessThanOrEqual(high);
            // its commands next to each other: no other command between them
            const between = render.nodes.filter((n) => n.type === 'element' && n.kind === 'command' && cells[n.id]!.row >= low && cells[n.id]!.row <= high);
            expect(between.map((n) => n.id.slice(2)).sort()).toEqual(m.type === 'element' ? [...m.commands!].sort() : []);
            expect(cells[m.id]!.col).toBe(cells['n:Inbox@Note']!.col);
        }
        expect(new Set(merged.map((m) => `${cells[m.id]!.col}:${cells[m.id]!.row}`)).size).toBe(merged.length);
        expect(gridViolations(laidOut(render, s))).toEqual([]);
        // selecting one command keeps its path through the merged handler, not the other commands
        const edges = render.edges.filter((e) => e.type === 'semantic' && e.kind === 'handledBy' && e.target === merged[1]!.id);
        expect(edges.map((e) => e.source).sort()).toEqual(['n:Create', 'n:Receive', 'n:Upload']);
    });

    test('places the merged handler of an exception outcome when all its commands stand in the trunk', async () => {
        const s = await parse(`storming Cabinet {
  event CheckStarted
  event LockOpened
  event LockJammed
  actor Keeper
  aggregate Lock
  command TurnKey {
    by Keeper
    handledBy Lock
    emits LockOpened, LockJammed
  }
  command TrySpareKey {
    by Keeper
    handledBy Lock
    emits LockOpened, LockJammed
  }
  hotspot KeySticks {
    on Lock
  }
  stage Opening {
    timeline Main { CheckStarted LockOpened }
    exception Jam { CheckStarted LockJammed }
  }
}`);
        const render = projectView(s, DL);
        const jam = only(render, 'LockJammed').id;
        const handler = `n:Lock@*${jam}`;
        const { cells, slots } = render.grid!;
        expect(slots[handler]).toBe(jam);
        expect(cells[handler]).toEqual({ col: cells[jam]!.col - 1, row: cells[jam]!.row - 1 });
        expect(cells[handler]!.row).toBeGreaterThan(cells['n:TurnKey']!.row);
        expect(cells[handler]!.row).toBeGreaterThan(cells['n:TrySpareKey']!.row);
        const hotspot = render.edges.find((e) => e.type === 'semantic' && e.kind === 'hotspot-on' && e.target === handler)!.source;
        expect(cells[hotspot]).toEqual({ col: cells[handler]!.col, row: cells[handler]!.row - 1 });
        for (const spacing of ['normal', 'compact'] as const) {
            const graph = layoutGrid(renderToGraph(render, s), spacing);
            expect(graph.nodeLayout[handler]).toBeDefined();
            expect(gridViolations(graph)).toEqual([]);
        }
    });
});

describe('gaps an open hotspot keeps open, and a policy applied by hand (ADR 0032)', () => {
    const text = `storming G {
  event Asked
  event Done
  actor Clerk
  aggregate Desk
  command Undecided {
    by Clerk
    emits Asked
  }
  command Orphan {
    emits Done
  }
  policy ByHand {
    by Clerk
    on Asked
    issues Orphan
  }
  hotspot WhoHandles "何が処理する？" {
    on Undecided
  }
  stage S {
    timeline Main {
      Asked
      Done
    }
  }
}
`;
    test('the empty slot of an undecided handler beside its command; the actor of a policy above it', async () => {
        const s = await parse(text);
        const render = projectView(s, DL);
        const cells = render.grid!.cells;
        const gap = render.nodes.find((n) => n.type === 'gap');
        expect(gap).toEqual({
            type: 'gap',
            id: 'n:?handledBy@Undecided',
            commandId: 'Undecided',
            hotspotId: 'WhoHandles',
            missing: 'handledBy',
            use: 'Undecided',
        });
        expect(cells['n:?handledBy@Undecided']).toEqual({ col: cells['n:Undecided']!.col + 1, row: cells['n:Undecided']!.row });
        // Orphan is issued by the policy: no gap (and its missing handler is an error, not a question)
        expect(render.nodes.filter((n) => n.type === 'gap')).toHaveLength(1);
        expect(cells['n:Clerk@ByHand']).toEqual({ col: cells['n:ByHand']!.col, row: cells['n:ByHand']!.row - 1 });
        expect(render.edges.some((e) => e.type === 'semantic' && e.id === 'by:Clerk->ByHand@n:Clerk@ByHand->n:ByHand')).toBe(true);
        expect(gridViolations(laidOut(render, s))).toEqual([]);
        // at Big Picture, nothing of it
        expect(projectView(s, BP).nodes.some((n) => n.type === 'gap')).toBe(false);
    });
});

describe('lines at Design Level: only what the placement cannot show, each saying what it means (ADR 0032)', () => {
    test('an exception branching off and its then are drawn and explained; the rest of the time order is not drawn', async () => {
        const s = await parse(`storming L {
  event A
  event B
  event X
  stage S {
    timeline Main {
      A
      B
    }
    exception Fail "失敗" {
      A
      X
      then B
    }
  }
}
`);
        const graph = renderToGraph(projectView(s, DL), s);
        const shown = graph.edges.filter((e) => !e.hidden);
        const said = (e: (typeof shown)[number]) => [e.kind, e.relation?.kind, e.relation?.names?.map((n) => n.ja.label)];
        expect(shown.map(said)).toEqual(
            expect.arrayContaining([
                ['esException', 'branches', ['失敗']],
                ['esRejoin', 'returns', ['失敗']],
            ]),
        );
        expect(shown.filter((e) => e.kind === 'esSequence')).toEqual([]);
        // Big Picture keeps the time order
        const big = renderToGraph(projectView(s, BP), s);
        expect(big.edges.filter((e) => e.kind === 'esSequence' && !e.hidden).map((e) => e.relation?.kind)).toEqual(['order']);
    });
});

describe('the line into an exception’s lane at Design Level, when the design already joins its events (ADR 0032 §15)', () => {
    /** A storming whose exception branches off after A, its first event X decided by `decider` from what A shows. */
    const storming = (decider: string): string => `storming L {
  event A
  event B
  event C
  event X
  actor Manager
  aggregate Request
  readmodel Requests { from A }
  command Ask { emits A }
  command Decide {
${decider}
    handledBy Request
    emits B, X
  }
  stage S {
    timeline Main {
      A
      B
      C
    }
    exception Rejected "却下" {
      A
      X
      then C
    }
  }
}
`;
    const branch = (graph: ReturnType<typeof renderToGraph>) => graph.edges.find((e) => e.relation?.kind === 'branches')!;
    const rejoin = (graph: ReturnType<typeof renderToGraph>) => graph.edges.find((e) => e.kind === 'esRejoin')!;

    test('not drawn when a chain of lines joins them (A → Requests → Manager → Decide → Request → X); its label stays', async () => {
        const s = await parse(storming('    by Manager\n    reads Requests'));
        const graph = renderToGraph(projectView(s, DL), s);
        expect(branch(graph)).toMatchObject({ hidden: true, labelDrawn: true });
        expect(branch(graph).label?.ja.label).toBe('却下');
        // the `then` is drawn as before
        expect(rejoin(graph).hidden).toBeUndefined();
        // still laid out: its label has its place
        expect(layoutGrid(graph).edgeLayout[branch(graph).id]?.label).toBeDefined();
    });

    test('drawn when nothing joins them (the actor does not look at what A shows); at Big Picture, always', async () => {
        const s = await parse(storming('    by Manager'));
        const graph = renderToGraph(projectView(s, DL), s);
        expect(branch(graph).hidden).toBeUndefined();
        expect(branch(graph).labelDrawn).toBeUndefined();
        expect(rejoin(graph).hidden).toBeUndefined();
        const joined = await parse(storming('    by Manager\n    reads Requests'));
        const big = renderToGraph(projectView(joined, BP), joined);
        expect(branch(big).hidden).toBeUndefined();
        expect(rejoin(big).hidden).toBeUndefined();
    });

    test('not through another event: a chain through B does not join A to X', async () => {
        const s = await parse(`storming L {
  event A
  event B
  event X
  actor Clerk
  policy OnB { on B issues Decide }
  command Go { by Clerk on A emits B }
  command Decide { emits X }
  stage S {
    timeline Main {
      A
      B
    }
    exception Rejected {
      A
      X
    }
  }
}
`);
        const graph = renderToGraph(projectView(s, DL), s);
        expect(branch(graph).hidden).toBeUndefined();
    });
});

describe('without the exceptions (「例外を表示」 off)', () => {
    const text = `storming T {
  event A
  event B
  event C
  event X
  event Y
  hotspot OnX "X は？" {
    on X
  }
  hotspot OnB "B は？" {
    on B
  }
  stage P {
    timeline Main {
      A
      B
      C
    }
    exception Fail {
      B
      X
      then C
    }
    exception AlsoMain {
      A
      C
    }
  }
}
`;
    test('their steps, the events only they have and the hotspots on those events are not drawn; nor their `then`s', async () => {
        const s = await parse(text);
        const all = projectView(s, BP);
        const without = projectView(s, { level: 'big-picture', hidden: ['exceptions'] });
        expect(without.options).toEqual({ level: 'big-picture', hidden: ['exceptions'] });
        // Y is in no timeline: shown either way, below the stages
        expect(
            eventNodes(all)
                .map((n) => n.eventId)
                .sort(),
        ).toEqual(['A', 'B', 'C', 'C', 'X', 'Y']);
        expect(
            eventNodes(without)
                .map((n) => n.eventId)
                .sort(),
        ).toEqual(['A', 'B', 'C', 'Y']);
        expect(without.nodes.some((n) => n.id === 'n:OnX')).toBe(false);
        expect(without.nodes.some((n) => n.id === 'n:OnB')).toBe(true);
        expect(edgesOf(all, 'rejoin')).toEqual(['X -> C']);
        expect(edgesOf(without, 'rejoin')).toEqual([]);
        expect(stormingViewKey(without.options)).toBe('big-picture|-exceptions');
        expect(stormingGraphId('T', { level: 'big-picture', stageId: 'P', hidden: ['exceptions'] })).toBe('storming:T:big-picture:@P-exceptions');
        // a stage's view alike
        const stage = projectView(s, { level: 'big-picture', stageId: 'P', hidden: ['exceptions'] });
        expect(
            eventNodes(stage)
                .map((n) => n.eventId)
                .sort(),
        ).toEqual(['A', 'B', 'C']);
        // an exception's own view is as ever
        expect(eventNodes(projectView(s, { level: 'big-picture', timelineId: 'Fail' })).map((n) => n.eventId)).toEqual(['B', 'X']);
    });

    test('the user’s storming: the main flows only, still one straight row', () => {
        const without = projectView(STAGED, { level: 'big-picture', hidden: ['exceptions'] });
        expect(
            eventNodes(without)
                .map((n) => n.eventId)
                .sort(),
        ).toEqual([...MAIN].sort());
        expect(Object.values(without.grid!.cells).every((c) => c.row === 0)).toBe(true);
        expect(without.edges.filter((e) => e.type === 'rejoin')).toEqual([]);
    });
});

describe('without the exceptions at Design Level: the elements of the events only exceptions have go with them', () => {
    // EnterPin emits a main flow's event and an exception's: kept. ForgetPin emits only PinForgotten, GuidePinReset is on
    // only PinLocked and the ResetPin it issues emits only PinResetAtCityOffice (all of exceptions only): not drawn, nor
    // their copies of Resident, MyNumberCard and LockedCards (which no other command has).
    const extra = [
        '  actor Resident "住民"',
        '  readmodel LockedCards "ロック中のカード"',
        '  aggregate MyNumberCard "マイナンバーカード"',
        '  command EnterPin "暗証番号を入力する" {\n    by Resident\n    handledBy MyNumberCard\n    emits PinEntered\n    emits PinLocked\n  }',
        '  command ForgetPin "暗証番号を思い出せない" {\n    by Resident\n    handledBy MyNumberCard\n    emits PinForgotten\n  }',
        '  command ResetPin "暗証番号を再設定する" {\n    handledBy MyNumberCard\n    emits PinResetAtCityOffice\n  }',
        '  policy GuidePinReset "再設定を案内する" {\n    on PinLocked\n    reads LockedCards\n    issues ResetPin\n  }',
        '  stage Preparation',
    ].join('\n');
    const storming = async (): Promise<Storming> => parse((await read('convenience-store-stages.dtes')).replace('  stage Preparation', extra));
    const KEPT = ['n:EnterPin', 'n:Resident@EnterPin', 'n:MyNumberCard@EnterPin'];
    const GONE = [
        'n:ForgetPin',
        'n:Resident@ForgetPin',
        'n:MyNumberCard@ForgetPin',
        'n:GuidePinReset',
        'n:ResetPin',
        'n:LockedCards@GuidePinReset',
        'n:MyNumberCard@ResetPin',
    ];
    const ids = (render: RenderGraph): string[] => render.nodes.map((n) => n.id);
    const views: ViewOptions[] = [DL, { ...DL, stageId: 'Issuance' }];

    test('the stages and the stage: hidden with the toggle off, drawn as before with it on', async () => {
        const s = await storming();
        for (const options of views) {
            const without = projectView(s, { ...options, hidden: ['exceptions'] });
            expect(ids(without)).toEqual(expect.arrayContaining(KEPT));
            for (const id of GONE) expect(ids(without)).not.toContain(id);
            // nothing of theirs is left below the sections, and no edge goes to a hidden element
            for (const n of without.nodes)
                if (n.type === 'element') expect(['ForgetPin', 'GuidePinReset', 'ResetPin', 'CityOfficer']).not.toContain(n.elementId);
            const all = new Set(ids(without));
            for (const e of without.edges) expect(all.has(e.source) && all.has(e.target)).toBe(true);
            // EnterPin's emits of PinLocked goes with PinLocked; that of PinEntered stays, its copies beside it
            const emits = without.edges
                .filter((e) => e.type === 'semantic' && e.kind === 'emits')
                .map((e) => `${eventOf(without, e.source)}->${eventOf(without, e.target)}`);
            expect(emits).toContain('n:MyNumberCard@EnterPin->PinEntered');
            expect(emits.some((e) => e.endsWith('->PinLocked'))).toBe(false);
            const cells = without.grid!.cells;
            // the chain left of its event: command (its actor on top), aggregate, event
            const pinEntered = cells[only(without, 'PinEntered').id]!;
            expect(cells['n:EnterPin']!.col).toBe(cells['n:Resident@EnterPin']!.col);
            expect(cells['n:MyNumberCard@EnterPin']!.col).toBe(pinEntered.col - 1);
            expect(gridViolations(laidOut(without, s))).toEqual([]);
            expect(gridViolations(layoutGrid(renderToGraph(without, s), 'compact'))).toEqual([]);

            // with the exceptions, all of them (EnterPin also emits PinLocked: a note at each of its events' steps)
            const on = projectView(s, options);
            expect(elementsOf(on)).toEqual(
                expect.arrayContaining(['EnterPin', 'ForgetPin', 'GuidePinReset', 'ResetPin', 'Resident', 'MyNumberCard', 'LockedCards']),
            );
        }
    });

    test('a policy on a main flow’s event stays, the command it issues that emits only an exception’s event goes; so does one only a hidden policy issues', async () => {
        const s = await parse(`storming T {
  event A
  event B
  event X
  readmodel Inbox
  readmodel Board
  command Fix {
    emits X
  }
  command Notify
  policy OnA {
    on A
    issues Fix
  }
  policy OnX {
    on X
    reads Inbox
    issues Notify
  }
  timeline Main {
    A
    B
  }
  exception Fail {
    A
    X
  }
}
`);
        const without = projectView(s, { ...DL, hidden: ['exceptions'] });
        expect(
            ids(without)
                .filter((id) => id.startsWith('n:'))
                .sort(),
        ).toEqual(['n:Board', 'n:OnA']);
        expect(without.edges.filter((e) => e.type === 'semantic').map((e) => e.semantic)).toEqual(['on:A->OnA']);
        expect(
            ids(projectView(s, DL))
                .filter((id) => id.startsWith('n:'))
                .sort(),
        ).toEqual(['n:Board', 'n:Fix', 'n:Inbox@OnX', 'n:Notify', 'n:OnA', 'n:OnX']);
    });
});

describe('several main flows', () => {
    const text = `storming M {
  event A
  event B
  event C
  event D
  event E
  event X
  stage P {
    exception Fail {
      A
      X
    }
    timeline Trunk {
      A
      B
      C
    }
    timeline Shortcut "近道" {
      A
      D
      C
    }
    timeline Late {
      B
      E
    }
  }
}
`;
    test('the first is the trunk, straight; another branches off it as a flow (not an exception), above the exceptions', async () => {
        const s = await parse(text);
        const render = projectView(s, BP);
        const cell = (eventId: string, i = 0) => render.grid!.cells[nodesOf(render, eventId)[i]!.id]!;
        expect([cell('A'), cell('B')].map((c) => c.row)).toEqual([0, 0]);
        // C twice: on the trunk and on the shortcut (what follows a branch is its own)
        expect(
            nodesOf(render, 'C')
                .map((n) => render.grid!.cells[n.id]!.row)
                .sort((a, b) => a - b),
        ).toEqual([0, 1]);
        expect(cell('D')).toEqual({ col: 1, row: 1 });
        expect(cell('X').row).toBeGreaterThan(cell('D').row);
        expect(cell('E')).toEqual({ col: 2, row: cell('E').row });
        expect(cell('E').row).toBeLessThan(cell('X').row);
        const graph = renderToGraph(render, s);
        const into = (eventId: string) => graph.edges.find((e) => e.target === nodesOf(render, eventId)[0]!.id)!;
        expect(into('D')).toMatchObject({ kind: 'esSequence', label: { ja: { label: '近道' } } });
        expect(into('X').kind).toBe('esException');
        expect(gridViolations(laidOut(render, s))).toEqual([]);
    });
});

describe('exceptions without stages', () => {
    const text = `storming N {
  event A
  event B
  event C
  event X
  timeline Main {
    A
    B
    C
  }
  exception Fail {
    B
    X
    then C
  }
}
`;
    test('the top-level timelines are one section, without a frame: the trunk straight, the exception below', async () => {
        const s = await parse(text);
        const render = projectView(s, BP);
        expect(render.nodes.some((n) => n.type === 'stage')).toBe(false);
        expect(render.grid!.frames).toEqual({});
        expect(only(render, 'B').occurrences.map((o) => o.timelineId)).toEqual(['Fail', 'Main']);
        expect(render.grid!.cells[only(render, 'X').id]).toEqual({ col: 2, row: 1 });
        expect(edgesOf(render, 'rejoin')).toEqual(['X -> C']);
        expect(gridViolations(laidOut(render, s))).toEqual([]);
    });
});
