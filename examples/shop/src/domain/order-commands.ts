// The commands of Sales.Order, checked against the generated contracts.
// Run `dt -r examples/shop generate ts` first; the TypeScript compiler then verifies that every command decides
// exactly its declared outcomes: the fields it may set (`changes`, and the new fields of the target state) and its events.
// `decide` makes the aggregates: it carries over every other field and drops those the target state does not have.
// Commands are pure: the new order's ID and the confirmation time are parameters. A command takes its parameters as one
// object after the aggregate (`Sales.CancelOrderParams`). Bound constructors check requirements before these handlers.
import { Sales, ok } from '../../generated/domain/index.js';

const noteChanged = (order: Sales.Order, note: string | undefined) =>
    note === order.note ? {} : { 'Sales.NoteChanged': { type: 'Sales.NoteChanged', orderId: order.id, note } as const };

export const orderCommands: Sales.OrderCommands = {
    place: Sales.decidePlaceOrder(({ id, customer }) =>
        ok({ Draft: { set: { id, items: [], customer, note: undefined }, events: { 'Sales.OrderPlaced': { type: 'Sales.OrderPlaced', orderId: id } } } }),
    ),

    // `changes items`: the only field it sets. The bound constructor returns the first failing requirement's error.
    addItem: Sales.decideAddItemOrder({
        Draft: (order, params) => {
            const { item } = params;
            return ok({ Draft: { set: { items: [...order.items, item] }, events: {} } });
        },
    }),

    // Changes no common field: only `confirmedAt`, new in Confirmed, is set.
    confirm: Sales.decideConfirmOrder({
        Draft: (order, params) => {
            const { at } = params;
            return ok({
                Confirmed: {
                    set: { confirmedAt: at },
                    events: { 'Sales.OrderConfirmed': { type: 'Sales.OrderConfirmed', orderId: order.id, confirmedAt: at } },
                },
            });
        },
    }),

    // The events depend on the input state (`RefundRequested when Confirmed ->`); `confirmedAt` is dropped by `decide`.
    cancel: Sales.decideCancelOrder({
        Draft: (order, params) => {
            const { reason } = params;
            return ok({ Cancelled: { set: { reason }, events: { 'Sales.OrderCancelled': { type: 'Sales.OrderCancelled', orderId: order.id, reason } } } });
        },
        Confirmed: (order, params) => {
            const { reason } = params;
            return ok({
                Cancelled: {
                    set: { reason },
                    events: {
                        'Sales.OrderCancelled': { type: 'Sales.OrderCancelled', orderId: order.id, reason },
                        'Sales.RefundRequested': { type: 'Sales.RefundRequested', orderId: order.id },
                    },
                },
            });
        },
    }),

    // `changes note`, in either state; `NoteChanged?`: nothing is emitted when the note stays the same.
    changeNote: Sales.decideChangeNoteOrder({
        Draft: (order, { note }) => ok({ Draft: { set: { note }, events: noteChanged(order, note) } }),
        Confirmed: (order, { note }) => ok({ Confirmed: { set: { note }, events: noteChanged(order, note) } }),
    }),
};
