import { describe, expect, test } from 'bun:test';
import { formatDomain } from '../../infrastructure/syntax/format.js';
import { qualifiedName } from '../ids.js';
import { check } from '../../test-helpers.js';

const ORDER = `context Sales {
  id OrderId: UUID
  aggregate Order {
    id: OrderId
    command replace() emits Replaced
  }
  event Replaced {
    orderId: OrderId
    replacementFor: OrderId
  }
}
`;

const SHIPMENTS = `context Dispatch {
  id ShipmentId: UUID
  aggregate Shipment {
    id: ShipmentId
    references order: Sales.OrderId -> Sales.Order unique
    state Open
    state Cancelled
    create command request(id: ShipmentId, order: Sales.OrderId) -> Open changes id = id, order = order
    command cancel() Open -> Cancelled
    command recall() Open -> Cancelled
  }
  policy React when Sales.Replaced -> Shipment.cancel
}
`;
const ORDER_ROLE = ORDER.replace('orderId: OrderId', 'references orderId: OrderId -> Order from emitter');
const BOTH_ROLES = ORDER_ROLE.replace('replacementFor: OrderId', 'references replacementFor: OrderId -> Order');
const MANY = SHIPMENTS.replace('Order unique', 'Order');
const FACTORY = MANY.replace('Shipment.cancel', 'Shipment.request');
const policy = (clause: string, model = SHIPMENTS) => model.replace(/Shipment\.(cancel|request)/, (match) => `${match} ${clause}`);

async function inspect(sales: string, dispatch: string) {
    const result = await check({ 'sales.dt': sales, 'dispatch.dt': dispatch });
    const policies = Object.fromEntries(result.model?.elements.flatMap((element) => (element.kind === 'policy' ? [[element.name, element.policy]] : [])) ?? []);
    return { ...result, policies, binding: policies.React?.binding };
}
const route = (eventField: string, fromEmitter: boolean) => ({ targetField: 'order', eventField, fromEmitter, aggregate: qualifiedName('Sales.Order') });
const codes = (result: Awaited<ReturnType<typeof inspect>>) => result.diagnostics.map(({ code, severity }) => [code, severity]);

describe('static policy correlation', () => {
    test('one declared to-one route binds automatically, including optional and normalized single-valued references', async () => {
        for (const spelling of ['Sales.OrderId', 'Sales.OrderId?', 'Sales.OrderId[0..1]', 'Sales.OrderId[1..1]']) {
            const result = await inspect(ORDER_ROLE, SHIPMENTS.replace('references order: Sales.OrderId', `references order: ${spelling}`));
            expect(result.diagnostics).toEqual([]);
            expect(result.binding).toEqual({ status: 'automatic', route: route('orderId', true) });
            expect(result.model?.elements.find((e) => e.kind === 'aggregate' && e.name === 'Shipment')).toMatchObject({
                fields: expect.arrayContaining([expect.objectContaining({ name: 'order', unique: true, target: 'Sales.Order' })]),
            });
        }
        const explicit = await inspect(ORDER_ROLE, policy('by order'));
        expect(explicit.diagnostics).toEqual([]);
        expect(explicit.binding).toEqual({ status: 'explicit', route: route('orderId', true) });
    });

    test('replacement-order roles never infer an equality with the emitter from a plain or independent field', async () => {
        const unbound = await inspect(ORDER, SHIPMENTS);
        expect(unbound.binding?.status).toBe('application');
        expect(unbound.diagnostics).toEqual([]);
        expect(unbound.policyBindingHints[0]?.hint).toContain('order = orderId');
        expect(unbound.policyBindingHints[0]?.hint).toContain('order = replacementFor');

        const ambiguous = await inspect(BOTH_ROLES, SHIPMENTS);
        expect(ambiguous.binding?.status).toBe('invalid');
        expect(codes(ambiguous)).toEqual([['M040', 'error']]);
        expect(ambiguous.diagnostics[0]?.hint).toContain('order = orderId, order = replacementFor');
        expect(codes(await inspect(BOTH_ROLES, policy('by order')))).toEqual([['M040', 'error']]);
        const selected = await inspect(BOTH_ROLES, policy('by order = replacementFor'));
        expect(selected.diagnostics).toEqual([]);
        expect(selected.binding).toEqual({ status: 'explicit', route: route('replacementFor', false) });
        const pinned = await inspect(BOTH_ROLES, policy('by application'));
        expect(pinned.diagnostics).toEqual([]);
        expect(pinned.binding).toEqual({ status: 'application' });
    });

    test('three shipments can share a key. Fan-out needs an explicit all', async () => {
        const result = await inspect(ORDER_ROLE, MANY);
        expect(result.binding).toEqual({ status: 'application' });
        expect(result.diagnostics).toEqual([]);
        expect(result.policyBindingHints[0]?.hint).toContain("'order = orderId' (declared route needs `all`)");
        expect(result.policyBindingHints[0]?.hint).toContain('Declare `references replacementFor: Sales.OrderId -> Sales.Order` on event Sales.Replaced.');
        expect(result.policyBindingHints[0]?.hint).toContain("add `from emitter` only if the field holds the emitter's own ID.");
        const missingAll = await inspect(ORDER_ROLE, policy('by order', MANY));
        expect(codes(missingAll)).toEqual([['M040', 'error']]);
        expect(missingAll.diagnostics[0]?.message).toContain('can match several instances');
        const fanOut = await inspect(ORDER_ROLE, policy('by order all', MANY));
        expect(fanOut.diagnostics).toEqual([]);
        const shipments: Record<string, string>[] = [
            { id: 'shipment-1', order: 'order-a' },
            { id: 'shipment-2', order: 'order-a' },
            { id: 'shipment-3', order: 'order-a' },
        ];
        expect(fanOut.binding).toEqual({ status: 'fanOut', route: route('orderId', true) });
        const selected = fanOut.binding?.route;
        const event: Record<string, string> = { orderId: 'order-a', replacementFor: 'order-b' };
        expect(
            shipments.filter((shipment) => selected && shipment[selected.targetField] === event[selected.eventField]).map((shipment) => shipment.id),
        ).toEqual(['shipment-1', 'shipment-2', 'shipment-3']);
    });

    test('a target ID and a reference key are separate routes', async () => {
        const sales = ORDER_ROLE.replace('replacementFor: OrderId', 'references shipment: Dispatch.ShipmentId -> Dispatch.Shipment');
        const unbound = await inspect(sales, SHIPMENTS);
        expect(codes(unbound)).toEqual([['M040', 'error']]);
        expect(unbound.diagnostics[0]?.hint).toContain('id = shipment, order = orderId');
        const bound = await inspect(sales, policy('by id'));
        expect(bound.diagnostics).toEqual([]);
        expect(bound.binding).toEqual({
            status: 'explicit',
            route: { targetField: 'id', eventField: 'shipment', fromEmitter: false, aggregate: qualifiedName('Dispatch.Shipment') },
        });
    });

    test('adding a role to a shared event affects only the unpinned policy', async () => {
        const dispatch = SHIPMENTS.replace('  policy React', '  policy Pinned when Sales.Replaced -> Shipment.recall by application\n  policy React');
        const before = await inspect(ORDER, dispatch);
        const after = await inspect(ORDER_ROLE, dispatch);
        expect(before.binding?.status).toBe('application');
        expect(after.diagnostics).toEqual([]);
        expect(after.binding?.status).toBe('automatic');
        expect(before.policies.Pinned?.binding).toEqual(after.policies.Pinned?.binding);
        expect(after.policies.Pinned?.binding).toEqual({ status: 'application' });
    });

    test('an explicit factory reference binds through a non-unique key and records its parameter', async () => {
        const implicit = await inspect(ORDER_ROLE, FACTORY);
        expect(implicit.binding?.status).toBe('application');
        expect(implicit.diagnostics).toEqual([]);
        const bound = await inspect(ORDER_ROLE, policy('by order', FACTORY));
        expect(bound.diagnostics).toEqual([]);
        expect(bound.binding).toEqual({ status: 'factory', route: route('orderId', true), factory: { parameters: [{ parameter: 'order' }] } });
        const missing = await inspect(ORDER_ROLE, policy('by order', FACTORY).replace('order = order', 'order'));
        expect(codes(missing)).toEqual([['M040', 'error']]);
        expect(missing.diagnostics[0]?.message).toContain("must assign 'order' from a parameter");
    });

    test('each named creation outcome must assign the factory reference from a parameter', async () => {
        const dispatch = policy('by order', FACTORY)
            .replace('    state Open', '    initial Open\n    state Open')
            .replace(
                'create command request(id: ShipmentId, order: Sales.OrderId) -> Open changes id = id, order = order',
                `create command request(id: ShipmentId, order: Sales.OrderId, otherOrder: Sales.OrderId, retry: Bool) {
      outcome first: -> Open select { !retry } changes id = id, order = order
      outcome retried: -> Open select { retry } changes id = id, order = otherOrder
    }`,
            )
            .replace('command cancel() Open -> Cancelled', 'command cancel() { outcome stopped: Open -> Cancelled }')
            .replace('command recall() Open -> Cancelled', 'command recall() { outcome recalled: Open -> Cancelled }');
        const bound = await inspect(ORDER_ROLE, dispatch);
        expect(bound.diagnostics).toEqual([]);
        expect(bound.binding?.factory?.parameters).toEqual([
            { outcome: 'first', parameter: 'order' },
            { outcome: 'retried', parameter: 'otherOrder' },
        ]);
        const invalid = await inspect(ORDER_ROLE, dispatch.replace('order = otherOrder', 'order'));
        expect(codes(invalid)).toEqual([['M040', 'error']]);
        expect(invalid.diagnostics[0]?.message).toContain("outcome 'retried'");
    });

    test.each([
        ['by missing', SHIPMENTS],
        ['by order', SHIPMENTS.replace('Sales.OrderId ->', 'Sales.OrderId[0..*] ->').replace('Order unique', 'Order')],
        ['by order = replacementFor', SHIPMENTS],
        ['by order = absent', SHIPMENTS],
        ['by id', SHIPMENTS],
        ['by id all', SHIPMENTS],
        ['by id', FACTORY],
        ['by order all', FACTORY],
    ])('M040 rejects %s when it cannot select a permitted route', async (clause, dispatch) => {
        expect(codes(await inspect(ORDER_ROLE, policy(clause, dispatch)))).toContainEqual(['M040', 'error']);
    });

    test('warns about unique outside common aggregate fields and all through a unique route', async () => {
        const outside = SHIPMENTS.replace('    state Open', `    state Open { references local: Sales.OrderId -> Sales.Order unique }`).replace(
            '  policy React',
            `  entity Item { id: ItemId references entityRef: Sales.OrderId -> Sales.Order unique }
  id ItemId: UUID
  value Details { references valueRef: Sales.OrderId -> Sales.Order unique }
  fields Extras { references sharedRef: Sales.OrderId -> Sales.Order unique }
  policy React`,
        );
        const analysis = await inspect(ORDER, outside);
        expect(analysis.diagnostics.filter((d) => d.code === 'M038').map((d) => d.severity)).toEqual(['warning', 'warning', 'warning', 'warning']);
        const fanOut = await inspect(ORDER_ROLE, policy('by order = orderId all'));
        expect(codes(fanOut)).toEqual([['M040', 'warning']]);
        expect(fanOut.diagnostics[0]?.message).toContain('at most one instance');
        expect(fanOut.binding?.status).toBe('fanOut');
    });

    test('M038 rejects list uniqueness and non-aggregate targets', async () => {
        expect(codes(await inspect(ORDER, SHIPMENTS.replaceAll('Sales.OrderId', 'Sales.OrderId[0..2]')))).toEqual([['M038', 'error']]);
        expect(codes(await inspect(ORDER, SHIPMENTS.replace('Sales.Order unique', 'Sales.OrderId unique')))).toEqual([['M038', 'error']]);
    });
});

const EMITTER = `context Sales {
  id OrderId: UUID
  id ParcelId: UUID
  aggregate Order { id: OrderId }
  aggregate Parcel {
    id: ParcelId
    references order: OrderId -> Order
    references other: OrderId -> Order
    state Ready
    create command open(id: ParcelId, order: OrderId, other: OrderId)
      -> Ready
      changes id = id, order = order, other = other
      emits Replaced
    command update(order: OrderId)
      Ready -> Ready
      emits Replaced
  }
  event Replaced {
    parcelId: ParcelId
    references orderId: OrderId -> Order from emitter
  }
}
`;

describe('event roles', () => {
    test('policy guidance offers only references shared by every emitter and unchanged on emitting updates', async () => {
        const source = EMITTER.replace('references orderId: OrderId -> Order from emitter', 'orderId: OrderId').replace(
            '  event Replaced {',
            `  id CarrierId: UUID
  aggregate Carrier {
    id: CarrierId
    references order: OrderId -> Order
    command report() emits Replaced
  }
  event Replaced {`,
        );
        const hint = async (sales: string) => (await inspect(sales, MANY)).policyBindingHints[0]?.hint;
        const shared = await hint(source);
        expect(shared).toContain('Declare `references orderId: Sales.OrderId -> Sales.Order` on event Sales.Replaced.');
        expect(shared).toContain("add `from emitter.order` only if the field holds the corresponding reference's ID.");
        expect(shared).not.toContain('`from emitter`');
        expect(shared).not.toContain('from emitter.other');
        const writes = source.replace('Ready -> Ready', 'Ready -> Ready changes order = order');
        expect(await hint(writes)).not.toContain('from emitter');
        const unrelated = source.replace('    references order: OrderId -> Order\n    command report', '    command report');
        expect(await hint(unrelated)).toBe(
            "Compatible routes: 'order = orderId' (field has no role). Declare `references orderId: Sales.OrderId -> Sales.Order` on event Sales.Replaced. Write `by application` to keep the target application-selected.",
        );
    });

    test('M039 requires a matching, single-valued ID', async () => {
        for (const incorrect of ['Int -> Order', 'ParcelId -> Order', 'OrderId[0..*] -> Order', 'OrderId -> Unknown']) {
            expect(codes(await inspect(EMITTER.replace('orderId: OrderId -> Order', `orderId: ${incorrect}`), ''))).toEqual([['M039', 'error']]);
        }
    });

    test('M039 requires from emitter.ref for two references, allows creation writes, and rejects non-create emitting writes', async () => {
        const ambiguous = await inspect(EMITTER, '');
        expect(codes(ambiguous)).toEqual([['M039', 'error']]);
        expect(ambiguous.diagnostics[0]?.hint).toContain('from emitter.order, from emitter.other');
        const explicit = EMITTER.replace('from emitter', 'from emitter.order');
        const good = await inspect(explicit, '');
        expect(good.diagnostics).toEqual([]);
        expect(good.model?.elements.find((e) => e.kind === 'event')).toMatchObject({
            fields: expect.arrayContaining([
                expect.objectContaining({ name: 'orderId', target: 'Sales.Order', eventRole: { fromEmitter: true, emitterReference: 'order' } }),
            ]),
        });
        expect(codes(await inspect(explicit.replace('from emitter.order', 'from emitter.absent'), ''))).toEqual([['M039', 'error']]);
        const writes = explicit.replace('Ready -> Ready', 'Ready -> Ready changes order = order');
        expect(codes(await inspect(writes, ''))).toEqual([['M039', 'error']]);
        expect((await inspect(writes.replace(' from emitter.order', ''), '')).diagnostics).toEqual([]);
        expect((await inspect(explicit.replace('Ready -> Ready', 'Ready -> Ready changes other = order'), '')).diagnostics).toEqual([]);
    });

    test('M039 checks every emitter and only the outcomes that emit', async () => {
        const source = EMITTER.replace('from emitter', 'from emitter.order')
            .replace('    state Ready', '    state Ready\n    state Waiting\n    state Resumed')
            .replace(
                'Ready -> Ready\n      emits Replaced',
                'Ready -> Waiting\n      changes order = order\n    command resume() Waiting -> Resumed emits Replaced',
            );
        expect((await inspect(source, '')).diagnostics).toEqual([]);
        const other = source.replace(
            '  event Replaced {',
            '  id CarrierId: UUID\n  aggregate Carrier { id: CarrierId command report() emits Replaced }\n  event Replaced {\n    carrierId: CarrierId',
        );
        const invalid = await inspect(other, '');
        expect(codes(invalid)).toEqual([['M039', 'error']]);
        expect(invalid.diagnostics[0]?.message).toContain('Sales.Carrier');
    });

    test('a field named unique after an ordinary reference is still a field', async () => {
        const source = SHIPMENTS.replace('Sales.Order unique', 'Sales.Order\n    unique /* name */ : Bool').replace('order = order', 'order = order, unique');
        const result = await inspect(ORDER, source);
        expect(result.syntaxOk).toBe(true);
        expect(result.model?.elements.find((e) => e.kind === 'aggregate' && e.name === 'Shipment')).toMatchObject({
            fields: expect.arrayContaining([
                expect.objectContaining({ name: 'order', target: 'Sales.Order' }),
                expect.objectContaining({ name: 'unique', kind: 'field' }),
            ]),
        });
        expect(formatDomain(source)).toContain('unique /* name */: Bool');
    });

    test('compact syntax and canonical formatting round-trip correlation clauses', async () => {
        const raw = `context Sales { id OrderId:UUID id ParcelId:UUID aggregate Order { id:OrderId }
          aggregate Parcel { id:ParcelId references order:OrderId[0..1]->Order unique unique:Bool command update() emits Replaced }
          event Replaced { parcelId:ParcelId references orderId:OrderId->Order from emitter . order from:String }
          policy P when Replaced->Parcel.update by order=orderId all }`;
        const before = await inspect(raw, '');
        expect(before.syntaxOk).toBe(true);
        const formatted = formatDomain(raw);
        expect(formatted).toContain('references order: OrderId? -> Order unique\n    unique: Bool');
        expect(formatted).toContain('references orderId: OrderId -> Order from emitter.order\n    from: String');
        expect(formatted).toContain('by order = orderId all');
        expect(formatDomain(formatted)).toBe(formatted);
        expect((await inspect(formatted, '')).policies).toEqual(before.policies);
    });
});
