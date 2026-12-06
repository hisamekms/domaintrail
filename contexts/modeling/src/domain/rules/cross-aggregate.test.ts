import { describe, expect, test } from 'bun:test';
import { analyzeDomain } from '../../application/analyze.js';
import { formatDomain } from '../../infrastructure/syntax/format.js';
import { ruleClauseId } from '../ids.js';
import { ruleReading } from '../model.js';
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
            expect(rule.rule.clauses[0]?.reading).toBeTruthy();
            expect(rule.rule.participants[0]).toMatchObject({ aggregate: 'Ordering.PurchaseOrder' });
        }
        const semantic = semanticIROf(result);
        expect(semantic.declarations.filter((d) => d.kind === 'rule')).toHaveLength(count);
        expect(
            semantic.expressions.filter((e) => declared.some((rule) => rule.rule.clauses.some((clause) => ruleClauseId(rule.id, clause.form) === e.root))),
        ).toHaveLength(count);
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
            rule: { clauses: [{ reading: '注文 is 取消済み and 引当 is 出庫済み cannot coexist for the same 注文' }] },
        });
        const same = await inspect(wrap('never (i is Paid && j is Issued)', `${participants}, j: Invoice by order`));
        expect(same.diagnostics).toEqual([]);
        expect(same.model!.elements.find((e) => e.kind === 'rule')).toMatchObject({
            rule: { clauses: [{ reading: 'i is 支払済み and j is 発行済み cannot coexist for the same 注文' }] },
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
            rule: { clauses: [{ reading: `once settled: 注文 is 請求免除済み ${word} i is 支払済み ${word} j is 無効` }] },
        });
    });

    test('swapped forms keep the generated reading and give no polarity warning', async () => {
        const wrong = wrap('settled (o is Cancelled && i is Paid)', participants, '"取消済みの注文に支払済みの請求書はない"');
        const result = await inspect(wrong);
        expect(codes(result)).toEqual([]);
        expect(result.model?.elements.find((e) => e.kind === 'rule')).toMatchObject({
            label: '取消済みの注文に支払済みの請求書はない',
            rule: { clauses: [{ reading: 'once settled: 注文 is 取消済み and 請求書 is 支払済み' }] },
        });
        expect(codes(await inspect(wrap('never (!(o is Cancelled) || i is Voided | Refunded)')))).toEqual([['M049', 'error']]);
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
        const clause = decl.clauses[0]!;
        if (clause.form === 'allow') throw new Error('Expected a never clause');
        const step = clause.body.k === 'binary' ? clause.body.right : clause.body;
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
        const clause = rule.clauses[0]!;
        if (clause.form === 'allow') throw new Error('Expected a never clause');
        expect(evaluate(clause.body, new Map([['i', { before: { kind: 'Standard', state: 'Paid' } }]]))).toBe(false);
        expect(evaluate(clause.body, new Map([['i', { before: { kind: 'Preview', state: 'Voided' } }]]))).toBeUndefined();
        const mixed = await inspect(wrap('never (i is Preview | Paid)'), kindModel);
        expect(codes(mixed)).toContainEqual(['M042', 'error']);
    });
});

describe('allow and reaction commands', () => {
    const allow = 'allow o.cancel while i is Paid';
    const settled = 'settled (!(o is Cancelled) || i is Paid)';

    test('builds both clauses, gives them separate readings and formats each on its own line', async () => {
        const source = wrap(`${allow} ${settled}`);
        const result = await inspect(source);
        expect(codes(result)).toEqual([]);
        const rule = result.model!.elements.find((item) => item.kind === 'rule')!;
        expect(rule.rule.clauses.map(({ form }) => form)).toEqual(['allow', 'settled']);
        expect(ruleReading(rule.rule)).toBe('allow: cancel is accepted while 請求書 is 支払済み\nonce settled: not (注文 is 取消済み) or 請求書 is 支払済み');
        expect(formatDomain(source)).toContain(`\n    ${allow}\n    ${settled}\n`);
        const declaration = result.sourceModel!.elements.find((item) => item.kind === 'rule')!;
        expect(declaration.clauses[0]).toMatchObject({ form: 'allow', participant: 'o', command: { target: { id: 'Ordering.PurchaseOrder:cancel' } } });
        expect(semanticIROf(result).expressions.map(({ root }) => root)).toEqual(expect.arrayContaining(['Billing.R#allow', 'Billing.R#settled']));
    });

    test.each([
        ['unknown participant', 'allow x.cancel while i is Paid', 'must name a rule participant'],
        ['command on another participant', 'allow o.pay while i is Paid', "must name a command of 'PurchaseOrder'"],
        ['create command', 'allow i.issue while o is Placed', "cannot name create command 'issue' because it has no source state"],
        ['state entry in a guard', 'allow o.cancel while i becomes Paid', 'cannot contain a step atom'],
        ['field change in a guard', 'allow o.cancel while i.order changes', 'cannot contain a step atom'],
        ['only mover state', 'allow o.cancel while o is Placed', 'must read a participant other than the mover'],
        ['only mover field', 'allow o.cancel while o.invoiceWaived', 'must read a participant other than the mover'],
        ['constant guard', 'allow o.cancel while (i is Paid || !(i is Paid))', 'always true'],
        ['empty clauses', '', 'Write one never, settled, or allow clause'],
        ['allow precedes never', `${allow}\nnever (i is Paid)`, 'Write one never, settled, or allow clause'],
        ['allow follows settled', `${settled}\n${allow}`, 'Write one never, settled, or allow clause'],
        ['duplicate allow', `${allow}\n${allow}`, 'Write one never, settled, or allow clause'],
        ['three clauses', `${allow}\n${settled}\n${settled}`, 'Write one never, settled, or allow clause'],
    ])('M045 rejects %s', async (_case, body, detail) => {
        const result = await inspect(wrap(body));
        expect(codes(result)).toEqual([['M045', 'error']]);
        expect(result.diagnostics[0]?.message).toContain(detail);
    });

    test('accepts contextual names and checks that reaction commands have a policy', async () => {
        const base = core
            .replace(
                'command pay() Issued -> Paid',
                `allow: Bool
    while: Bool
    reaction: Bool
    command while() Issued -> Paid
    reaction command pay() Issued -> Paid`,
            )
            .replace(
                'create command issue(id: InvoiceId, order: Ordering.OrderId) -> Issued changes id = id, order = order',
                'reaction create command issue(id: InvoiceId, order: Ordering.OrderId) -> Issued changes id = id, order = order, reaction = false, allow = false, while = false',
            )
            .replace('command void', 'reaction command void');
        const result = await inspect(wrap('allow i.while while o.invoiceWaived'), base);
        expect(codes(result)).toEqual([
            ['M048', 'error'],
            ['M048', 'error'],
        ]);
        expect(result.diagnostics.map(({ message }) => message)).toEqual([
            "Reaction command 'Invoice.issue' must be targeted by a policy.",
            "Reaction command 'Invoice.pay' must be targeted by a policy.",
        ]);
        const aggregate = result.model!.elements.find((item) => item.kind === 'aggregate' && item.name === 'Invoice');
        if (aggregate?.kind !== 'aggregate') throw new Error('Expected Invoice');
        expect(aggregate.fields.map(({ name }) => name)).toEqual(expect.arrayContaining(['reaction', 'allow', 'while']));
        expect(aggregate.commands.map(({ name, reaction, factory }) => ({ name, reaction, factory }))).toEqual(
            expect.arrayContaining([
                { name: 'void', reaction: true, factory: false },
                { name: 'issue', reaction: true, factory: true },
                { name: 'while', reaction: false, factory: false },
            ]),
        );
    });
});

describe('static allow conflicts (N8)', () => {
    const refusal = 'never (invoice is Paid && order is Cancelled)';
    const pair = (guard: string, forbidden = refusal, binding = 'order: Ordering.PurchaseOrder, invoice: Invoice by order') =>
        wrap(`allow o.cancel while ${guard}`).replace(/} }$/, `} rule Prevent "Prevent cancellation" { for ${binding}\n${forbidden} } }`);

    test('M046 proves a state conflict with renamed participants and both readings', async () => {
        const result = await inspect(pair('i is Paid'));
        expect(codes(result)).toEqual([['M046', 'error']]);
        expect(result.diagnostics[0]?.message).toContain('cancel is accepted while 請求書 is 支払済み');
        expect(result.diagnostics[0]?.message).toContain('請求書 is 支払済み and 注文 is 取消済み cannot coexist');
    });

    test('M046 requires a source on at least one possible guard row', async () => {
        const unreachable = await inspect(wrap('allow o.cancel while (o is Cancelled && i is Paid)'));
        expect(codes(unreachable)).toEqual([['M046', 'error']]);
        expect(unreachable.diagnostics[0]?.message).toContain('cannot hold in a source state or kind');
        expect(codes(await inspect(wrap('allow i.pay while (i is Issued && o.invoiceWaived)')))).toEqual([]);
    });

    test('M046 skips an allow whose command has a model error', async () => {
        const invalid = core.replace('Placed -> Cancelled emits OrderCancelled', 'Missing -> Cancelled emits OrderCancelled');
        expect(codes(await inspect(pair('i is Paid'), invalid))).toEqual([['M006', 'error']]);
    });

    test('M046 uses decided guards and never bodies even when a subexpression is unknown', async () => {
        expect(codes(await inspect(pair('(i is Paid || o.invoiceWaived)')))).toEqual([['M046', 'error']]);
        const result = await inspect(pair('i is Paid', 'never (order is Cancelled && (invoice is Paid || order.invoiceWaived))'));
        expect(codes(result)).toEqual([['M046', 'error']]);
    });

    test('M046 aligns matching optional and required participants', async () => {
        const result = await inspect(pair('i is Paid', refusal, 'order: Ordering.PurchaseOrder, invoice: Invoice? by order'));
        expect(codes(result)).toEqual([['M046', 'error']]);
    });

    test('already forbidden states do not conflict with an allow', async () => {
        const unrelated = pair(
            'i is Paid',
            'never (a is Consumed && i is Paid)',
            'o: Ordering.PurchaseOrder, a: Stock.Allocation by order, i: Invoice by order',
        );
        expect(codes(await inspect(unrelated))).toEqual([]);
        const selfLoop = pair('i is Paid', 'never (order is Placed && invoice is Paid)').replace('allow o.cancel', 'allow o.cancelLine');
        expect(codes(await inspect(selfLoop))).toEqual([]);
    });

    test('M047 reports the undecided data term', async () => {
        const model = core.replace('invoiceWaived: Bool', 'repairApproved: Bool\n    invoiceWaived: Bool');
        const rules = pair('((i is Issued || o.invoiceWaived) && o.repairApproved)', 'never (invoice is Voided && order is Placed)').replace(
            'allow o.cancel',
            'allow i.void',
        );
        const result = await inspect(rules, model);
        expect(codes(result)).toEqual([['M047', 'warning']]);
        expect(result.diagnostics[0]?.hint).toContain('o.repairApproved');
        expect(result.diagnostics[0]?.message).toContain('Billing.Prevent');
        expect(result.diagnostics[0]?.message).not.toContain(' through ');
    });

    test('M047 treats repeated bindings of the same aggregate as unaligned', async () => {
        const result = await inspect(
            pair(
                'i is Paid',
                'never (order is Cancelled && invoice is Paid && other is Paid)',
                'order: Ordering.PurchaseOrder, invoice: Invoice by order, other: Invoice by order',
            ),
        );
        expect(codes(result)).toEqual([['M047', 'warning']]);
        expect(result.diagnostics[0]?.hint).toContain('the rules bind different participants');
    });

    test('M047 reports a refusal through a third participant', async () => {
        const result = await inspect(
            pair(
                'i is Paid',
                'never (order is Cancelled && invoice is Paid && shipment is Dispatched)',
                'order: Ordering.PurchaseOrder, shipment: Dispatch.Shipment by order, invoice: Invoice by order',
            ),
        );
        expect(codes(result)).toEqual([['M047', 'warning']]);
        expect(result.diagnostics[0]?.message).toContain("through 'shipment'");
    });

    test('M047 distinguishes partial outcomes and uses pre-state guards for step refusals', async () => {
        const multiple = core.replace('Placed -> Cancelled emits OrderCancelled', 'Placed -> Cancelled | Placed emits OrderCancelled');
        const result = await inspect(pair('i is Paid', 'never (order is Placed && invoice is Paid && order becomes Cancelled)'), multiple);
        expect(codes(result)).toEqual([['M047', 'warning']]);
        expect(result.diagnostics[0]?.hint).toContain('only some successes');
        expect(codes(await inspect(pair('i is Paid', 'never (invoice becomes Paid && order is Placed)')))).toEqual([]);
    });

    test('M047 warns when no reachable policy outcome can satisfy the accompanying settled clause', async () => {
        const body = 'settled (!(o is Cancelled) || i is Voided)';
        const unreachable = await inspect(wrap(`allow o.cancel while i is Paid\n${body}`));
        expect(codes(unreachable)).toEqual([['M047', 'warning']]);
        expect(unreachable.diagnostics[0]?.message).toContain('no policy reaction after an allowed success reaches a state satisfying the settled clause');
        const repairable = wrap(`allow o.cancel while i is Issued\n${body}`);
        expect(codes(await inspect(repairable))).toEqual([]);
        const withoutRepair = core.replace('-> Invoice.void', '-> Invoice.refund');
        expect(codes(await inspect(repairable, withoutRepair))).toEqual([['M047', 'warning']]);
    });

    test('M047 lists the unchecked never and settled clauses in one overflow warning', async () => {
        const states = Array.from({ length: 63 }, (_, i) => `state Extra${i}`).join('\n    ');
        const larger = core
            .replace('state Placed', `${states}\n    state Placed`)
            .replace('state Issued', `${states}\n    state Issued`)
            .replace('state Held', `${states}\n    state Held`);
        const rules = pair('o is Placed\nsettled (!(i is Paid) || o is Cancelled)')
            .replace('allow o.cancel', 'allow i.pay')
            .replace(
                /} }$/,
                `} rule AlsoPrevent "Second refusal" {
                    for order: Ordering.PurchaseOrder, invoice: Invoice by order
                    never (invoice is Paid && order is Placed)
                } } context Stock { rule Unrelated "Unrelated refusal" {
                    for order: Ordering.PurchaseOrder, allocation: Stock.Allocation by order, shipment: Dispatch.Shipment by order
                    never (allocation is Consumed && shipment is Dispatched)
                } }`,
            );
        const result = await inspect(rules, larger);
        const allow = result.diagnostics.filter(({ code }) => code === 'M047');
        expect(allow).toMatchObject([{ severity: 'warning' }]);
        expect(
            result.diagnostics.filter(({ code }) => code === 'M049').every(({ severity, message }) => severity === 'warning' && message.includes('Unchecked')),
        ).toBe(true);
        const message = allow[0]?.message;
        expect(message).toContain('Binding grid exceeds 4096 rows');
        expect(message).toContain('settled not checked');
        expect(message).toContain("Never 'Billing.Prevent'");
        expect(message).toContain("Never 'Billing.AlsoPrevent'");
        expect(message).not.toContain('Unrelated');
    });
});
