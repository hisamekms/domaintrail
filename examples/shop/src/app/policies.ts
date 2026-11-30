// Reactions across contexts: when an event of one context is published, a use case of another runs. The model states
// the rule in billing/context.dt as `policy BillConfirmedOrder when Sales.OrderConfirmed -> Invoice.issue by order`.
// The generated `Billing.BillConfirmedOrderPolicy` gives the handler type from the event to the command input.
// The binding declares that the new invoice's order comes from the event. This handler passes the order ID
// explicitly. The in-process bus runs the command right
// after the event. A batch or queue could deliver it too. Billing's policies are `required` in
// domaintrail.jsonc, so `Billing.BillingPolicyHandlers` must list every one, and the contract tests run them.
// The new request carries the event's correlation ID and names the event as its cause.
import type { Billing, Sales, Timestamp } from '../../generated/domain/index.js';
import { orderTotal } from '../domain/order-total.js';
import type { Cause, InMemoryEventStore, Stored } from './event-store.js';
import type { InvoiceRepository } from './repositories.js';
import type { UseCases } from './use-cases.js';

const causedBy = (s: Stored<unknown>): Cause => ({ correlationId: s.meta.correlationId, causationId: s.meta.eventId });

/** What Billing's handlers read and make: the order to bill, and the new invoice's ID. */
export interface PolicyDeps {
    readonly loadOrder: (id: Sales.OrderId) => Promise<Sales.Order | undefined>;
    readonly correlations: Billing.BillingCorrelations;
    readonly newInvoiceId: () => Billing.InvoiceId;
}

/**
 * The handlers of Billing's policies. They read and make what they need through `deps`, so that the application and the
 * contract tests (src/contract.test.ts) wire them differently. A handler that cannot compute the input rejects.
 */
export function billingPolicies({ loadOrder, newInvoiceId, correlations }: PolicyDeps): Billing.BillingPolicyHandlers {
    return {
        VoidCancelledInvoice: async (event) => {
            const [invoice] = await correlations.invoicesByOrder(event.orderId);
            if (!invoice) throw new Error(`no invoice for ${event.orderId}`);
            return { invoice };
        },
        // a confirmed order is billed for its total
        BillConfirmedOrder: async (event) => {
            const order = await loadOrder(event.orderId);
            // The event implies Confirmed; this narrows the state for its fields, not command availability.
            if (order?.state !== 'Confirmed') throw new Error(`order ${event.orderId} is ${order ? order.state : 'not found'}, not Confirmed`);
            return { id: newInvoiceId(), order: order.id, billedAmount: orderTotal(order) };
        },
    };
}

export interface RefundRequest {
    readonly order: Sales.OrderId;
    /** The order's invoice, if one was issued, with its state at the time of the request. */
    readonly invoice?: Pick<Billing.Invoice, 'id' | 'state'>;
    readonly requestedAt: Timestamp;
}

/** A delivery seam for a queue, including the deterministic queue used in the scenario tests. */
export type PolicyDelivery = (
    policy: keyof Billing.BillingPolicyHandlers,
    occurrence: Stored<Sales.OrderCancelled | Sales.OrderConfirmed>,
    deliver: () => Promise<void>,
) => void | Promise<void>;

/** Subscribes the policies to the events they react to; returns the refund requests collected. */
export function registerPolicies(
    events: InMemoryEventStore,
    invoices: InvoiceRepository,
    app: UseCases,
    billing: Billing.BillingPolicyHandlers,
    log: (line: string) => void,
    dispatch: PolicyDelivery = (_policy, _occurrence, deliver) => deliver(),
): { readonly refundRequests: readonly RefundRequest[] } {
    const refundRequests: RefundRequest[] = [];

    events.on('Sales.OrderConfirmed', (s) =>
        dispatch('BillConfirmedOrder', s, async () => {
            let input: Billing.IssueInvoiceInput;
            try {
                input = await billing.BillConfirmedOrder(s.event);
            } catch (e) {
                log(`policy BillConfirmedOrder: no invoice for ${s.event.orderId}: ${e instanceof Error ? e.message : String(e)}`);
                return;
            }
            const r = await app.issueInvoice(input, causedBy(s));
            if (r.ok)
                log(
                    `policy BillConfirmedOrder: issued ${r.value.id} for ${s.event.orderId}: ${r.value.billedAmount.amount} ${r.value.billedAmount.currency} (caused by ${s.meta.eventId})`,
                );
            else log(`policy BillConfirmedOrder: could not issue an invoice for ${s.event.orderId}: ${r.error.type}`);
        }),
    );

    events.on('Sales.OrderCancelled', (s) =>
        dispatch('VoidCancelledInvoice', s, async () => {
            const found = await invoices.find((invoice) => invoice.order === s.event.orderId);
            if (!found) return;
            const input = await billing.VoidCancelledInvoice(s.event);
            await app.voidInvoice(input.invoice, causedBy(s));
        }),
    );

    // Not a policy of the DSL: a policy names the command it runs, and Billing has no refund command yet. So the request
    // is only recorded for a person to handle. Adding the command (and then the policy) to the DSL is the way to
    // automate it, not inventing behaviour here.
    events.on('Sales.RefundRequested', async (s) => {
        const invoice = (await invoices.find((i) => i.order === s.event.orderId))?.aggregate;
        refundRequests.push({ order: s.event.orderId, ...(invoice && { invoice: { id: invoice.id, state: invoice.state } }), requestedAt: s.meta.recordedAt });
        log(
            `policy: refund requested for ${s.event.orderId} (${invoice ? `${invoice.id}, ${invoice.state}` : 'no invoice'}), recorded for manual handling (caused by ${s.meta.eventId})`,
        );
    });

    return { refundRequests };
}
