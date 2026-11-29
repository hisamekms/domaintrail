import type { Customer, Order } from '../ports';
export type CustomerResult = { ok: true; value: Customer } | { ok: false; reason: string };
export function register(customer: Customer): CustomerResult {
    return { ok: true, value: customer };
}
export function changeEmail(customer: Customer, email: string): CustomerResult {
    return { ok: true, value: { ...customer, email } };
}
export function requiresCredit(order: Order): boolean {
    return order.amount >= 100000;
}
export function confirm(order: Order): Order {
    return { ...order, confirmed: true };
}
