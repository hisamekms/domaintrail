// Storming's analysis of the .dtes sources, given the Typed Model of the .dt sources (the project analysis runs it after
// Modeling's: capabilities/analysis/src/application/analyze.test.ts).
import { beforeAll, describe, expect, test } from 'bun:test';
import { analyzeDomain, policyQuestions } from '@domaintrail/modeling';
import type { DomainModel } from '@domaintrail/modeling';
import { analyzeStormings } from './analyze.js';

const DT = `context Delivery {
  id ShipmentId: UUID
  event ShipmentCancelled { shipmentId: ShipmentId }
  aggregate Shipment {
    id: ShipmentId
    state Pending
    state Cancelled
    command cancel() Pending -> Cancelled emits ShipmentCancelled
  }
}
`;

/** S003 (line 5, a local rule) and S010 (line 2, a ref the model lacks); the hotspot keeps the command's gaps an open question. */
const FLOW = `storming Delivery {
  event Gone { ref Delivery.ShipmentGone }
  command Cancel {
    ref Delivery.Shipment.cancel
    handledBy Gone
  }
  hotspot WhoCancels { on Cancel }
}
`;

const where = (d: { file: string; start: { line: number }; code: string }): string => `${d.file}:${d.start.line} ${d.code}`;

let model: DomainModel;
beforeAll(async () => {
    const a = await analyzeDomain([{ path: 'domain.dt', text: DT }]);
    expect(a.diagnostics).toEqual([]);
    model = a.model!;
});

describe('analyzeStormings', () => {
    test('links the refs against the model it is given, after the local rules, sorted', async () => {
        const a = await analyzeStormings([{ path: 'flow.dtes', text: FLOW }], model);
        expect(a.diagnostics.filter((d) => d.severity !== 'info').map(where)).toEqual(['flow.dtes:2 S010', 'flow.dtes:5 S003']);
        expect(a).toMatchObject({ files: ['flow.dtes'], syntaxOk: true, stormings: [{ id: 'Delivery' }] });
    });

    test('without a model the refs are not checked, the local rules are', async () => {
        const a = await analyzeStormings([{ path: 'flow.dtes', text: FLOW }], undefined);
        expect(a.diagnostics.filter((d) => d.severity !== 'info').map(where)).toEqual(['flow.dtes:5 S003']);
    });
});

describe('reaction command issuance (N11)', () => {
    const domain = `context Stock {
  id AllocationId: UUID
  event Picked { references allocationId: AllocationId -> Allocation }
  aggregate Allocation {
    id: AllocationId
    state Held
    state Consumed
    state Released
    command consume() Held -> Consumed
    command release() Held -> Released
  }
  policy ConsumePicked when Picked -> Allocation.consume
  policy ReleasePicked when Picked -> Allocation.release
}`;
    const manual = `storming Warehouse {
  actor Clerk "倉庫担当"
  external Partner "倉庫システム"
  command Consume { ref Stock.Allocation.consume by Clerk }
  command ConsumeExternal { ref Stock.Allocation.consume by Partner }
}`;
    const issued = `storming Picking {
  external Partner
  event Picked { from Partner ref Stock.Picked }
  command Consume { ref Stock.Allocation.consume }
  policy ConsumePicked { on Picked issues Consume }
}`;
    const analyze = async (reaction: boolean, ...stormings: string[]) => {
        const text = reaction ? domain.replace('command consume', 'reaction command consume') : domain;
        const dt = await analyzeDomain([{ path: 'stock.dt', text }]);
        expect(dt.diagnostics).toEqual([]);
        const es = await analyzeStormings(
            stormings.map((text, i) => ({ path: `flow${i}.dtes`, text })),
            dt.model,
        );
        const diagnostics = es.diagnostics.filter(({ code }) => code === 'S025' || code === 'S035' || code === 'S036');
        return { diagnostics, model: dt.model!, commandIssuance: es.commandIssuance };
    };

    test('S035 reports every direct issuer and retains the direct path', async () => {
        const { diagnostics, model, commandIssuance } = await analyze(true, manual, issued);
        expect(diagnostics.map(where)).toEqual(['flow0.dtes:4 S035', 'flow0.dtes:5 S035']);
        for (const [index, issuer] of ['倉庫担当', '倉庫システム'].entries()) {
            expect(diagnostics[index]).toMatchObject({
                severity: 'error',
                message: `The storming says ${issuer} starts 'Stock.Allocation.consume', declared as a reaction command at stock.dt:9. To resolve this, remove \`reaction\` from the .dt command, or model the manual start as its own .dt command.`,
            });
        }
        expect(policyQuestions(model, commandIssuance.contradicted).flatMap(({ findings }) => findings.flatMap(({ paths }) => paths))).toContainEqual(
            expect.objectContaining({ kind: 'direct', initiator: expect.objectContaining({ id: 'Stock.Allocation:consume' }) }),
        );
    });

    test('S025 covers the by clause on a reaction command sticky with an issuing policy', async () => {
        const mixed = issued
            .replace('ref Stock.Allocation.consume', 'ref Stock.Allocation.consume by Clerk')
            .replace('external Partner', 'actor Clerk\n  external Partner');
        expect((await analyze(true, mixed)).diagnostics.map(where)).toEqual(['flow0.dtes:5 S025']);
    });

    test('S036 needs policy issuance evidence and skips stickies with no issuer', async () => {
        expect((await analyze(false, issued)).diagnostics).toMatchObject([{ code: 'S036', severity: 'info' }]);
        expect((await analyze(false, issued, manual)).diagnostics).toEqual([]);
        const unspecified = 'storming Other { command Consume { ref Stock.Allocation.consume } }';
        expect((await analyze(false, unspecified, issued)).diagnostics).toMatchObject([{ code: 'S036', severity: 'info', file: 'flow1.dtes' }]);
        expect((await analyze(false, unspecified)).diagnostics).toEqual([]);
        expect((await analyze(true, issued, unspecified)).diagnostics).toEqual([]);
        expect((await analyze(false, issued.replace(' ref Stock.Allocation.consume', ''))).diagnostics).toEqual([]);
        expect((await analyze(false, 'storming BigPicture { event Picked { ref Stock.Picked } }')).diagnostics).toEqual([]);
    });

    test('S036 counts a policy with by Actor as a policy issuer', async () => {
        const applied = issued
            .replace('external Partner', 'actor Clerk\n  external Partner')
            .replace('on Picked issues Consume', 'on Picked by Clerk issues Consume');
        expect((await analyze(false, applied)).diagnostics).toMatchObject([{ code: 'S036', severity: 'info' }]);
    });
});
