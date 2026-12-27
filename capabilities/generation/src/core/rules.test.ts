import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { commandId, questionItemId, semanticIROf, stableQuestionId } from '@domaintrail/modeling';
import { check, generateFromAnalysis, linkNodeModules } from '../test-helpers.js';
import { ruleCommandCatalogs } from './rules.js';

const fixtures = new URL('../../../../contexts/modeling/src/domain/rules/fixtures/', import.meta.url);
const fixture = (name: string) => Bun.file(new URL(name, fixtures)).text();
const core = (await fixture('trial-aggregates.dt'))
    .replace(
        'command cancelLine() Placed -> Placed changes lines',
        `command cancelLine() Placed -> Placed changes lines emits LineCancelled
    command waiveInvoice() Placed -> Placed changes invoiceWaived = true emits InvoiceWaived
    command updateWaiver() Placed -> Placed changes invoiceWaived
    command reopen() Cancelled -> Placed`,
    )
    .replace(
        '  event OrderCancelled',
        `  event LineCancelled { references orderId: OrderId -> PurchaseOrder from emitter }
  event InvoiceWaived { references orderId: OrderId -> PurchaseOrder from emitter }
  event OrderCancelled`,
    )
    .replace(
        '    command dispatch()',
        `    create command request(id: ShipmentId, order: Ordering.OrderId) -> Requested changes id = id, order = order, lines = []
    command removeLine() Requested -> Requested changes lines
    command dispatch()`,
    )
    .replace('    state Dispatched', '    state Packing\n    initial Packing\n    state Dispatched')
    .replace('command dispatch() Requested -> Dispatched', 'command dispatch() { outcome shipped: Requested | Packing -> Dispatched }')
    .replace('command cancel() Requested -> Cancelled', 'command cancel() Requested | Packing -> Cancelled')
    .replace('  policy CancelShipment', '  policy RemoveShipmentLine when Ordering.LineCancelled -> Shipment.removeLine\n  policy CancelShipment')
    .replace('    state Issued "発行済み"', '    offline: Bool\n    state Issued "発行済み"')
    .replace('    initial Issued\n    create command issue', '    initial Issued\n    initial Paid\n    create command issue')
    .replace('-> Issued changes id = id, order = order', '-> Issued changes id = id, order = order, offline = false')
    .replace(
        '    command pay()',
        '    create command issuePaid(id: InvoiceId, order: Ordering.OrderId) -> Paid changes id = id, order = order, offline = false\n    command pay()',
    )
    .replace('  policy VoidInvoice', '  policy VoidOnWaiver when Ordering.InvoiceWaived -> Invoice.void\n  policy VoidInvoice');
const x4 = await fixture('x4-rules.dt');
const y1 = await fixture('y1-rules.dt');
const subset = `context Dispatch {
  rule ShippedLinesAreSubset "Shipped lines belong to the order" {
    for o: Ordering.PurchaseOrder, s: Shipment by order
    never (s is Dispatched && s.lines.some(l => !o.lines.some(x => x.sku == l.sku && x.quantity + x.freeQuantity == l.quantity)))
  }
}`;

const creation = `context Billing {
  rule NoEntryOnWaivedOrOfflineInvoice "Payment requires an active invoice and order" {
    for o: Ordering.PurchaseOrder, i: Invoice by order
    never ((i.offline || o.invoiceWaived) && i becomes Paid)
  }
}`;

const helperRead = `context Ordering {
  function isWaived(order: PurchaseOrder): Bool { order.invoiceWaived }
  rule NoWaivedDispatch "A waived order cannot dispatch" {
    for o: PurchaseOrder, s: Dispatch.Shipment by order
    never (isWaived(o) && s is Dispatched)
  }
}`;

type Row = Record<string, unknown>;
type Predicate = (...args: (Row | undefined)[]) => boolean;
type Item = {
    id: string;
    groupId: string;
    findingId: string;
    pathId: string;
    order: 'pathFirst' | 'emitterFirst';
    question: 'admission' | 'outcome';
    first: { command: string };
    second: { command: string };
    credit: { kind: string };
};
type Descriptor = { items: Item[]; holds: Predicate } & Row;

let dir: string;
let withScenarios: ReturnType<typeof generateFromAnalysis>;
let generated: ReturnType<typeof generateFromAnalysis>;
const modules = new Map<string, Record<string, unknown>>();
const descriptor = (context: string, rule: string) => modules.get(context)![`${rule}RuleDescriptor`] as Descriptor;
const orderCycleWarnings = ['Placed', 'Cancelled'].map((state) =>
    expect.objectContaining({ code: 'M052', severity: 'warning', elementId: `Ordering.PurchaseOrder#${state}` }),
);

beforeAll(async () => {
    const analysis = await check({ 'core.dt': core, 'x4.dt': x4, 'y1.dt': y1, 'subset.dt': subset, 'creation.dt': creation, 'helper.dt': helperRead });
    expect(analysis.diagnostics).toEqual(orderCycleWarnings);
    generated = generateFromAnalysis(analysis);
    withScenarios = generateFromAnalysis(analysis, {}, { dir: 'tests', ruleContexts: ['Billing', 'Dispatch'] }, { Dispatch: 'required' });
    dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-rules-'));
    for (const { path: file, content } of generated) await writeFile(path.join(dir, file), content);
    for (const context of ['Ordering', 'Dispatch', 'Stock', 'Billing']) {
        modules.set(context, (await import(path.join(dir, `${context}.ts`))) as Record<string, unknown>);
    }
});

afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
});

const line = (sku: string, quantity: number, freeQuantity = 0) => ({ sku, quantity, freeQuantity });
const order = (state = 'Placed', invoiceWaived = false, lines = [line('A', 1, 2), line('B', 1)]) => ({ id: 'order', state, invoiceWaived, lines });
const shipment = (
    state: string,
    lines = [
        { sku: 'A', quantity: 3 },
        { sku: 'B', quantity: 1 },
    ],
) => ({ id: 'shipment', order: 'order', state, lines });
const allocation = (state: string) => ({ id: 'allocation', order: 'order', state });
const invoice = (state: string, offline = false) => ({ id: 'invoice', order: 'order', state, offline });

test.each<{ context: string; rule: string; cases: [boolean, ...(Row | undefined)[]][] }>([
    {
        context: 'Dispatch',
        rule: 'CancelOrDispatch',
        cases: [
            [true, order(), shipment('Dispatched')],
            [false, order('Cancelled'), shipment('Dispatched')],
        ],
    },
    {
        context: 'Dispatch',
        rule: 'NoLineChangeAfterDispatch',
        cases: [
            [true, order(), shipment('Dispatched'), order()],
            [true, undefined, shipment('Dispatched'), order()],
            [true, order(), shipment('Requested'), order('Placed', false, [line('A', 1, 2)])],
            [false, order(), shipment('Dispatched'), order('Placed', false, [line('A', 1, 2)])],
            [false, order(), shipment('Dispatched'), order('Placed', false, [line('B', 1), line('A', 1, 2)])],
        ],
    },
    {
        context: 'Dispatch',
        rule: 'ShippedLinesMatchOrder',
        cases: [
            [true, order(), shipment('Dispatched')],
            [true, order(), shipment('Requested', [])],
            [false, order(), shipment('Dispatched', [{ sku: 'A', quantity: 3 }])],
            [
                false,
                order(),
                shipment('Dispatched', [
                    { sku: 'A', quantity: 3 },
                    { sku: 'A', quantity: 3 },
                    { sku: 'B', quantity: 1 },
                ]),
            ],
            [
                false,
                order(),
                shipment('Dispatched', [
                    { sku: 'A', quantity: 1 },
                    { sku: 'B', quantity: 1 },
                ]),
            ],
        ],
    },
    {
        context: 'Dispatch',
        rule: 'CancelledOrderHasNoLiveShipment',
        cases: [
            [true, order('Cancelled'), shipment('Cancelled')],
            [false, order('Cancelled'), shipment('Requested')],
        ],
    },
    {
        context: 'Dispatch',
        rule: 'FailedAllocationNeverShips',
        cases: [
            [true, order(), allocation('Held'), shipment('Dispatched')],
            [false, order(), allocation('Failed'), shipment('Dispatched')],
        ],
    },
    {
        context: 'Stock',
        rule: 'CancelledOrderNeverConsumes',
        cases: [
            [true, order(), allocation('Consumed')],
            [false, order('Cancelled'), allocation('Consumed')],
        ],
    },
    {
        context: 'Stock',
        rule: 'DispatchedNeverReleased',
        cases: [
            [true, order(), shipment('Dispatched'), allocation('Held')],
            [false, order(), shipment('Dispatched'), allocation('Released')],
        ],
    },
    {
        context: 'Stock',
        rule: 'CancelledOrderHoldsNoStock',
        cases: [
            [true, order('Cancelled'), allocation('Released')],
            [true, order('Cancelled'), allocation('Failed')],
            [false, order('Cancelled'), allocation('Held')],
        ],
    },
    {
        context: 'Billing',
        rule: 'CancelledOrderIsNotCharged',
        cases: [
            [true, order('Cancelled'), invoice('Voided')],
            [true, order('Cancelled'), invoice('Refunded')],
            [false, order('Cancelled'), invoice('Paid')],
        ],
    },
    {
        context: 'Billing',
        rule: 'NoPaymentOnWaivedInvoice',
        cases: [
            [true, order(), invoice('Issued'), invoice('Paid')],
            [true, order('Placed', true), invoice('Paid'), invoice('Paid')],
            [true, order('Placed', true), invoice('Issued'), { ...invoice('Paid'), id: 'different' }],
            [false, order('Placed', true), invoice('Issued'), invoice('Paid')],
            [false, order('Placed', true), undefined, invoice('Paid')],
            [true, order('Placed', true), undefined, invoice('Issued')],
        ],
    },
    {
        context: 'Billing',
        rule: 'WaivedInvoiceIsNotCharged',
        cases: [
            [true, order('Placed', true), invoice('Voided')],
            [true, order('Placed', true), invoice('Refunded')],
            [false, order('Placed', true), invoice('Paid')],
        ],
    },
    {
        context: 'Billing',
        rule: 'WaiverNeedsInvoice',
        cases: [
            [true, order(), undefined],
            [true, order('Placed', true), invoice('Issued')],
            [false, order('Placed', true), undefined],
        ],
    },
    {
        context: 'Dispatch',
        rule: 'ShippedLinesAreSubset',
        cases: [
            [true, order(), shipment('Dispatched', [{ sku: 'A', quantity: 3 }])],
            [false, order(), shipment('Dispatched', [{ sku: 'A', quantity: 1 }])],
        ],
    },
])('$context.$rule holds for its predicate table', ({ context, rule, cases }) => {
    const holds = modules.get(context)![`holds${rule}`] as Predicate;
    expect(descriptor(context, rule).holds).toBe(holds);
    expect(cases.map(([, ...args]) => holds(...args))).toEqual(cases.map(([expected]) => expected));
});

test('an entry guard can use prior data and can be established using the other participant on creation', () => {
    const { holds } = descriptor('Billing', 'NoEntryOnWaivedOrOfflineInvoice');
    expect(holds(order(), invoice('Issued', true), invoice('Paid'))).toBe(false);
    expect(holds(order(), invoice('Issued'), invoice('Paid'))).toBe(true);
    expect(holds(order('Placed', true), undefined, invoice('Paid'))).toBe(false);
    expect(holds(order(), undefined, invoice('Paid'))).toBe(true);
});

test('catalogs list the never clauses a command can violate without scenario generation', () => {
    const catalog = (context: string) => modules.get(context)!.commandRuleRefusals as Record<string, readonly string[]>;
    const catalogs = (files: typeof generated, context: string) => {
        const code = files.find(({ path: file }) => file === `${context}.ts`)!.content;
        return code.slice(code.indexOf('export const commandRuleRefusals'));
    };
    for (const context of ['Ordering', 'Dispatch', 'Stock', 'Billing']) expect(catalogs(generated, context)).toBe(catalogs(withScenarios, context));
    expect(catalog('Ordering')['PurchaseOrder.cancel']).toContain('Dispatch.CancelOrDispatch');
    expect(catalog('Ordering')['PurchaseOrder.reopen']).not.toContain('Dispatch.CancelOrDispatch');
    expect(catalog('Ordering')['PurchaseOrder.cancel']).not.toContain('Dispatch.NoLineChangeAfterDispatch');
    expect(catalog('Ordering')['PurchaseOrder.cancelLine']).toContain('Dispatch.NoLineChangeAfterDispatch');
    expect(catalog('Ordering')['PurchaseOrder.updateWaiver']).toContain('Ordering.NoWaivedDispatch');
    expect(catalog('Ordering')['PurchaseOrder.updateWaiver']).not.toContain('Billing.NoPaymentOnWaivedInvoice');
    expect(catalog('Dispatch')['Shipment.request']).not.toContain('Dispatch.CancelOrDispatch');
    expect(catalog('Dispatch')['Shipment.dispatch']).toContain('Dispatch.CancelOrDispatch');
    expect(catalog('Dispatch')['Shipment.dispatch']).not.toContain('Dispatch.CancelledOrderHasNoLiveShipment');
    expect(catalog('Billing')['Invoice.issuePaid']).toContain('Billing.NoPaymentOnWaivedInvoice');
    expect(catalog('Billing')['Invoice.issue']).not.toContain('Billing.NoPaymentOnWaivedInvoice');
    expect(catalog('Billing')['Invoice.refund']).not.toContain('Billing.NoPaymentOnWaivedInvoice');
    const make = modules.get('Ordering')!.ruleRefused as (command: string, rule: string, root: string) => unknown;
    expect(make('PurchaseOrder.cancel', 'Dispatch.CancelOrDispatch', 'order-1')).toEqual({
        type: 'RuleRefused',
        rule: 'Dispatch.CancelOrDispatch',
        clause: 'never',
        command: 'Ordering.PurchaseOrder.cancel',
        root: 'order-1',
    });
});

test('a transition out of a negated state test can violate a never clause', async () => {
    const never = `context Billing {
      rule NoRefundOutsideCancellation "Refund only cancelled orders" {
        for o: Ordering.PurchaseOrder, i: Invoice by order
        never (!(o is Cancelled) && i is Refunded)
      }
    }`;
    const analysis = await check({ 'core.dt': core, 'never.dt': never });
    expect(analysis.diagnostics).toEqual(orderCycleWarnings);
    const { content } = generateFromAnalysis(analysis).find(({ path: file }) => file === 'Ordering.ts')!;
    expect(content).toContain("    'PurchaseOrder.reopen': ['Billing.NoRefundOutsideCancellation'],");
    expect(content).toContain("    'PurchaseOrder.cancel': [],");
});

test.each([
    {
        name: 'a non-step state test under equality',
        source: core.replace(
            '    command dispatch()',
            `    initial Dispatched
    create command shipDirect(id: ShipmentId, order: Ordering.OrderId) -> Dispatched changes id = id, order = order, lines = []
    command dispatch()`,
        ),
        body: 'never ((s is Dispatched) == o.invoiceWaived)',
        expected: { request: [], dispatch: ['Dispatch.CatalogRule'], shipDirect: ['Dispatch.CatalogRule'] },
    },
    {
        name: 'a match on a narrowed state',
        body: 'never (s is Dispatched && match (s) { Dispatched => o.invoiceWaived })',
        expected: { request: [], dispatch: ['Dispatch.CatalogRule'] },
    },
    {
        name: 'a match grouping states in a refusal',
        body: 'never (o.invoiceWaived && match (s) { Requested | Packing => false, Dispatched | Cancelled => true })',
        expected: { dispatch: ['Dispatch.CatalogRule'], cancel: ['Dispatch.CatalogRule'], removeLine: [] },
    },
    {
        name: 'presence of an optional participant',
        optional: true,
        body: 'never (o.invoiceWaived && s != null)',
        expected: { request: ['Dispatch.CatalogRule'], dispatch: [] },
    },
    {
        name: 'a kind test on a factory',
        source: core
            .replace(/^    create command request.*\n/m, '')
            .replace(
                'command removeLine() Requested -> Requested changes lines',
                'command removeLine() { outcome removed: Requested -> Requested changes lines }',
            )
            .replace('command cancel() Requested | Packing -> Cancelled', 'command cancel() { outcome cancelled: Requested | Packing -> Cancelled }')
            .replace(
                '    initial Requested',
                `    kind Standard {
      initial Requested
      create command request(id: ShipmentId, order: Ordering.OrderId) {
        outcome requested: -> Requested changes id = id, order = order, lines = []
      }
    }
    kind Express {
      initial Requested
      create command requestExpress(id: ShipmentId, order: Ordering.OrderId) {
        outcome requested: -> Requested changes id = id, order = order, lines = []
      }
    }`,
            ),
        body: 'never (o.invoiceWaived && s is Express)',
        expected: { request: [], requestExpress: ['Dispatch.CatalogRule'] },
    },
    {
        name: 'a command that re-points the binding',
        source: core.replace(
            '    command removeLine()',
            '    command reassign(newOrder: Ordering.OrderId) Dispatched -> Dispatched changes order = newOrder\n    command removeLine()',
        ),
        body: 'never (o is Cancelled && s is Dispatched)',
        // Modeling rejects mutable bindings before the CLI reaches generation.
        diagnostic: { code: 'M042', message: expect.stringContaining("'Shipment.reassign' can write the join reference 'order'") },
        expected: { request: [], dispatch: ['Dispatch.CatalogRule'], reassign: ['Dispatch.CatalogRule'], removeLine: [] },
    },
    {
        name: 'polarity on both sides of a disjunction',
        body: 'never ((!(s is Requested) || s is Cancelled) && o.invoiceWaived)',
        expected: { request: [], dispatch: ['Dispatch.CatalogRule'], cancel: ['Dispatch.CatalogRule'], removeLine: [] },
    },
    {
        name: 'an allow and settled pair',
        body: 'allow s.dispatch while o is Placed\n    settled (!(o is Cancelled) || s is Cancelled)',
        expected: { request: [], dispatch: [], cancel: [] },
    },
])('the refusal catalog reflects $name', async ({ body, diagnostic, expected, optional, source }) => {
    const rule = `context Dispatch {
      rule CatalogRule "Shipment rule" {
        for o: Ordering.PurchaseOrder, s: Shipment${optional ? '?' : ''} by order
        ${body}
      }
    }`;
    const analysis = await check({ 'core.dt': source ?? core, 'rule.dt': rule });
    expect(analysis.diagnostics).toEqual(diagnostic ? [...orderCycleWarnings, expect.objectContaining(diagnostic)] : orderCycleWarnings);
    const { refusals } = ruleCommandCatalogs(analysis.model!, semanticIROf(analysis));
    for (const [command, reasons] of Object.entries(expected)) {
        expect(refusals.get(commandId('Dispatch.Shipment', command)) ?? []).toEqual(reasons);
    }
});

test('a rule match rejects an unknown state when its predicate reaches the match', async () => {
    const rule = `context Dispatch {
      rule Waived "Shipment on a waived invoice" {
        for o: Ordering.PurchaseOrder, s: Shipment by order
        never (o.invoiceWaived && match (s) { Requested | Packing => false, Dispatched | Cancelled => true })
      }
    }`;
    const analysis = await check({ 'core.dt': core, 'rule.dt': rule });
    expect(analysis.diagnostics).toEqual(orderCycleWarnings);
    const ruleDir = path.join(dir, 'match');
    await mkdir(ruleDir);
    for (const { path: file, content } of generateFromAnalysis(analysis)) await writeFile(path.join(ruleDir, file), content);
    const { holdsWaived } = await import(path.join(ruleDir, 'Dispatch.ts'));
    expect(holdsWaived(order('Placed', true), shipment('Requested'))).toBe(true);
    expect(holdsWaived(order('Placed', true), shipment('Cancelled'))).toBe(false);
    expect(holdsWaived(order('Placed', false), shipment('Unknown'))).toBe(true);
    expect(() => holdsWaived(order('Placed', true), shipment('Unknown'))).toThrow('Dispatch.Shipment.state received "Unknown"');
});

test('reaction exports and JSDoc follow the marker and name the delivering policies', async () => {
    const marked = core
        .replace('create command request(', 'reaction create command request(')
        .replace('command removeLine()', 'reaction command removeLine()')
        .replace('command cancel() Requested | Packing -> Cancelled', 'reaction command cancel() { outcome cancelled: Requested | Packing -> Cancelled }')
        .replace(
            '  policy CancelShipment',
            `  policy RequestReplacement when Ordering.LineCancelled -> Shipment.request by application
  policy RequestShipment when Ordering.OrderCancelled -> Shipment.request by application
  policy CancelShipment`,
        );
    const analysis = await check({ 'core.dt': marked });
    expect(analysis.diagnostics).toEqual(orderCycleWarnings);
    const { content, exports } = generateFromAnalysis(analysis).find(({ path: file }) => file === 'Dispatch.ts')!;
    expect(content).toContain("export const reactionCommands = ['Shipment.request', 'Shipment.removeLine', 'Shipment.cancel'] as const;");
    for (const [stem, policies] of [
        ['RequestShipment', 'Dispatch.RequestReplacement, Dispatch.RequestShipment'],
        ['RemoveLineShipment', 'Dispatch.RemoveShipmentLine'],
        ['CancelShipment', 'Dispatch.CancelShipment'],
    ]) {
        for (const name of [`${stem}Decision`, `decide${stem}`]) {
            const { line } = exports!.find((entry) => entry.name === name)!;
            const before = content
                .split('\n')
                .slice(0, line - 1)
                .join('\n');
            expect(before.slice(before.lastIndexOf('/**'))).toContain(`Reaction-only: delivered by policies ${policies}. Do not call from an entry point.`);
        }
    }
});

test('a reaction with no delivering policies has no reaction JSDoc', async () => {
    const source = core.replace('command removeLine()', 'reaction command removeLine()').replace(/^  policy RemoveShipmentLine.*\n/m, '');
    const analysis = await check({ 'core.dt': source });
    expect(analysis.diagnostics).toEqual([...orderCycleWarnings, expect.objectContaining({ code: 'M048' })]);
    const { content } = generateFromAnalysis(analysis).find(({ path: file }) => file === 'Dispatch.ts')!;
    expect(content).toContain("export const reactionCommands = ['Shipment.removeLine'] as const;");
    expect(content).not.toContain('Reaction-only:');
});

test('generated predicates, descriptors, and scenario adapter types check across contexts', async () => {
    const scenarioDir = path.join(dir, 'scenario');
    await mkdir(path.join(scenarioDir, 'tests'), { recursive: true });
    await linkNodeModules(scenarioDir);
    for (const { path: file, content } of withScenarios) await writeFile(path.join(scenarioDir, file), content);
    await writeFile(
        path.join(scenarioDir, 'refusals.ts'),
        `
        import { Ordering, type RuleRefused } from './index.js';
        export const refusal: Ordering.CancelPurchaseOrderRuleRefusal =
            Ordering.ruleRefused('PurchaseOrder.cancel', 'Dispatch.CancelOrDispatch', 'root');
        export const exact: RuleRefused<'Dispatch.CancelOrDispatch', 'Ordering.PurchaseOrder.cancel'> =
            Ordering.ruleRefused('PurchaseOrder.cancel', 'Dispatch.CancelOrDispatch', 'root');
        // @ts-expect-error This rule checks a lines change, which cancel does not perform.
        Ordering.ruleRefused('PurchaseOrder.cancel', 'Dispatch.NoLineChangeAfterDispatch', 'root');
        declare const command: 'PurchaseOrder.cancel' | 'PurchaseOrder.cancelLine';
        // @ts-expect-error A widened command may resolve to cancel, which cannot refuse this rule.
        Ordering.ruleRefused(command, 'Dispatch.NoLineChangeAfterDispatch', 'root');
        // @ts-expect-error The constructor requires a command of the current context.
        Ordering.ruleRefused('Shipment.dispatch', 'Dispatch.CancelOrDispatch', 'root');
    `,
    );
    const tsc = path.join(import.meta.dir, '../../../../node_modules/.bin/tsc');
    const result = Bun.spawnSync(
        [
            process.execPath,
            tsc,
            '--noEmit',
            '--strict',
            '--noUnusedLocals',
            '--noUnusedParameters',
            '--exactOptionalPropertyTypes',
            '--skipLibCheck',
            '--types',
            '',
            '--target',
            'ES2023',
            '--module',
            'preserve',
            '--moduleResolution',
            'bundler',
            'index.ts',
            'tests/index.ts',
            'refusals.ts',
        ],
        { cwd: scenarioDir },
    );
    expect(result.stdout.toString() + result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
});

test('describes candidate creation and observes every binding creation', () => {
    const { binding: stepBinding, observationPoints: stepPoints } = descriptor('Billing', 'NoPaymentOnWaivedInvoice');
    const { binding, observationPoints, adapter } = descriptor('Dispatch', 'CancelOrDispatch');
    expect({ stepBinding, stepPoints, binding, observationPoints, adapter }).toMatchSnapshot();
});

test('describes a refused attempt and controls for both commands', () => {
    const { items } = descriptor('Dispatch', 'CancelOrDispatch');
    const first = 'Dispatch.Shipment:dispatch';
    const second = 'Ordering.PurchaseOrder:cancel';
    const item = items.find((item) => item.question === 'admission' && item.first.command === first && item.second.command === second);
    expect(item).toMatchObject({
        groupId: questionItemId('Dispatch.Shipment.dispatch~Ordering.PurchaseOrder.cancel', first, second, 'admission'),
        first: { command: first, outcomes: [{ outcome: 'shipped', from: 'Requested', to: 'Dispatched' }] },
        credit: { kind: 'refusal', decision: 'refused', basis: 'evaluated' },
        observationPoints: ['commit', 'refusedAttempt'],
        positiveControls: { alone: [first, second], unrelatedFamilyMidScenario: [first, second], expected: 'success' },
    });
    expect(item).toMatchSnapshot();
});

test('descriptor evidence IDs identify individual items within their question groups', () => {
    const { items } = descriptor('Dispatch', 'CancelOrDispatch');
    expect(new Set(items.map(({ id }) => id)).size).toBe(items.length);
    expect(new Set(items.map(({ groupId }) => groupId)).size).toBeLessThan(items.length);
    for (const { id, findingId, pathId, order, question } of items) {
        expect(id).toBe(stableQuestionId([findingId, pathId, order, question]));
    }
});

test('decision JSDoc covers the commands concerned by each rule', () => {
    const decisionDocs = (context: string, decision: string) => {
        const file = generated.find(({ path }) => path === `${context}.ts`)!;
        const { line } = file.exports!.find(({ name }) => name === decision)!;
        const before = file.content
            .split('\n')
            .slice(0, line - 1)
            .join('\n');
        return before.slice(before.lastIndexOf('/**'));
    };
    const coexistence = 'Rule Dispatch.CancelOrDispatch (stated, not tested)';
    const step = 'Rule Billing.NoPaymentOnWaivedInvoice (stated, not tested)';
    expect(decisionDocs('Ordering', 'CancelPurchaseOrderDecision')).toContain(coexistence);
    expect(decisionDocs('Ordering', 'ReopenPurchaseOrderDecision')).toContain(coexistence);
    expect(decisionDocs('Dispatch', 'RequestShipmentDecision')).toContain(coexistence);
    expect(decisionDocs('Ordering', 'UpdateWaiverPurchaseOrderDecision')).not.toContain(coexistence);
    expect(decisionDocs('Ordering', 'UpdateWaiverPurchaseOrderDecision')).toContain(step);
    expect(decisionDocs('Ordering', 'UpdateWaiverPurchaseOrderDecision')).toContain('Rule Ordering.NoWaivedDispatch (stated, not tested)');
    expect(decisionDocs('Billing', 'IssuePaidInvoiceDecision')).toContain(step);
    expect(decisionDocs('Billing', 'RefundInvoiceDecision')).toContain(step);
});

test('explains zero credit when the attempted command does not write the step field', () => {
    const { items, competing } = descriptor('Dispatch', 'NoLineChangeAfterDispatch');
    expect(items).toContainEqual(
        expect.objectContaining({
            question: 'admission',
            second: expect.objectContaining({ command: 'Ordering.PurchaseOrder:cancel' }),
            credit: { kind: 'none', reason: 'cancel does not write lines' },
            observationPoints: ['commit'],
        }),
    );
    expect(competing).toMatchObject({ 'Ordering.PurchaseOrder:cancel': expect.arrayContaining(['Dispatch.CancelOrDispatch#never']) });
});

test('retains the scenario of a matched data rule with zero credit', () => {
    const { items } = descriptor('Dispatch', 'ShippedLinesMatchOrder');
    const item = items.find(
        ({ question, first, second, credit }) =>
            question === 'outcome' &&
            first.command === 'Ordering.PurchaseOrder:cancelLine' &&
            second.command === 'Dispatch.Shipment:dispatch' &&
            credit.kind === 'none',
    );
    expect(item).toMatchObject({
        credit: { kind: 'none', unknownTerm: expect.any(String) },
        bothSucceeded: { kind: 'staticApproximation', witness: 'none', target: { aggregate: 'Dispatch.Shipment' } },
    });
    expect(item).toMatchSnapshot();
});

test('scenario adapter generation is opt-in and preserves policy modes', () => {
    const tests = (context: string) => withScenarios.find(({ path }) => path === `tests/${context}.ts`)!.content;
    const scenarios = (context: string) => tests(context).slice(tests(context).indexOf('const $ruleScenarios'));
    expect(tests('Stock')).not.toContain('function scenarios');
    expect(tests('Dispatch')).toContain('readonly policies: Dispatch.DispatchPolicyHandlers;');
    expect(tests('Billing')).not.toContain('readonly policies:');
    expect(scenarios('Dispatch')).toMatchSnapshot();
    expect(scenarios('Billing')).toMatchSnapshot();
});

test('generates a predicate and descriptor for each allow and settled clause', async () => {
    const rule = (name: string, clauses: string) => `context Billing {
      rule ${name} "Accept waiver while paid" {
        for o: Ordering.PurchaseOrder, i: Invoice by order
        ${clauses}
      }
    }`;
    const allow = 'allow o.waiveInvoice while i is Paid';
    const settled = 'settled (!o.invoiceWaived || i is Voided | Refunded)';
    const generate = async (source: string) => {
        const analysis = await check({ 'core.dt': core, 'allow.dt': source });
        expect(analysis.diagnostics).toEqual(orderCycleWarnings);
        return generateFromAnalysis(analysis, {}, { dir: 'tests', ruleContexts: ['Billing'] });
    };
    const allowOnly = await generate(rule('AllowWaiver', allow));
    expect(allowOnly.find(({ path }) => path === 'Billing.ts')?.content).toContain('export function whileAllowWaiver');
    expect(allowOnly.find(({ path }) => path === 'Billing.rules.ts')?.content).toContain('id: "Billing.AllowWaiver#allow"');
    const combined = await generate(rule('SettleWaiver', `${allow}\n${settled}`));
    const data = combined.find(({ path }) => path === 'Billing.rules.ts')?.content;
    expect(data).toContain('id: "Billing.SettleWaiver#allow"');
    expect(data).toContain('id: "Billing.SettleWaiver#settled"');
    expect(data).toContain('command: "Ordering.PurchaseOrder:waiveInvoice"');
    expect(combined.find(({ path }) => path === 'tests/Billing.ts')?.content).toContain(
        '[Billing.SettleWaiverAllowRuleDescriptor, Billing.SettleWaiverRuleDescriptor]',
    );
});

test('command dependency descriptors reuse refusal eligibility and show guard reads and binding cardinality', async () => {
    const analysis = await check({
        'core.dt': core
            .replace('references order: Ordering.OrderId -> Ordering.PurchaseOrder unique', 'references order: Ordering.OrderId -> Ordering.PurchaseOrder')
            .replace(/^  policy (?:RemoveShipmentLine|CancelShipment).*\n/gm, ''),
        'x4.dt': x4,
        'y1.dt': y1,
        'helper.dt': helperRead,
        'allow.dt': `context Dispatch {
          rule CancelWhilePlaced "Accept shipment cancellation while the order is placed" {
            for o: Ordering.PurchaseOrder, s: Shipment by order
            allow s.cancel while o is Placed
          }
        }`,
    });
    expect(analysis.diagnostics).toEqual(orderCycleWarnings);
    const model = analysis.model!;
    const ir = semanticIROf(analysis);
    const { refusals, dependencies } = ruleCommandCatalogs(model, ir, true);
    expect(refusals).toEqual(ruleCommandCatalogs(model, ir).refusals);

    const forRule = (aggregate: string, command: string, rule: string) =>
        dependencies.get(commandId(aggregate, command))?.find(({ entry }) => entry.rule === rule);
    const order = 'Ordering.PurchaseOrder';
    const shipment = 'Dispatch.Shipment';
    expect(forRule(order, 'cancel', 'Dispatch.CancelOrDispatch')).toEqual({
        entry: {
            rule: 'Dispatch.CancelOrDispatch',
            clause: 'never',
            purpose: 'refuse',
            participant: 's',
            aggregate: shipment,
            from: { via: 'id' },
            key: { via: 'order', root: order },
            cardinality: 'many',
            reads: { states: ['Dispatched'], fields: [] },
            changedBy: ['Dispatch.Shipment.dispatch', 'Dispatch.Shipment.request'],
            coordination: 'bothMove',
        },
        mover: 'o',
        peers: ['Dispatch.Shipment.dispatch'],
    });
    expect(forRule(order, 'cancelLine', 'Dispatch.NoLineChangeAfterDispatch')).toMatchObject({
        entry: { coordination: 'staleRead', reads: { states: ['Dispatched'], fields: [] } },
        peers: [],
    });
    expect(forRule(order, 'waiveInvoice', 'Billing.WaiverNeedsInvoice')).toMatchObject({
        entry: { cardinality: 'optional', coordination: 'none', reads: { states: [], fields: [] } },
    });
    expect(forRule(shipment, 'dispatch', 'Ordering.NoWaivedDispatch')).toMatchObject({
        entry: { reads: { states: [], fields: ['invoiceWaived'] }, coordination: 'bothMove' },
    });
    expect(forRule(shipment, 'cancel', 'Dispatch.CancelWhilePlaced')).toMatchObject({
        entry: {
            clause: 'allow',
            purpose: 'accept',
            from: { via: 'order' },
            key: { via: 'id', root: order },
            cardinality: 'one',
            changedBy: ['Ordering.PurchaseOrder.cancel', 'Ordering.PurchaseOrder.reopen'],
            coordination: 'staleRead',
        },
        peers: [],
    });

    expect(generateFromAnalysis(analysis).some(({ path }) => path.endsWith('.dependencies.ts'))).toBe(false);
    const files = generateFromAnalysis(analysis, {}, undefined, {}, {}, { dependencies: true });
    expect(files.find(({ path }) => path === 'Ordering.dependencies.ts')?.content).toMatchSnapshot();
});

test('a peer that can only leave a step guard does not require coordination', async () => {
    const analysis = await check({
        'core.dt': core,
        'rule.dt': `context Billing {
          rule NoPaymentBeforeWaiver "Payment requires a waiver" {
            for o: Ordering.PurchaseOrder, i: Invoice? by order
            never (i == null && o becomes Cancelled)
          }
        }`,
    });
    expect(analysis.diagnostics).toEqual(orderCycleWarnings);
    const { dependencies } = ruleCommandCatalogs(analysis.model!, semanticIROf(analysis), true);
    expect(dependencies.get(commandId('Ordering.PurchaseOrder', 'cancel'))).toMatchObject([
        {
            entry: {
                cardinality: 'optional',
                changedBy: ['Billing.Invoice.issue', 'Billing.Invoice.issuePaid'],
                coordination: 'none',
            },
            peers: [],
        },
    ]);
});

test('creating an optional participant can violate a presence test but not an absence test', async () => {
    const analysis = await check({
        'core.dt': core.replace('  policy VoidInvoice when Ordering.OrderCancelled -> Invoice.void\n', ''),
        'presence.dt': `context Billing {
          rule CancelledWithInvoice "Cancelled orders cannot have invoices" {
            for o: Ordering.PurchaseOrder, i: Invoice? by order
            never (o is Cancelled && i != null)
          }
          rule CancelledWithoutInvoice "Cancelled orders require an invoice" {
            for o: Ordering.PurchaseOrder, i: Invoice? by order
            never (o is Cancelled && i == null)
          }
        }`,
    });
    expect(analysis.diagnostics).toEqual(orderCycleWarnings);
    const { content } = generateFromAnalysis(analysis).find(({ path }) => path === 'Billing.ts')!;
    expect(content).toContain("    'Invoice.issue': ['Billing.CancelledWithInvoice'],");
});

test('unread participants have no coordination and root creation does not change membership', async () => {
    const analysis = await check({
        'core.dt': core
            .replace('    invoiceWaived: Bool', '    locked: Bool\n    invoiceWaived: Bool')
            .replace(
                '    initial Placed',
                '    initial Placed\n    create command place(id: OrderId) -> Placed changes id = id, lines = [], invoiceWaived = false, locked = false',
            ),
        'three.dt': `context Billing {
          rule NoPaymentOnFailedAllocation "A failed allocation prevents payment" {
            for o: Ordering.PurchaseOrder, a: Stock.Allocation by order, i: Invoice by order
            never (a is Failed && i is Paid)
          }
          rule PayWhileHeld "Accept payment while the allocation is held" {
            for o: Ordering.PurchaseOrder, a: Stock.Allocation by order, i: Invoice by order
            allow i.pay while a is Held
          }
          rule VoidWhileLocked "Accept voiding while the order is locked" {
            for o: Ordering.PurchaseOrder, i: Invoice by order
            allow i.void while o.locked
          }
        }`,
    });
    expect(analysis.diagnostics).toEqual(orderCycleWarnings);
    const { dependencies } = ruleCommandCatalogs(analysis.model!, semanticIROf(analysis), true);
    const pay = dependencies.get(commandId('Billing.Invoice', 'pay'))!;
    const fail = dependencies.get(commandId('Stock.Allocation', 'fail'))!;
    const unreadRoot = { participant: 'o', reads: { states: [], fields: [] }, changedBy: [], coordination: 'none' };
    for (const entries of [pay, fail]) {
        expect(entries.find(({ entry }) => entry.rule === 'Billing.NoPaymentOnFailedAllocation' && entry.participant === 'o')?.entry).toMatchObject(unreadRoot);
    }
    expect(pay.find(({ entry }) => entry.rule === 'Billing.PayWhileHeld' && entry.participant === 'o')?.entry).toMatchObject(unreadRoot);
    expect(dependencies.get(commandId('Billing.Invoice', 'void'))?.find(({ entry }) => entry.rule === 'Billing.VoidWhileLocked')?.entry).toMatchObject({
        reads: { states: [], fields: ['locked'] },
        coordination: 'none',
    });
});

test('a command used by more than one alias has entries for each mover path to its counterpart', async () => {
    const analysis = await check({
        'related.dt': `context Work {
          id ItemId: UUID
          id ReviewId: UUID
          aggregate Item {
            id: ItemId
            references parent: ItemId? -> Item
            state Open
            state Finished
            command finish() Open -> Finished
          }
          aggregate Review {
            id: ReviewId
            references item: ItemId -> Item
            state Ready
            state Held
            command hold() Ready -> Held
          }
          rule HoldPreventsCompletion "A held review prevents simultaneous completion" {
            for a: Item, b: Item by parent, r: Review by item
            never (a is Finished && b is Finished && r is Held)
          }
        }`,
    });
    expect(analysis.diagnostics).toEqual([]);
    const { dependencies } = ruleCommandCatalogs(analysis.model!, semanticIROf(analysis), true);
    expect(dependencies.get(commandId('Work.Item', 'finish'))?.map(({ entry }) => [entry.participant, entry.from.via])).toEqual([
        ['a', 'parent'],
        ['b', 'id'],
        ['r', 'id'],
        ['r', 'parent'],
    ]);
});
