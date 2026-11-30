// The commands of Billing.Invoice. `pay` accepts only an open invoice (`Open -> Paid`): paying a paid invoice is not a
// decision of the domain but a call the application must not make, so it is rejected there, before the command.
// The billed amount is computed by the caller (see order-total.ts): `issue` records it as given.
import { Billing, ok } from '../../generated/domain/index.js';

export const invoiceCommands: Billing.InvoiceCommands = {
    issue: Billing.decideIssueInvoice(({ id, order, billedAmount }) => ok({ Open: { set: { id, order, billedAmount }, events: {} } })),

    void: Billing.decideVoidInvoice({ Open: () => ok({ Voided: { set: {}, events: {} } }) }),

    pay: Billing.decidePayInvoice({
        Open: (invoice, { paidAt }) =>
            ok({
                Paid: {
                    set: { paidAt },
                    events: { 'Billing.InvoicePaid': { type: 'Billing.InvoicePaid', invoiceId: invoice.id, order: invoice.order, paidAt } },
                },
            }),
    }),
};
