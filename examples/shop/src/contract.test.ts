// The contract tests generated from the model, registered with bun:test: every context, every aggregate's commands,
// every domain primitive's constructor and Billing's policies (required in domaintrail.jsonc). Run `dt generate ts`
// first (the config's `generate.ts.tests` writes them), then `bun test` in this directory.
import { parseDecimal, timestampOf, type Billing as BillingTypes, type Sales as SalesTypes } from '../generated/domain/index.js';
import { Billing, Common, Sales, register } from '../generated/domain/tests/index.js';
import { billingPolicies } from './app/policies.js';
import { customerCommands } from './domain/customer-commands.js';
import { invoiceCommands } from './domain/invoice-commands.js';
import { orderCommands } from './domain/order-commands.js';
import { makeAmount, makeCustomerId, makeEmailAddress, makeInvoiceId, makeOrderId, makeOrderItemId, makeQuantity, makeSku } from './domain/primitives.js';

register(
    Sales.contract({
        make: { Quantity: makeQuantity, Sku: makeSku, CustomerId: makeCustomerId, OrderId: makeOrderId, OrderItemId: makeOrderItemId },
        Order: orderCommands,
        Customer: customerCommands,
    }),
);
const ok = <T>(r: { ok: true; value: T } | { ok: false }): T => {
    if (!r.ok) throw new Error('invalid example');
    return r.value;
};

// The policy cases feed Billing's handlers generated `OrderConfirmed` events, so the order a handler reads comes from
// here: a confirmed order with that ID. The tests run the handlers with whatever they are wired to.
const confirmed = (id: SalesTypes.OrderId): SalesTypes.ConfirmedOrder => ({
    state: 'Confirmed',
    id,
    customer: ok(makeCustomerId('5f0c3a2e-8d41-4b7a-9e6f-1c2d3e4f5a6b')),
    items: [
        {
            id: ok(makeOrderItemId('0b9d7c6e-2f13-4a85-b1c4-7e8f9a0b1c2d')),
            sku: ok(makeSku('ABC-0001')),
            quantity: ok(makeQuantity(3)),
            unitPrice: { amount: ok(makeAmount(parseDecimal('12.50')!)), currency: 'USD' },
        },
    ],
    confirmedAt: timestampOf(new Date('2026-10-24T09:00:00Z')),
});
let invoices = 0;
const invoiceId = (): string => `00000000-0000-4000-8000-${String(++invoices).padStart(12, '0')}`;
const correlations: BillingTypes.BillingCorrelations = {
    invoicesByOrder: async (id) => [ok(makeInvoiceId(id))],
};
const policies = billingPolicies({ correlations, loadOrder: async (id) => confirmed(id), newInvoiceId: () => ok(makeInvoiceId(invoiceId())) });

register(Billing.contract({ make: { InvoiceId: makeInvoiceId }, Invoice: invoiceCommands, policies, correlations }));
register(Common.contract({ make: { EmailAddress: makeEmailAddress, Amount: makeAmount } }));
