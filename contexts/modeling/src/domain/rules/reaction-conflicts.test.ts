import { describe, expect, test } from 'bun:test';
import { analyzeDomain } from '../../application/analyze.js';

const model = `context Sales {
  id OrderId: UUID
  id InvoiceId: UUID
  aggregate Order {
    id: OrderId
    state Open
    state Cancelled
    initial Open
    command cancel() Open -> Cancelled emits OrderCancelled
  }
  event OrderCancelled { references orderId: OrderId -> Order from emitter }
  aggregate Invoice {
    id: InvoiceId
    references order: OrderId -> Order unique
    state Issued
    state Paid
    state Refunded
    initial Issued
    command pay() Issued -> Paid
    reaction command refund() Paid -> Refunded
  }
  policy RefundOnCancel when OrderCancelled -> Invoice.refund
}`;

const body = 'o is Cancelled && i is Paid';
const insert = (source: string, declaration: string) => source.replace(/}\s*$/, `\n${declaration}\n}`);
const rule = (condition = body, name = 'NoCancelledPaid', binding = 'o: Order, i: Invoice by order') =>
    `rule ${name} "Refund eligibility" {
        for ${binding}
        never (${condition})
    }`;
const inspect = async (source: string, clause = rule()) => {
    const { diagnostics } = await analyzeDomain([{ path: 'model.dt', text: clause ? insert(source, clause) : source }]);
    expect(diagnostics.filter(({ code, severity }) => severity === 'error' && code !== 'M049')).toEqual([]);
    return diagnostics.filter(({ code }) => code === 'M049');
};

describe('M049 policy delivery', () => {
    test('selects the alternative of a grouped rule case at a reachable state', async () => {
        const grouped = rule('o is Cancelled && match (i) { Refunded | Paid => true, Issued => false }');
        expect(await inspect(model, grouped)).toMatchObject([{ severity: 'error', message: expect.stringContaining('Order.cancel while Invoice is Paid') }]);
    });

    test('reports the measured cancellation/refund conflict with a witness and policy location', async () => {
        const [diagnostic] = await inspect(model);
        expect(diagnostic).toMatchObject({
            severity: 'error',
            elementId: 'Sales.NoCancelledPaid',
            related: { file: 'model.dt', message: "Policy 'Sales.RefundOnCancel'" },
        });
        for (const text of ['cannot deliver', 'Witness without the rules', 'Order.cancel', 'OrderCancelled', 'Invoice.refund', 'NoCancelledPaid'])
            expect(diagnostic?.message).toContain(text);
        expect(diagnostic?.message).toContain('Order.cancel while Invoice is Paid');
        expect(diagnostic?.message).toContain('Invoice.pay while Order is Cancelled');
        expect(diagnostic?.hint).toContain('Should running cancel on Order still lead to running refund on Invoice? What outcome should the model require?');
        expect(diagnostic?.hint).toContain('Never weaken or remove a rule or edit a policy just to clear this message.');
    });

    test.each([
        ['cancel, then pay, then deliver the queued refund', model, rule('i is Paid && o becomes Cancelled')],
        [
            'a reopening can make payment and delivery legal',
            model.replace('    command cancel()', '    command reopen() Cancelled -> Open\n    command cancel()'),
            rule(),
        ],
        [
            'the policy was intentionally removed',
            model.replace('  policy RefundOnCancel when OrderCancelled -> Invoice.refund', '').replace('reaction command refund', 'command refund'),
            rule(),
        ],
        ['an event has no modeled emitter', model.replace(' emits OrderCancelled', ''), rule()],
        ['a legacy lifecycle has no initial', model.replace('    initial Open\n', ''), rule()],
    ])('%s produces no M049', async (_name, source, clause) => {
        expect(await inspect(source, clause)).toEqual([]);
    });

    test('an unreachable refund source produces M028 without a policy delivery conflict', async () => {
        const source = model.replace('refund() Paid -> Refunded', 'refund() Refunded -> Refunded');
        const { diagnostics } = await analyzeDomain([{ path: 'model.dt', text: insert(source, rule()) }]);
        expect(diagnostics).toMatchObject([{ code: 'M028', severity: 'error', elementId: 'Sales.Invoice:refund' }]);
    });

    test('tracks emissions by outcome and checks every emitter', async () => {
        const outcomes = model.replace('initial Open', 'initial Open\n    state Staged\n    initial Staged').replace(
            'command cancel() Open -> Cancelled emits OrderCancelled',
            `command cancel() {
          outcome stops: Staged -> Cancelled
          outcome reissues: Open -> Open emits OrderCancelled
        }`,
        );
        expect(await inspect(outcomes)).toEqual([]);
        const secondEmitter = model.replace('    command cancel()', '    command announce() Open -> Open emits OrderCancelled\n    command cancel()');
        expect(await inspect(secondEmitter)).toEqual([]);
        const secondBlocked = secondEmitter.replace('announce() Open -> Open', 'announce() Open -> Cancelled');
        expect(await inspect(secondBlocked)).toMatchObject([{ severity: 'error' }]);
    });

    test('starts kinds with creation commands and no initial state from absence', async () => {
        const source = model.replace(
            /    initial Issued[\s\S]*?\n  }/,
            `    reaction command refund() { outcome refunded: Paid -> Refunded }
    kind Standard {
      note: String
      create command issue(id: InvoiceId, order: OrderId, note: String) {
        outcome issued: -> Issued changes id = id, order = order, note = note
      }
      command pay() { outcome paid: Issued -> Paid }
    }
    kind Prepaid {
      code: String
      create command prepay(id: InvoiceId, order: OrderId, code: String) {
        outcome prepaid: -> Paid changes id = id, order = order, code = code
      }
    }
  }`,
        );
        expect(await inspect(source)).toMatchObject([{ severity: 'error', message: expect.stringContaining('Invoice.prepay.prepaid (absent → Paid)') }]);
        expect(await inspect(source, rule('i is Paid && o becomes Cancelled'))).toEqual([]);
    });

    test('omits externally sourced policies from diagnostics and delivery review', async () => {
        const analysis = await analyzeDomain([{ path: 'model.dt', text: insert(model, rule()) }], {
            reviewPolicyDeliveries: true,
            externalEventOrigins: async () => new Set(['Sales.OrderCancelled']),
        });
        expect(analysis.diagnostics).toEqual([]);
        expect(analysis.policyDeliveries).toEqual([]);
    });

    test('does not seed a cycle of reaction-only commands', async () => {
        const cycle = model
            .replace('command cancel()', 'reaction command cancel()')
            .replace('refund() Paid -> Refunded', 'refund() Paid -> Refunded emits Refunded')
            .replace(
                '  policy RefundOnCancel',
                `  event Refunded { references orderId: OrderId -> Order from emitter.order }
  policy CancelOnRefund when Refunded -> Order.cancel
  policy RefundOnCancel`,
            );
        expect(await inspect(cycle)).toEqual([]);
        const seeded = cycle
            .replace('    reaction command cancel()', '    command start() Open -> Open emits Refunded\n    reaction command cancel()')
            .replace('from emitter.order', 'from emitter');
        // Mixed root and reference emitters infer their own source key.
        expect(await inspect(seeded)).toMatchObject([{ severity: 'error' }]);
    });

    test('checks a required create binding but leaves zero matches for an unrelated required join', async () => {
        const approval = insert(
            model,
            `id ApprovalId: UUID
          aggregate Approval {
            id: ApprovalId
            references order: OrderId -> Order unique
            state Pending
            state Released
            initial Pending
          }`,
        );
        const required = 'o: Order, i: Invoice by order, a: Approval by order';
        expect(await inspect(approval, rule('i becomes Refunded && !(a is Released)', 'RequireApproval', required))).toEqual([]);
        const sourceCreate = model
            .replace(
                'command cancel() Open -> Cancelled emits OrderCancelled',
                'create command cancel(id: OrderId) -> Cancelled changes id = id emits OrderCancelled',
            )
            .replace(
                '    command pay()',
                '    create command issue(id: InvoiceId, order: OrderId) -> Issued changes id = id, order = order\n    command pay()',
            );
        const optional = 'o: Order, i: Invoice? by order';
        expect(await inspect(sourceCreate, rule('o becomes Cancelled && !(i is Refunded)', 'NoCreation', optional))).toMatchObject([{ severity: 'error' }]);
        const targetCreate = model
            .replace(
                'reaction command refund() Paid -> Refunded',
                'reaction create command refund(id: InvoiceId, order: OrderId) -> Refunded changes id = id, order = order',
            )
            .replace('-> Invoice.refund', '-> Invoice.refund by order');
        expect(await inspect(targetCreate, rule('o is Cancelled && i becomes Refunded'))).toMatchObject([{ severity: 'error' }]);
    });

    test('downgrades application routing, a non-unique join and mismatched endpoint fields', async () => {
        const application = model.replace('-> Invoice.refund', '-> Invoice.refund by application');
        expect(await inspect(application)).toMatchObject([{ severity: 'warning', message: expect.stringContaining('chosen by the application') }]);
        const many = model.replace(' -> Order unique', ' -> Order').replace('-> Invoice.refund', '-> Invoice.refund by order all');
        expect(await inspect(many)).toMatchObject([{ severity: 'warning', message: expect.stringContaining('non-unique join') }]);
        const secondKey = model
            .replace('    references order:', '    references sibling: OrderId -> Order unique\n    references order:')
            .replace('-> Invoice.refund', '-> Invoice.refund by sibling');
        expect(await inspect(secondKey)).toMatchObject([{ severity: 'warning', message: expect.stringContaining('same binding') }]);
    });

    test('matches the emitter reference to a target routed by its own identity', async () => {
        const reversed = model
            .replace('command cancel() Open -> Cancelled emits OrderCancelled', 'reaction command cancel() Open -> Cancelled')
            .replace('references orderId: OrderId -> Order from emitter', 'references orderId: OrderId -> Order from emitter.order')
            .replace('command pay() Issued -> Paid', 'command pay() Issued -> Paid emits OrderCancelled')
            .replace('reaction command refund', 'command refund')
            .replace('-> Invoice.refund', '-> Order.cancel');
        expect(await inspect(reversed)).toEqual([]);
        const withoutRefund = reversed.replace('    command refund() Paid -> Refunded\n', '');
        expect(await inspect(withoutRefund)).toMatchObject([{ severity: 'error', message: expect.stringContaining('Invoice.pay') }]);
    });

    test('allows for a surviving delivery when the shared root may be absent', async () => {
        const source = model
            .replace('    command cancel() Open -> Cancelled emits OrderCancelled', '    command cancel() Open -> Cancelled')
            .replace('references orderId: OrderId -> Order from emitter', 'references orderId: OrderId -> Order from emitter.order')
            .replace(
                '  policy RefundOnCancel',
                `
              id AuthorizationId: UUID
              aggregate Authorization {
                id: AuthorizationId
                references order: OrderId -> Order unique
                state Pending
                state Approved
                initial Pending
                command approve() Pending -> Approved emits OrderCancelled
              }
              policy RefundOnCancel`,
            );
        const binding = 'o: Order, i: Invoice by order, a: Authorization by order';
        expect(await inspect(source, rule('a is Approved && i is Paid', 'NoPaidApproval', binding))).toMatchObject([
            { severity: 'warning', message: expect.stringContaining('the routed root record may be absent') },
        ]);
    });

    test.each([
        ['cancel', 'Open -> Cancelled'],
        ['refund', 'Paid -> Refunded'],
    ])('stays silent when a requirement on %s leaves an unrefused path', async (command, states) => {
        const source = model
            .replace(`${command}() ${states}`, `${command}(ok: Bool) ${states} requires Allowed { ok } else Refused`)
            .replace('  id InvoiceId: UUID', '  id InvoiceId: UUID\n  error Refused {}');
        const clause = rule('i is Paid && o becomes Cancelled');
        expect(await inspect(source, clause)).toEqual([]);
        const analysis = await analyzeDomain([{ path: 'model.dt', text: insert(source, clause) }], { reviewPolicyDeliveries: true });
        expect(analysis.policyDeliveries[0]?.lost.size).toBeGreaterThan(0);
    });

    test('stays silent when a constrained primitive leaves an unrefused path', async () => {
        const source = model
            .replace('  id InvoiceId: UUID', '  id InvoiceId: UUID\n  primitive Qty: Int { value >= 1 }')
            .replace('    id: OrderId', '    id: OrderId\n    qty: Qty');
        expect(await inspect(source, rule('i is Paid && o becomes Cancelled'))).toEqual([]);
    });

    test('stays silent on the Y1 waiver policy with an invoiceWaived assignment', async () => {
        const trial = (await Bun.file(new URL('./fixtures/trial-aggregates.dt', import.meta.url)).text())
            .replace(
                '    command cancelLine()',
                '    command waiveInvoice() Placed -> Placed changes invoiceWaived = true emits InvoiceWaived\n    command cancelLine()',
            )
            .replace('  event OrderCancelled', '  event InvoiceWaived { references orderId: OrderId -> PurchaseOrder from emitter }\n  event OrderCancelled')
            .replace('  policy VoidInvoice', '  policy VoidOnWaiver when Ordering.InvoiceWaived -> Invoice.void\n  policy VoidInvoice');
        const y1 = await Bun.file(new URL('./fixtures/y1-rules.dt', import.meta.url)).text();
        expect(await inspect(`${trial}\n${y1}`, '')).toEqual([]);
    });

    test('reports proof gaps only when each path has a rule obstacle', async () => {
        const requirements = model
            .replace('command pay() Issued -> Paid', 'command pay(ok: Bool) Issued -> Paid requires Allowed { ok } else Refused')
            .replace('  id InvoiceId: UUID', '  id InvoiceId: UUID\n  error Refused {}');
        expect(await inspect(requirements, rule('i is Paid && o becomes Cancelled'))).toEqual([]);
        expect(await inspect(requirements)).toMatchObject([{ severity: 'warning', message: expect.stringContaining("requirement 'Allowed'") }]);
        const incompatible = model
            .replace('    id: InvoiceId', '    id: InvoiceId\n    paidOut: Bool')
            .replace('pay() Issued -> Paid', 'pay() Issued -> Paid requires Unsettled { !paidOut } else Refused')
            .replace('refund() Paid -> Refunded', 'refund() Paid -> Refunded requires Settled { paidOut } else Refused')
            .replace('  id InvoiceId: UUID', '  id InvoiceId: UUID\n  error Refused');
        expect(await inspect(incompatible)).toMatchObject([{ severity: 'warning', message: expect.stringContaining("requirement 'Unsettled'") }]);
        const writes = model
            .replace('    id: InvoiceId', '    id: InvoiceId\n    refunded: Bool')
            .replace('refund() Paid -> Refunded', 'refund() Paid -> Refunded changes refunded');
        expect(await inspect(writes, rule('o is Cancelled && i.refunded changes'))).toMatchObject([
            { severity: 'warning', message: expect.stringContaining('i.refunded changes') },
        ]);
        const data = model.replace('    id: OrderId', '    id: OrderId\n    waived: Bool');
        expect(await inspect(data, rule('o is Cancelled && i is Paid && o.waived'))).toEqual([]);
    });

    test('attributes both rules when either one alone would leave a surviving order', async () => {
        const before = rule('i is Paid && o becomes Cancelled', 'CancelBeforePay');
        const after = rule('o is Cancelled && i becomes Paid', 'PayBeforeCancel');
        expect(await inspect(model, before)).toEqual([]);
        expect(await inspect(model, after)).toEqual([]);
        const [diagnostic] = await inspect(model, `${before}\n${after}`);
        expect(diagnostic?.severity).toBe('error');
        expect(diagnostic?.message).toContain('Sales.CancelBeforePay');
        expect(diagnostic?.message).toContain('Sales.PayBeforeCancel');
    });

    test('attributes redundant blockers and excludes an unrelated rule', async () => {
        const source = model
            .replace('    state Issued', '    state Voided\n    state Issued')
            .replace('    command pay()', '    command void() Issued -> Voided\n    command pay()');
        const [diagnostic] = await inspect(source, [rule(), rule(body, 'AlsoNoCancelledPaid'), rule('o is Cancelled && i is Voided', 'NoVoided')].join('\n'));
        expect(diagnostic?.severity).toBe('error');
        expect(diagnostic?.message).toContain('Sales.NoCancelledPaid');
        expect(diagnostic?.message).toContain('Sales.AlsoNoCancelledPaid');
        expect(diagnostic?.message).not.toContain('Sales.NoVoided');
    });

    test('reports an unchecked grid without requiring an allow rule or witness', async () => {
        const states = Array.from({ length: 8 }, (_, i) => `state S${i}\ninitial S${i}`).join('\n');
        const extras = Array.from(
            { length: 4 },
            (_, i) => `id Extra${i}Id: UUID
          aggregate Extra${i} {
            id: Extra${i}Id
            references order: OrderId -> Order unique
            ${states}
          }`,
        ).join('\n');
        const bindings = Array.from({ length: 4 }, (_, i) => `x${i}: Extra${i} by order`).join(', ');
        const guards = Array.from({ length: 4 }, (_, i) => `x${i} is S0`).join(' && ');
        expect(await inspect(insert(model, extras), rule(`${body} && ${guards}`, 'Large', `o: Order, i: Invoice by order, ${bindings}`))).toMatchObject([
            { severity: 'warning', message: expect.stringContaining('Unchecked: binding grid exceeds 4096 rows') },
        ]);
    });
});
