import { Checkout, ok } from '../model/generated/index.js';

export const customerCommands: Checkout.CustomerCommands = {
    register: Checkout.decideRegisterCustomer(({ id, email }) => ok({ Customer: { set: { id, email }, events: {} } })),
    changeEmail: Checkout.decideChangeEmailCustomer((_customer, { email }) => ok({ Customer: { set: { email }, events: {} } })),
};

export const placeOrder = Checkout.decidePlaceOrder(({ id, customer, items, amount }) => ok({ Draft: { set: { id, customer, items, amount }, events: {} } }));

export const confirmOrder = Checkout.decideConfirmOrder({
    Draft: (_order, { at }) => ok({ Confirmed: { set: { confirmedAt: at }, events: {} } }),
});
