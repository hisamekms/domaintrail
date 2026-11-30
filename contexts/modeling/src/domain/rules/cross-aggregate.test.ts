import { describe, expect, test } from 'bun:test';
import { analyzeDomain } from '../../application/analyze.js';
import { formatDomain } from '../../infrastructure/syntax/format.js';
import { contextDependencies } from '../dependencies.js';
import { semanticIROf } from '../semantic.js';
import { gridTruth, positionsOf, type Position, type Truth } from './rule-grid.js';
import type { Expr } from '../source-model.js';

const core = await Bun.file(new URL('./fixtures/trial-aggregates.dt', import.meta.url)).text();
const x4 = await Bun.file(new URL('./fixtures/x4-rules.dt', import.meta.url)).text();
const y1 = await Bun.file(new URL('./fixtures/y1-rules.dt', import.meta.url)).text();
const participants = 'o: Ordering.PurchaseOrder, i: Invoice by order';
const inspect = (source: string, base = core) =>
    analyzeDomain([
        { path: 'core.dt', text: base },
        { path: 'rules.dt', text: source },
    ]);
const wrap = (body: string, binding = participants, label = '"Business label"', ctx = 'Billing') =>
    `context ${ctx} { rule R ${label} { for ${binding}\n${body} } }`;
const codes = (a: Awaited<ReturnType<typeof inspect>>) => a.diagnostics.map(({ code, severity }) => [code, severity]);

describe('cross-aggregate rules', () => {
    test.each([
        ['X4', x4, 9],
        ['Y1', y1, 3],
    ] as const)('%s rules from the design have resolved participants, readings and IR expressions', async (_name, rules, count) => {
        const result = await inspect(rules);
        expect(result.diagnostics).toEqual([]);
        const declared = result.model!.elements.filter((e) => e.kind === 'rule');
        expect(declared).toHaveLength(count);
        for (const rule of declared) {
            expect(rule.label).toBeTruthy();
            expect(rule.rule.reading).toBeTruthy();
            expect(rule.rule.participants[0]).toMatchObject({ aggregate: 'Ordering.PurchaseOrder' });
        }
        const semantic = semanticIROf(result);
        expect(semantic.declarations.filter((d) => d.kind === 'rule')).toHaveLength(count);
        expect(semantic.expressions.filter((e) => declared.some((rule) => rule.id === e.root))).toHaveLength(count);
        expect(contextDependencies(result.model!).filter((d) => d.kind === 'rule')).toContainEqual(
            expect.objectContaining({ from: 'Billing', to: 'Ordering', target: 'Ordering.PurchaseOrder' }),
        );
        expect(formatDomain(formatDomain(rules))).toEqual(formatDomain(rules));
    });

    test.each([
        ['missing label', wrap('never (o is Cancelled && i is Paid)', participants, '')],
        ['missing owner', wrap('never (o is Cancelled && i is Paid)', 'o: Ordering.PurchaseOrder, i: Billing.Invoice by order', '"R"', 'Other')],
        ['one participant', wrap('never o is Cancelled', 'o: Ordering.PurchaseOrder', '"R"', 'Ordering')],
        ['duplicate alias', wrap('never i is Paid', 'i: Ordering.PurchaseOrder, i: Invoice by order')],
        ['root by', wrap('never i is Paid', 'o: Ordering.PurchaseOrder by order, i: Invoice by order')],
        ['optional root', wrap('never i is Paid', 'o: Ordering.PurchaseOrder?, i: Invoice by order')],
        ['unresolved aggregate', wrap('never i is Paid', 'o: Missing, i: Invoice by order')],
        ['dangling reference', wrap('never i is Paid', 'o: Ordering.PurchaseOrder, i: Invoice by typo')],
    ])('M041 rejects %s', async (_reason, source) => {
        const result = await inspect(source);
        expect(codes(result)).toContainEqual(['M041', 'error']);
        expect(result.diagnostics.every((d) => d.code === 'M041')).toBe(true);
    });

    test('M041 offers candidate references and rejects an optional participant on a non-unique join', async () => {
        const dangling = await inspect(wrap('never i is Paid', 'o: Ordering.PurchaseOrder, i: Invoice by typo'));
        expect(dangling.diagnostics.find((d) => d.code === 'M041')?.hint).toContain('by order');
        const optional = await inspect(
            wrap('never i == null', 'o: Ordering.PurchaseOrder, i: Invoice? by order'),
            core
                .replaceAll(' unique', '')
                .replaceAll('-> Invoice.void', '-> Invoice.void by application')
                .replaceAll('-> Allocation.release', '-> Allocation.release by application')
                .replaceAll('-> Shipment.cancel', '-> Shipment.cancel by application'),
        );
        expect(codes(optional)).toEqual([['M041', 'error']]);
    });

    test.each([
        'never i.id',
        'never (i is Missing)',
        'never (missing is Paid)',
        'never (emitted.Event && i is Paid)',
        'never (this.invoiceWaived && i is Paid)',
        'never (before.invoiceWaived && i is Paid)',
        'never (after.invoiceWaived && i is Paid)',
        'never (unknown(i) && i is Paid)',
        'never (i.paidAt changes)',
        'never (i becomes Paid || o is Cancelled)',
        'never (!(i becomes Paid))',
        'never (i becomes Paid && o becomes Cancelled)',
        'settled (i becomes Paid)',
    ])('M042 rejects %s', async (body) => {
        expect(codes(await inspect(wrap(body)))).toContainEqual(['M042', 'error']);
    });

    test('M042 rejects a join written by a non-create command and allows creation to set it', async () => {
        const body = wrap('never (o is Cancelled && i becomes Paid)');
        expect(codes(await inspect(body))).toEqual([]);
        const updated = core.replace('command pay() Issued -> Paid', 'command pay(next: Ordering.OrderId) Issued -> Paid changes order = next');
        expect(codes(await inspect(body, updated))).toContainEqual(['M042', 'error']);
    });

    test('M042 rejects a null comparison on a required participant', async () => {
        const result = await inspect(wrap('never i == null'));
        expect(codes(result)).toEqual([['M042', 'error']]);
        expect(result.diagnostics[0]?.message).toContain("Required participant 'i' is always present");
    });

    test.each([
        ['and', 'o is Cancelled and i is Paid'],
        ['or', 'o is Cancelled or i is Paid'],
        ['not', 'not (i is Paid)'],
        ['implies', 'o is Cancelled implies i is Paid'],
    ])('rejects legacy %s in a rule body', async (operator, body) => {
        const result = await inspect(wrap(`never (${body})`));
        expect(codes(result)).toEqual([['SYNTAX', 'error']]);
        expect(result.diagnostics[0]?.message).toContain(`'${operator}' is no longer DomainTrail syntax`);
    });

    test('expressions can use visible functions and narrow state-specific and optional fields', async () => {
        const withField = core
            .replace('state Paid "支払済み"', 'state Paid "支払済み" { paidAt: Timestamp }')
            .replace('command pay() Issued -> Paid', 'command pay(at: Timestamp) Issued -> Paid changes paidAt = at');
        const binding = 'o: Ordering.PurchaseOrder, i: Invoice? by order';
        const valid = wrap('never (i is Paid && isLate(i.paidAt))', binding).replace(
            'context Billing {',
            'context Billing { function isLate(at: Timestamp): Bool { at > "2026-01-01T00:00:00Z" }',
        );
        expect(codes(await inspect(valid, withField))).toEqual([]);
        expect(codes(await inspect(wrap('never (i != null && i.paidAt > "2026-01-01T00:00:00Z")', binding), withField))).toContainEqual(['M042', 'error']);
        expect(codes(await inspect(wrap('never (i != null && o.invoiceWaived)', binding)))).toEqual([]);
    });

    test.each([
        ['constant body', 'never (i is Paid || !(i is Paid))', 'always true'],
        ['constant false body', 'never (i is Paid && !(i is Paid))', 'always false'],
        ['unread participant', 'never o is Cancelled', 'never read'],
        ['child read only in a tautology', 'never (o.invoiceWaived && (i is Paid || !(i is Paid)))', 'always true'],
        ['root read only in a tautology', 'never (i is Paid && (o is Placed || !(o is Placed)))', 'always true'],
    ])('M043 detects a %s', async (_reason, body, detail) => {
        const result = await inspect(wrap(body));
        expect(codes(result)).toEqual([['M043', 'error']]);
        expect(result.diagnostics[0]?.message).toContain(detail);
    });

    test('M043 does not infer data facts or require a read of the join-only root', async () => {
        expect(
            codes(await inspect(wrap('never (s is Dispatched && o.lines.length >= 0)', 'o: Ordering.PurchaseOrder, s: Shipment by order', '"R"', 'Dispatch'))),
        ).toEqual([]);
        expect(codes(await inspect(wrap('never i is Paid')))).toEqual([]);
        expect(codes(await inspect(wrap('never (o.invoiceWaived && i == null)', 'o: Ordering.PurchaseOrder, i: Invoice? by order')))).toEqual([]);
    });

    test('M043 evaluates at 4096 rows and gives no error for a larger grid', async () => {
        const aliases = (count: number) => ['o: Ordering.PurchaseOrder', ...Array.from({ length: count }, (_, n) => `i${n}: Invoice by order`)].join(', ');
        const fourRoots = core.replace('initial Placed', 'state Draft\n    state Shipped\n    initial Placed');
        expect(codes(await inspect(wrap('never true', aliases(5)), fourRoots))).toEqual([['M043', 'error']]);
        expect(codes(await inspect(wrap('never true', aliases(6)), fourRoots))).toEqual([]);
    });

    test('M043 treats a field change with no declared writer as constant false', async () => {
        const result = await inspect(wrap('never (i is Paid && o.invoiceWaived changes)'));
        expect(codes(result)).toEqual([['M043', 'error']]);
        expect(result.diagnostics[0]?.message).toContain("always false: no non-create command lists 'o.invoiceWaived'");
    });

    test('readings name aggregates and distinguish participants of the same aggregate', async () => {
        const result = await inspect(x4);
        expect(result.model!.elements.find((e) => e.name === 'CancelledOrderNeverConsumes')).toMatchObject({
            rule: { reading: '注文 is 取消済み and 引当 is 出庫済み cannot coexist for the same 注文' },
        });
        const same = await inspect(wrap('never (i is Paid && j is Issued)', `${participants}, j: Invoice by order`));
        expect(same.diagnostics).toEqual([]);
        expect(same.model!.elements.find((e) => e.kind === 'rule')).toMatchObject({
            rule: { reading: 'i is 支払済み and j is 発行済み cannot coexist for the same 注文' },
        });
    });

    test.each([
        ['&&', 'and'],
        ['||', 'or'],
    ])('readings flatten %s chains', async (operator, word) => {
        const body = `settled (o.invoiceWaived ${operator} (i is Paid ${operator} j is Voided))`;
        const result = await inspect(wrap(body, `${participants}, j: Invoice by order`));
        expect(result.diagnostics).toEqual([]);
        expect(result.model!.elements.find((e) => e.kind === 'rule')).toMatchObject({
            rule: { reading: `once settled: 注文 is 請求免除済み ${word} i is 支払済み ${word} j is 無効` },
        });
    });

    test('swapped forms keep the generated reading and give no polarity warning', async () => {
        const wrong = wrap('settled (o is Cancelled && i is Paid)', participants, '"取消済みの注文に支払済みの請求書はない"');
        const result = await inspect(wrong);
        expect(codes(result)).toEqual([]);
        expect(result.model?.elements.find((e) => e.kind === 'rule')).toMatchObject({
            label: '取消済みの注文に支払済みの請求書はない',
            rule: { reading: 'once settled: 注文 is 取消済み and 請求書 is 支払済み' },
        });
        expect(codes(await inspect(wrap('never (!(o is Cancelled) || i is Voided | Refunded)')))).toEqual([]);
    });

    test('M044 warns for an always-settled binding and suggests the equivalent rule', async () => {
        const result = await inspect(wrap('settled (!(o is Cancelled) || i is Voided)'), core.replace(/^  policy .*\n/gm, ''));
        expect(codes(result)).toEqual([['M044', 'warning']]);
        expect(result.diagnostics[0]?.hint).toContain('never (!(P))');
    });

    test.each(['application', 'customer'])('M044 traces a detour routed by %s and groups affected rules', async (route) => {
        const detour = `
            context External {
              id CustomerId: UUID
              id RelayId: UUID
              aggregate Customer { id: CustomerId }
              aggregate Relay {
                id: RelayId
                references customer: CustomerId -> Customer unique
                command notify() emits Notified
                command unrelated() emits OtherNotification
              }
              event Notified { relayId: RelayId }
              event OtherNotification { relayId: RelayId }
              policy Detour when Ordering.OrderCancelled -> Relay.notify by ${route}
            }
        `;
        const source = wrap('settled (!(o is Cancelled) || i is Voided)');
        const base = core.replace(
            'references orderId: OrderId -> PurchaseOrder from emitter',
            `references orderId: OrderId -> PurchaseOrder from emitter
              references customer: External.CustomerId -> External.Customer`,
        );
        const back = (event: string) => `context Billing { policy Return when External.${event} -> Invoice.void by application }`;
        expect(codes(await inspect(source, base + detour + back('OtherNotification')))).toEqual([]);
        const other = wrap('settled (!(o is Cancelled) || i is Voided)', participants, '"Other business label"').replace('rule R ', 'rule Other ');
        const result = await inspect(source + other, base + detour + back('Notified'));
        expect(codes(result)).toEqual([['M044', 'warning']]);
        expect(result.diagnostics[0]?.message).toContain(
            'Ordering.PurchaseOrder.cancel —[External.Detour]→ External.Relay.notify —[Billing.Return]→ Billing.Invoice.void',
        );
        expect(result.diagnostics[0]?.message).toContain('Bindings are unsupported scope while work is at Relay. Affected rules: Billing.Other, Billing.R.');
    });

    test('M044 counts an application-selected incoming policy from outside the family', async () => {
        const base =
            core.replace(/^  policy .*\n/gm, '') +
            `
            context External { event Trigger }
            context Billing { policy Return when External.Trigger -> Invoice.void by application }
        `;
        expect(codes(await inspect(wrap('settled (!(o is Cancelled) || i is Voided)'), base))).toEqual([]);
    });
});

describe('M043 state grid', () => {
    test('counts the step participant even if its only transition enters the selected state', async () => {
        const fixture = await Bun.file(new URL('./fixtures/single-transition.dt', import.meta.url)).text();
        const analyze = (text: string) => analyzeDomain([{ path: 'single-transition.dt', text }]);
        expect(codes(await analyze(fixture))).toEqual([]);
        const constant = await analyze(fixture.replace('o.waived && ', ''));
        expect(codes(constant)).toEqual([['M043', 'error']]);
        expect(constant.diagnostics[0]?.message).toContain('body that is always true');
    });

    const evaluate = (expr: Expr, row: ReadonlyMap<string, Position>): Truth =>
        gridTruth(
            expr,
            row,
            (child) => evaluate(child, row),
            (child) => (child.k === 'name' ? child.name : undefined),
        );

    test('distinguishes entering, staying, leaving, creation and absence', async () => {
        const a = await inspect(wrap('never (o.invoiceWaived && i becomes Paid)'));
        expect(a.diagnostics).toEqual([]);
        const decl = a.sourceModel!.elements.find((x) => x.kind === 'rule')!;
        const step = decl.body.k === 'binary' ? decl.body.right : decl.body;
        expect(step.k).toBe('ruleState');
        const invoice = decl.participants[1]!.aggregate.target!;
        if (step.k !== 'ruleState') throw new Error('Expected a state atom');
        const position = (before?: string, after?: string): Position => ({
            before: before ? { state: before } : undefined,
            after: after ? { state: after } : undefined,
        });
        expect(positionsOf(invoice, false, step)).toEqual(
            expect.arrayContaining(
                [position('Issued', 'Paid'), position('Paid', 'Refunded'), position(undefined, 'Issued')].map((item) => expect.objectContaining(item)),
            ),
        );
        for (const [at, holds] of [
            [position('Issued', 'Paid'), true],
            [position('Paid', 'Paid'), false],
            [position('Paid', 'Refunded'), false],
            [position(undefined, 'Paid'), true],
            [{}, false],
        ] as const) {
            expect(evaluate(step, new Map([['i', at]]))).toBe(holds);
        }
        const creation = positionsOf(invoice, false, { ...step, selectors: ['Issued'] }).find((at) => !at.before)!;
        expect(evaluate({ ...step, selectors: ['Issued'] }, new Map([['i', creation]]))).toBe(true);
        expect(evaluate({ ...step, operator: 'is' }, new Map([['i', {}]]))).toBe(false);
        expect(evaluate({ ...step, k: 'ruleChange', field: 'order' }, new Map([['i', creation]]))).toBe(false);
        expect(evaluate({ ...step, k: 'ruleChange', field: 'order' }, new Map([['i', position('Paid', 'Paid')]]))).toBeUndefined();
    });

    test('uses valid kind/state pairs and treats presence separately from state', async () => {
        const kindModel = core
            .replace('initial Issued', 'kind Standard { initial Issued }\n    kind Preview { initial Voided }')
            .replace(/^    create command issue.*\n/m, '');
        const result = await inspect(wrap('never (i is Preview && o.invoiceWaived)'), kindModel);
        const rule = result.sourceModel!.elements.find((item) => item.kind === 'rule')!;
        const invoice = rule.participants[1]!.aggregate.target!;
        expect(positionsOf(invoice, true)).toEqual(
            expect.arrayContaining([{ before: { kind: 'Standard', state: 'Paid' } }, { before: { kind: 'Preview', state: 'Voided' } }, {}]),
        );
        expect(positionsOf(invoice, true)).not.toContainEqual({ before: { kind: 'Preview', state: 'Paid' } });
        expect(evaluate(rule.body, new Map([['i', { before: { kind: 'Standard', state: 'Paid' } }]]))).toBe(false);
        expect(evaluate(rule.body, new Map([['i', { before: { kind: 'Preview', state: 'Voided' } }]]))).toBeUndefined();
        const mixed = await inspect(wrap('never (i is Preview | Paid)'), kindModel);
        expect(codes(mixed)).toContainEqual(['M042', 'error']);
    });
});
