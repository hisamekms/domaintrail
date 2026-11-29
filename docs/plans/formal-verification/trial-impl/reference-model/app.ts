import type { CreditService, InventoryService, Repository } from '../ports';
import { parseDecimal, parseTimestamp, type Timestamp } from '../model/generated/_runtime.js';
type Result<T> = { ok: true; value: T } | { ok: false; reason: string };
type Dependencies = { repository: Repository; credit: CreditService; inventory: InventoryService; clock: { now(): Date } };
import { Checkout } from '../model/generated/index.js';
import { confirmOrder as confirm, customerCommands, placeOrder } from './handlers.js';
import { makeAvailableEmail } from './verifications.js';

function customerId(value: string): Checkout.CustomerId {
    return Checkout.makeCustomerId(value);
}
function orderId(value: string): Checkout.OrderId {
    return Checkout.makeOrderId(value);
}
function timestamp(value: Date): Timestamp {
    const parsed = parseTimestamp(value.toISOString());
    if (!parsed) throw new Error('Clock returned an invalid timestamp');
    return parsed;
}

async function availableEmail(d: Dependencies, email: string, except: string | undefined): Promise<Result<Checkout.AvailableEmail>> {
    const made = Checkout.makeEmailAddress(email);
    const verified = await makeAvailableEmail(d.repository)(made, except === undefined ? undefined : customerId(except));
    if (!verified.ok) return { ok: false, reason: 'email-in-use' };
    return { ok: true, value: verified.value };
}

export async function registerCustomer(d: Dependencies, input: { id: string; email: string }): Promise<Result<{ id: string; email: string }>> {
    const email = await availableEmail(d, input.email, undefined);
    if (!email.ok) return email;
    const result = customerCommands.register({ id: customerId(input.id), email: email.value });
    if (!result.ok) return { ok: false, reason: 'registration-rejected' };
    const customer = { id: input.id, email: result.value.Customer.aggregate.email };
    await d.repository.saveCustomer(customer);
    return { ok: true, value: customer };
}

export async function changeEmail(d: Dependencies, input: { customerId: string; email: string }): Promise<Result<{ id: string; email: string }>> {
    const existing = await d.repository.findCustomerById(input.customerId);
    if (!existing) return { ok: false, reason: 'customer-not-found' };
    if (existing.email === input.email) return { ok: true, value: existing };
    const email = await availableEmail(d, input.email, input.customerId);
    if (!email.ok) return email;
    const currentEmail = Checkout.makeEmailAddress(existing.email);
    const result = customerCommands.changeEmail({ id: customerId(existing.id), email: currentEmail }, { email: email.value });
    if (!result.ok) return { ok: false, reason: 'email-change-rejected' };
    const customer = { id: existing.id, email: result.value.Customer.aggregate.email };
    await d.repository.saveCustomer(customer);
    return { ok: true, value: customer };
}

export async function confirmOrder(d: Dependencies, input: { orderId: string }): Promise<Result<{ orderId: string; confirmed: true }>> {
    const existing = await d.repository.findOrderById(input.orderId);
    if (!existing) return { ok: false, reason: 'order-not-found' };
    if (existing.confirmed) return { ok: false, reason: 'order-already-confirmed' };

    const amount = parseDecimal(String(existing.amount));
    if (amount === undefined) return { ok: false, reason: 'order-invalid' };
    const placed = placeOrder({
        id: orderId(existing.id),
        customer: customerId(existing.customerId),
        items: existing.items,
        amount,
    });
    if (!placed.ok) return { ok: false, reason: 'order-invalid' };
    const order = placed.value.Draft.aggregate;
    if (!(await d.inventory.hasStock(order.items))) return { ok: false, reason: 'insufficient-stock' };

    const at = timestamp(d.clock.now());
    let approval: Checkout.CreditApproval | undefined;
    if (Checkout.checkConfirmOrderRequires(order, { at, stockAvailable: true }) === 'properApproval') {
        const credit = await d.credit.requestApproval(existing.customerId, existing.amount);
        if (credit.kind !== 'approved') return { ok: false, reason: 'credit-refused' };
        approval = {
            customer: customerId(credit.customerId),
            amount: parseDecimal(String(credit.amount))!,
            approvalId: credit.approvalId,
        };
    }

    const decided = confirm(order, { at, stockAvailable: true, approval });
    if (!decided.ok) return { ok: false, reason: decided.error.type };
    const updated = { ...existing, confirmed: true };
    await d.repository.saveOrder(updated);
    return { ok: true, value: { orderId: existing.id, confirmed: true } };
}
