import type { Clock, CreditService, InventoryService, Repository } from '../ports';
import * as domain from './domain';

type Dependencies = { repository: Repository; credit: CreditService; inventory: InventoryService; clock: Clock };
type Result<T> = { ok: true; value: T } | { ok: false; reason: string };
export async function registerCustomer(d: Dependencies, x: { id: string; email: string }): Promise<Result<{ id: string; email: string }>> {
    if (await d.repository.findCustomerByEmail(x.email)) return { ok: false, reason: 'email-in-use' };
    const r = domain.register(x);
    if (!r.ok) return r;
    await d.repository.saveCustomer(r.value);
    return r;
}
export async function changeEmail(d: Dependencies, x: { customerId: string; email: string }): Promise<Result<{ id: string; email: string }>> {
    const c = await d.repository.findCustomerById(x.customerId);
    if (!c) return { ok: false, reason: 'customer-not-found' };
    if (c.email === x.email) return { ok: true, value: c };
    const owner = await d.repository.findCustomerByEmail(x.email);
    if (owner && owner.id !== c.id) return { ok: false, reason: 'email-in-use' };
    const r = domain.changeEmail(c, x.email);
    if (!r.ok) return r;
    await d.repository.saveCustomer(r.value);
    return r;
}
export async function confirmOrder(d: Dependencies, x: { orderId: string }): Promise<Result<{ orderId: string; confirmed: true }>> {
    const o = await d.repository.findOrderById(x.orderId);
    if (!o) return { ok: false, reason: 'order-not-found' };
    if (o.confirmed) return { ok: false, reason: 'order-already-confirmed' };
    if (!(await d.inventory.hasStock(o.items))) return { ok: false, reason: 'insufficient-stock' };
    if (domain.requiresCredit(o)) {
        const c = await d.credit.requestApproval(o.customerId, o.amount);
        if (c.kind !== 'approved') return { ok: false, reason: 'credit-refused' };
        if (c.customerId !== o.customerId) return { ok: false, reason: 'credit-customer-mismatch' };
        if (c.amount < o.amount) return { ok: false, reason: 'credit-amount-insufficient' };
    }
    await d.repository.saveOrder(domain.confirm(o));
    return { ok: true, value: { orderId: o.id, confirmed: true } };
}
