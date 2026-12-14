import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { check, generateFromAnalysis, linkNodeModules } from '../test-helpers.js';
import { resolveGenerationConfig } from './config.js';
import { checkGeneratedNames } from './tsnames.js';

const MODEL = {
    'sales.dt': `context Sales {
  id OrderId: Decimal
  aggregate Order {
    id: OrderId
    command replace() emits Replaced
  }
  event Replaced {
    references orderId: OrderId -> Order from emitter
    references replacementFor: OrderId -> Order
  }
}
`,
    'dispatch.dt': `context Dispatch {
  id ShipmentId: String
  id InvoiceId: String
  id TrackerId: String
  aggregate Tracker {
    id: TrackerId
    state Active
    command report()
    kind One {
      create command openOne(id: TrackerId) {
        outcome opened: -> Active changes id = id
      }
      on report {
        outcome reported: Active -> Active emits Tracked
      }
    }
    kind Many {
      create command openMany(id: TrackerId) {
        outcome opened: -> Active changes id = id
      }
      on report {
        outcome reported: Active -> Active emits Tracked[0..*]
      }
    }
    kind Silent {
      create command openSilent(id: TrackerId) {
        outcome opened: -> Active changes id = id
      }
      on report {
        outcome reported: Active -> Active
      }
    }
  }
  event Tracked { references trackerId: TrackerId -> Tracker from emitter }
  aggregate Shipment {
    id: ShipmentId
    references order: Sales.OrderId? -> Sales.Order
    references previous: Sales.OrderId? -> Sales.Order
    initial Ready
    state Ready
    state Waiting

    create command request(id: ShipmentId, order: Sales.OrderId) -> Ready
      changes id = id, order = order
      emits Requested?

    command route(order: Sales.OrderId) {
      outcome moved: Ready -> Waiting
        changes order = order
      outcome reported: Waiting -> Ready
        emits Routed[0..*]
    }

    command recall() Ready -> Waiting
  }

  aggregate Invoice {
    id: InvoiceId
    references order: Sales.OrderId -> Sales.Order unique
    command voidInvoice()
  }

  event Requested {
    references shipmentId: ShipmentId -> Shipment from emitter
    references orderId: Sales.OrderId -> Sales.Order from emitter.order
  }
  event Routed {
    references orderId: Sales.OrderId -> Sales.Order from emitter.order
    references shipmentId: ShipmentId -> Shipment from emitter
  }
  policy RecallShipments when Sales.Replaced -> Shipment.recall by order = replacementFor all
  policy VoidInvoice when Sales.Replaced -> Invoice.voidInvoice by order = orderId
  policy RequestShipment when Sales.Replaced -> Shipment.request by order = orderId
  policy RecallOne when Routed -> Shipment.recall by id
}
`,
};

const TSC = path.join(import.meta.dir, '..', '..', '..', '..', 'node_modules', '.bin', 'tsc');
let dir = '';
let analysis: Awaited<ReturnType<typeof check>>;
let files: ReturnType<typeof generateFromAnalysis>;

const shipmentCycleWarnings = (aggregate = 'Shipment') =>
    ['Ready', 'Waiting'].map((state) => expect.objectContaining({ code: 'M052', severity: 'warning', elementId: `Dispatch.${aggregate}#${state}` }));

beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-correlations-'));
    await linkNodeModules(dir);
    analysis = await check(MODEL);
    expect(analysis.diagnostics).toEqual(shipmentCycleWarnings());
    files = generateFromAnalysis(analysis, {}, { dir: 'tests' }, { Dispatch: 'required' });
    for (const file of files) {
        const filename = path.join(dir, file.path);
        await mkdir(path.dirname(filename), { recursive: true });
        await writeFile(filename, file.content);
    }
});

afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
});

const content = (filename: string): string => files.find((file) => file.path === filename)!.content;
const requestShipmentInput = async (event: { orderId: string }) => ({ id: 'shipment-new', order: event.orderId });

describe('generated correlation contracts', () => {
    test('type-checks the generated domain and contract tests', () => {
        const result = Bun.spawnSync(
            [
                process.execPath,
                TSC,
                '--noEmit',
                '--strict',
                '--exactOptionalPropertyTypes',
                '--noUnusedLocals',
                '--noUnusedParameters',
                '--target',
                'ES2023',
                '--module',
                'preserve',
                '--moduleResolution',
                'bundler',
                '--lib',
                'ES2023,DOM',
                'tests/index.ts',
            ],
            { cwd: dir },
        );
        expect(result.stdout.toString() + result.stderr.toString()).toBe('');
        expect(result.exitCode).toBe(0);
    });

    test('snapshots the generated handlers, lookup types and contract cases', () => {
        const domain = content('Dispatch.ts');
        const tests = content('tests/Dispatch.ts');
        expect(domain.match(/\/\*\*\n \* Policy [\s\S]*?export type .*Policy = [^\n]+;/g)).toMatchSnapshot('handlers');
        expect(domain.match(/export interface DispatchCorrelations \{[\s\S]*?\n\}/)?.[0]).toMatchSnapshot('lookups');
        expect(tests.match(/\.\.\.testing\.policyCases\(\{[\s\S]*?\}, options\),/g)).toMatchSnapshot('policy cases');
    });

    test('reports fan-out as not verified with optional handlers or without generated tests', () => {
        const optional = generateFromAnalysis(analysis, {}, { dir: 'tests' });
        const withoutTests = generateFromAnalysis(analysis, {}, undefined, { Dispatch: 'required' });
        for (const output of [optional, withoutTests]) {
            const domain = output.find((f) => f.path === 'Dispatch.ts')!.content;
            expect(domain).toContain('Fan-out not verified.');
            expect(domain).toContain('Promise<readonly RecallShipmentInput[]>');
            expect(domain).not.toContain('export interface DispatchCorrelations');
            expect(output.find((f) => f.path === 'tests/Dispatch.ts')?.content ?? '').not.toContain('testing.policyCases(');
        }
    });

    test('reserves the lookup interface name only when required policy tests use it', async () => {
        const collision = await check({
            ...MODEL,
            'dispatch.dt': MODEL['dispatch.dt'].replace('context Dispatch {', 'context Dispatch {\n  id DispatchCorrelations: String'),
        });
        expect(collision.diagnostics).toEqual(shipmentCycleWarnings());
        const optional = resolveGenerationConfig({ generate: { ts: { tests: {} } } });
        const required = resolveGenerationConfig({ generate: { ts: { tests: {}, contexts: { Dispatch: { policies: 'required' } } } } });
        expect(checkGeneratedNames(collision, optional)).toEqual([]);
        expect(checkGeneratedNames(collision, required)).toMatchObject([{ code: 'M011', message: expect.stringContaining('DispatchCorrelations') }]);
    });

    test('pluralizes lookup names for sibilants and consonant-y', async () => {
        const renamed = await check({ ...MODEL, 'dispatch.dt': MODEL['dispatch.dt'].replaceAll('Shipment', 'Box').replaceAll('Invoice', 'Category') });
        expect(renamed.diagnostics).toEqual(shipmentCycleWarnings('Box'));
        const domain = generateFromAnalysis(renamed, {}, { dir: 'tests' }, { Dispatch: 'required' }).find((file) => file.path === 'Dispatch.ts')!.content;
        expect(domain).toContain('readonly boxesByOrder:');
        expect(domain).toContain('readonly categoriesByOrder:');
    });

    test('checks the actual emitted payload on the emitting named outcome only', async () => {
        const D = await import(path.join(dir, 'Dispatch.ts'));
        const { ok } = await import(path.join(dir, '_runtime.ts'));
        const shipment = { id: 'shipment-1', order: '1.00', previous: '2.00' };
        const publish = (orderIds: string[]) =>
            D.decideRouteShipment(() =>
                ok({
                    reported: {
                        set: {},
                        events: { 'Dispatch.Routed': orderIds.map((orderId) => ({ type: 'Dispatch.Routed', orderId, shipmentId: shipment.id })) },
                    },
                }),
            );
        expect(publish(['1'])({ ...shipment, state: 'Waiting' }, { order: '2.00' })).toMatchObject({ ok: true });
        expect(() => publish(['1.00', '2.00'])({ ...shipment, state: 'Waiting' }, { order: '2.00' })).toThrow(
            'emitted Dispatch.Routed.orderId must equal before.order',
        );
        const move = D.decideRouteShipment(() => ok({ moved: { set: { order: '2.00' }, events: {} } }));
        expect(move({ ...shipment, state: 'Ready' }, { order: '2.00' })).toMatchObject({
            ok: true,
            value: { moved: { aggregate: { order: '2.00' } } },
        });
    });

    test('checks creation payloads against the new record and checks the stored reference against the parameter', async () => {
        const D = await import(path.join(dir, 'Dispatch.ts'));
        const { ok } = await import(path.join(dir, '_runtime.ts'));
        const params = await requestShipmentInput({ orderId: '1.00' });
        const request = (storedOrder: string, emittedOrder?: string) =>
            D.decideRequestShipment(() =>
                ok({
                    Ready: {
                        set: { ...params, order: storedOrder, previous: undefined },
                        events:
                            emittedOrder === undefined
                                ? {}
                                : { 'Dispatch.Requested': { type: 'Dispatch.Requested', orderId: emittedOrder, shipmentId: params.id } },
                    },
                }),
            );
        expect(request('1.0', '1')(params)).toMatchObject({ ok: true });
        expect(request('1.00')(params)).toMatchObject({ ok: true });
        expect(() => request('1.00', '2.00')(params)).toThrow('emitted Dispatch.Requested.orderId must equal after.order');
        expect(() => request('2.00', '2.00')(params)).toThrow('order = order');
    });

    test('generated contract checks the selected role, fan-out completeness, to-one uniqueness and factory parameters', async () => {
        const tests = await import(path.join(dir, 'tests', 'Dispatch.ts'));
        const testing = await import(path.join(dir, 'node_modules', 'domaintrail', 'testing', 'index.ts'));
        const fc = await import('fast-check');
        const order = { type: 'Sales.Replaced', orderId: '1.00', replacementFor: '2.00' };
        const ids = ['shipment-1', 'shipment-2', 'shipment-3'] as const;
        const routed = { type: 'Dispatch.Routed', orderId: '2.00', shipmentId: 'shipment-2' };
        const policies = {
            RecallShipments: async () => [...ids].reverse().map((shipment) => ({ shipment })),
            VoidInvoice: async () => ({ invoice: 'invoice-1' }),
            RequestShipment: (event: typeof order) => requestShipmentInput(event),
            RecallOne: async () => ({ shipment: routed.shipmentId }),
        };
        const correlations = {
            shipmentsByOrder: async (key: string) => (key === order.replacementFor ? ids : []),
            invoicesByOrder: async (key: string) => (key === order.orderId ? ['invoice-1'] : []),
            shipmentsById: async (key: string) => (key === routed.shipmentId ? [key] : []),
        };
        const run = (name: string, handlers = policies, lookups = correlations): Promise<void> => {
            const cases = testing.cases(
                tests.contract(
                    { policies: handlers, correlations: lookups },
                    {
                        runs: 1,
                        arbitraries: { Sales: { Replaced: fc.constant(order) }, Dispatch: { Routed: fc.constant(routed) } },
                    },
                ),
            );
            return cases.find((c: { name: string }) => c.name.includes(` > ${name} (`)).run();
        };
        await run('RecallShipments');
        await run('VoidInvoice');
        await run('RequestShipment', { ...policies, RequestShipment: async () => ({ id: 'shipment-new', order: '1' }) });
        await run('RecallOne');
        await run('RecallShipments', { ...policies, RecallShipments: async () => [] }, { ...correlations, shipmentsByOrder: async () => [] });
        const expectFailure = async (run: Promise<void>, message: string): Promise<void> => {
            const error: unknown = await run.catch((error: unknown) => error);
            expect(error instanceof Error && error.message).toContain(message);
        };
        await expectFailure(
            run('RecallShipments', { ...policies, RecallShipments: async () => ids.slice(0, 2).map((shipment) => ({ shipment })) }),
            'expected one input per matching target. Matches: ["shipment-1","shipment-2","shipment-3"]',
        );
        await expectFailure(
            run('RecallShipments', { ...policies, RecallShipments: async () => [ids[0], ids[0], ids[1]].map((shipment) => ({ shipment })) }),
            'expected one input per matching target',
        );
        await expectFailure(
            run('VoidInvoice', policies, { ...correlations, invoicesByOrder: async () => ['invoice-1', 'invoice-2'] }),
            'to-one correlation lookup returned 2 matches; expected at most one. Matches: ["invoice-1","invoice-2"]',
        );
        await expectFailure(
            run('VoidInvoice', { ...policies, VoidInvoice: async () => ({ invoice: 'invoice-2' }) }),
            'target "invoice-2" is not among the correlation lookup matches',
        );
        await expectFailure(
            run('VoidInvoice', policies, { ...correlations, invoicesByOrder: async () => [] }),
            'target "invoice-1" is not among the correlation lookup matches []',
        );
        await expectFailure(
            run('VoidInvoice', policies, {
                ...correlations,
                invoicesByOrder: async () => {
                    throw new Error('lookup unavailable');
                },
            }),
            `VoidInvoice(${testing.show(order)}): correlation lookup rejected with lookup unavailable.`,
        );
        await expectFailure(
            run('RequestShipment', { ...policies, RequestShipment: async (event) => ({ id: 'shipment-new', order: event.replacementFor }) }),
            "factory parameter 'order' must equal event field 'orderId'",
        );
    });
});
