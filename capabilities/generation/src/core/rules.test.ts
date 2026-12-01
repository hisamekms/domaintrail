import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { questionItemId, stableQuestionId } from '@domaintrail/modeling';
import { check, generateFromAnalysis, linkNodeModules } from '../test-helpers.js';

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
const modules = new Map<string, Record<string, Predicate | Descriptor>>();
const descriptor = (context: string, rule: string) => modules.get(context)![`${rule}RuleDescriptor`] as Descriptor;

beforeAll(async () => {
    const analysis = await check({ 'core.dt': core, 'x4.dt': x4, 'y1.dt': y1, 'subset.dt': subset, 'creation.dt': creation, 'helper.dt': helperRead });
    expect(analysis.diagnostics).toEqual([]);
    generated = generateFromAnalysis(analysis);
    withScenarios = generateFromAnalysis(analysis, {}, { dir: 'tests', ruleContexts: ['Billing', 'Dispatch'] }, { Dispatch: 'required' });
    dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-rules-'));
    for (const { path: file, content } of generated) await writeFile(path.join(dir, file), content);
    for (const context of ['Ordering', 'Dispatch', 'Stock', 'Billing']) {
        modules.set(context, (await import(path.join(dir, `${context}.ts`))) as Record<string, Predicate | Descriptor>);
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

test('generated predicates, descriptors, and scenario adapter types check across contexts', async () => {
    const scenarioDir = path.join(dir, 'scenario');
    await mkdir(path.join(scenarioDir, 'tests'), { recursive: true });
    await linkNodeModules(scenarioDir);
    for (const { path: file, content } of withScenarios) await writeFile(path.join(scenarioDir, file), content);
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
        credit: { kind: 'answered', decision: 'refused' },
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
    const { items, reactionSources } = descriptor('Dispatch', 'NoLineChangeAfterDispatch');
    expect(items).toContainEqual(
        expect.objectContaining({
            question: 'admission',
            second: expect.objectContaining({ command: 'Ordering.PurchaseOrder:cancel' }),
            credit: { kind: 'zero', reason: 'cancel does not write lines' },
            observationPoints: ['commit'],
        }),
    );
    expect(reactionSources).toMatchObject({ 'Dispatch.Shipment:removeLine': [{ state: 'Requested' }] });
});

test('retains the scenario of a matched data rule with zero credit', () => {
    const { items } = descriptor('Dispatch', 'ShippedLinesMatchOrder');
    const item = items.find(
        ({ question, first, second, credit }) =>
            question === 'outcome' &&
            first.command === 'Ordering.PurchaseOrder:cancelLine' &&
            second.command === 'Dispatch.Shipment:dispatch' &&
            credit.kind === 'zero',
    );
    expect(item).toMatchObject({
        credit: { kind: 'zero', unknownTerm: expect.any(String) },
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

test('generation skips allow clauses and keeps the settled predicate, descriptor and test wiring', async () => {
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
        expect(analysis.diagnostics).toEqual([]);
        return generateFromAnalysis(analysis, {}, { dir: 'tests', ruleContexts: ['Billing'] });
    };
    const allowOnly = await generate(rule('AllowWaiver', allow));
    expect(allowOnly.some(({ path: file }) => file.endsWith('.rules.ts'))).toBe(false);
    expect(allowOnly.some(({ content }) => content.includes('AllowWaiver'))).toBe(false);
    const combined = await generate(rule('SettleWaiver', `${allow}\n${settled}`));
    const settledOnly = await generate(rule('SettleWaiver', settled));
    expect(combined).toEqual(settledOnly);
    expect(combined.find(({ path: file }) => file === 'Billing.rules.ts')?.content).toContain('form: "settled"');
    expect(combined.find(({ path: file }) => file === 'tests/Billing.ts')?.content).toContain('Billing.SettleWaiverRuleDescriptor');
});
