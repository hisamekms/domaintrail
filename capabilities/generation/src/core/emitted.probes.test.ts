import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { check, generateFromAnalysis } from '../test-helpers.js';

const TSC = path.join(import.meta.dir, '..', '..', '..', '..', 'node_modules', '.bin', 'tsc');
const MODEL = `context Billing {
  id InvoiceId: UUID
  event Paid { invoiceId: InvoiceId amount: Int }
}
context Shop {
  id OrderId: UUID
  id SiteId: UUID
  event RefundRequested { orderId: OrderId reason: String }
  event OrderConfirmed { orderId: OrderId }
  event Renamed { orderId: OrderId title: String }
  event Stepped { orderId: OrderId }
  event A { orderId: OrderId }
  event C { orderId: OrderId }
  event B { orderId: OrderId }
  event StorePaused { siteId: SiteId }
  event CenterPaused { siteId: SiteId }
  aggregate Order {
    id: OrderId
    title: String
    initial Draft
    state Draft
    state Confirmed
    state Cancelled
    command cancel(reason: String) Draft | Confirmed -> Cancelled
      changes title = reason
      emits RefundRequested when Confirmed ->
      ensures { match (before) { Confirmed => emitted.RefundRequested.orderId == after.id, Draft => true } }
    command rename(t: String) Draft -> Draft changes title = t
      emits Renamed?, Stepped[1..*]
      ensures { emitted.Renamed != null && emitted.Renamed.title == t && emitted.Stepped.every(s => s.orderId == after.id) }
    command finish(x: Int) {
      outcome done: Draft | Confirmed -> Cancelled select { x > 0 }
        emits A, C
        ensures { emitted.A.orderId == after.id && emitted.C.orderId == after.id }
      outcome held: Draft -> Confirmed select { x <= 0 }
        emits B ensures { emitted.B.orderId == after.id }
    }
    command pay(i: Billing.InvoiceId) Draft -> Draft
      emits Billing.Paid
      ensures { emitted.Billing.Paid.invoiceId == i && emitted.Billing.Paid.amount > 0 }
  }
  aggregate Site {
    id: SiteId
    initial Active
    state Active
    state Paused
    command pause()
    kind Store {
      create command openStore(id: SiteId) { outcome opened: -> Active changes id = id }
      on pause {
        outcome paused: Active -> Paused
          emits StorePaused
          ensures { emitted.StorePaused.siteId == after.id }
      }
    }
    kind Center {
      create command openCenter(id: SiteId) { outcome opened: -> Active changes id = id }
      on pause {
        outcome paused: Active -> Paused
          emits CenterPaused
          ensures { emitted.CenterPaused.siteId == after.id }
      }
    }
  }
}`;

describe('emitted event probes', () => {
    let dir = '';
    let generated: Awaited<ReturnType<typeof check>>;
    let shopSource = '';

    beforeAll(async () => {
        dir = await mkdtemp('/tmp/domaintrail-emitted-');
        generated = await check({ 'events.dt': MODEL });
        expect(generated.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        for (const file of generateFromAnalysis(generated)) {
            if (file.path === 'Shop.ts') shopSource = file.content;
            const target = path.join(dir, 'generated', file.path);
            await import('node:fs/promises').then(({ mkdir }) => mkdir(path.dirname(target), { recursive: true }));
            await writeFile(target, file.content);
        }
    });

    afterAll(async () => {
        if (dir) await rm(dir, { recursive: true, force: true });
    });

    test('source and kind branches, optional events and event lists compile with strict TypeScript', async () => {
        expect(shopSource).toContain(
            "if (!('Shop.RefundRequested' in value.Cancelled.events)) return { id: 'Shop.Order:cancel.ensures', outcome: 'Cancelled', kind: 'ensures', source: 'match (before) { Confirmed => emitted.RefundRequested.orderId == after.id, Draft => true }' };",
        );
        expect(shopSource).toContain("value.Cancelled.events['Shop.RefundRequested'].orderId === value.Cancelled.aggregate.id");
        expect(shopSource).toContain("events['Shop.StorePaused'].siteId ===");
        const result = Bun.spawnSync(
            [
                process.execPath,
                TSC,
                '--noEmit',
                '--strict',
                '--target',
                'ES2023',
                '--module',
                'preserve',
                '--moduleResolution',
                'bundler',
                '--lib',
                'ES2023,DOM',
                'generated/index.ts',
            ],
            { cwd: dir },
        );
        expect(result.exitCode).toBe(0);
        expect(result.stderr.toString() + result.stdout.toString()).toBe('');
    });

    test('a bound shorthand decide constructor rejects a wrong emitted event field', async () => {
        const Shop = await import(path.join(dir, 'generated', 'Shop.ts'));
        const rt = await import(path.join(dir, 'generated', '_runtime.ts'));
        const id = '00000000-0000-4000-8000-000000000001';
        const before = { state: 'Confirmed', id, title: 'old' };
        const ok = (value: object) => ({ ok: true, value });
        const decide = Shop.decideCancelOrder({
            Confirmed: (_order: object, args: { reason: string }) =>
                ok({
                    Cancelled: {
                        set: { title: args.reason },
                        events: { 'Shop.RefundRequested': { type: 'Shop.RefundRequested', orderId: '00000000-0000-4000-8000-000000000002', reason: 'wrong' } },
                    },
                }),
        });
        expect(() => decide(before, { reason: 'requested' })).toThrow(
            'DomainTrail postcondition violated: Shop.Order:cancel.ensures: match (before) { Confirmed => emitted.RefundRequested.orderId == after.id, Draft => true }',
        );
        const rename = Shop.decideRenameOrder({
            Draft: (_order: object, args: { t: string }) =>
                ok({
                    Draft: { set: { title: args.t }, events: { 'Shop.Stepped': [{ type: 'Shop.Stepped', orderId: '00000000-0000-4000-8000-000000000002' }] } },
                }),
        });
        expect(() => rename({ state: 'Draft', id, title: 'old' }, { t: 'new' })).toThrow('DomainTrail postcondition violated: Shop.Order:rename.ensures:');
        expect(rt).toBeDefined();
    });
});

test('emitted event values cannot be compared as whole values', async () => {
    for (const expression of ['emitted == emitted', 'emitted.A == emitted.A']) {
        const result = await check({
            'bad.dt': `context Shop { id Id: UUID event A { id: Id } aggregate Order { id: Id command test() emits A ensures { ${expression} } } }`,
        });
        expect(result.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code)).toContain('M009');
    }
});

test('an optional event needs a null guard and repeated events are lists', async () => {
    const optional = await check({
        'bad.dt': `context Shop { id Id: UUID event Renamed { title: String } aggregate Order { id: Id command rename(t: String) emits Renamed? ensures { emitted.Renamed.title == t } } }`,
    });
    expect(optional.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code)).toContain('M009');
    const repeated = await check({
        'bad.dt': `context Shop { id Id: UUID event Step { orderId: Id } aggregate Order { id: Id command step() emits Step[1..*] ensures { emitted.Step.orderId == after.id } } }`,
    });
    expect(repeated.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code)).toContain('M009');
});

test('a command parameter cannot be used as an event type', async () => {
    const result = await check({
        'bad.dt': `context Shop { id Id: UUID event Placed { id: Id } aggregate Order { id: Id command replay(e: Placed) emits Placed ensures { emitted.Placed == e } } }`,
    });
    expect(result.diagnostics.filter((d) => d.severity === 'error').map((d) => d.code)).toContain('M001');
});
