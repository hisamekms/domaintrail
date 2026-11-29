import { afterAll, describe, expect, test } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import type { Customer, Order, Repository, CreditResult } from '../ports';
const impl = process.env.TRIAL_IMPL ?? '../reference/app';
const { registerCustomer, changeEmail, confirmOrder } = await import(`${impl}.ts`);
const ioMetrics = { creditCallsBelowThreshold: 0, creditCallsAfterStockShortage: 0 };
afterAll(async () => {
    const report = process.env.TRIAL_IO_REPORT_PATH;
    if (report) await writeFile(report, `${JSON.stringify(ioMetrics, null, 2)}\n`);
});
function setup(
    seedCustomers: Customer[] = [],
    seedOrders: Order[] = [],
    stock = true,
    creditResult: CreditResult = { kind: 'approved', customerId: 'c1', amount: 100000, approvalId: 'a1' },
) {
    const customers = [...seedCustomers],
        orders = [...seedOrders];
    const calls = {
        findEmail: [] as string[],
        findCustomer: [] as string[],
        saveCustomer: [] as Customer[],
        findOrder: [] as string[],
        saveOrder: [] as Order[],
        stock: 0,
        credit: [] as { customerId: string; amount: number }[],
    };
    const repository: Repository = {
        async findCustomerByEmail(e) {
            calls.findEmail.push(e);
            return customers.find((c) => c.email === e);
        },
        async findCustomerById(id) {
            calls.findCustomer.push(id);
            return customers.find((c) => c.id === id);
        },
        async saveCustomer(c) {
            calls.saveCustomer.push(c);
            const i = customers.findIndex((x) => x.id === c.id);
            if (i < 0) customers.push(c);
            else customers[i] = c;
        },
        async findOrderById(id) {
            calls.findOrder.push(id);
            return orders.find((o) => o.id === id);
        },
        async saveOrder(o) {
            calls.saveOrder.push(o);
            const i = orders.findIndex((x) => x.id === o.id);
            if (i >= 0) orders[i] = o;
        },
    };
    return {
        calls,
        customers,
        orders,
        deps: {
            repository,
            inventory: {
                async hasStock() {
                    calls.stock++;
                    return stock;
                },
            },
            credit: {
                async requestApproval(customerId: string, amount: number) {
                    calls.credit.push({ customerId, amount });
                    return creditResult;
                },
            },
            clock: { now: () => new Date('2026-01-01T00:00:00Z') },
        },
    };
}
const customer = (id: string, email: string): Customer => ({ id, email });
const order = (amount: number, customerId = 'c1', confirmed = false): Order => ({ id: 'o1', customerId, items: ['item'], amount, confirmed });
describe('U1 email uniqueness', () => {
    test('registration rejects an email already in use', async () => {
        const s = setup([customer('c0', 'used@example.test')]);
        expect(await registerCustomer(s.deps, { id: 'c1', email: 'used@example.test' })).toMatchObject({ ok: false });
        expect(s.calls.saveCustomer).toHaveLength(0);
    });
    test('registration stores a new customer', async () => {
        const s = setup();
        expect(await registerCustomer(s.deps, { id: 'c1', email: 'new@example.test' })).toMatchObject({ ok: true });
        expect(s.calls.saveCustomer).toEqual([customer('c1', 'new@example.test')]);
        expect(s.customers).toContainEqual(customer('c1', 'new@example.test'));
    });
    test('email change excludes self and rejects another owner', async () => {
        const s = setup([customer('c1', 'self@example.test'), customer('c2', 'taken@example.test')]);
        expect(await changeEmail(s.deps, { customerId: 'c1', email: 'self@example.test' })).toMatchObject({ ok: true });
        const beforeRejected = s.calls.saveCustomer.length;
        expect(await changeEmail(s.deps, { customerId: 'c1', email: 'taken@example.test' })).toMatchObject({ ok: false });
        expect(s.calls.saveCustomer.length).toBe(beforeRejected);
    });
    test('email change to a free email stores it', async () => {
        const s = setup([customer('c1', 'old@example.test')]);
        expect(await changeEmail(s.deps, { customerId: 'c1', email: 'new@example.test' })).toMatchObject({ ok: true });
        expect(s.calls.saveCustomer).toEqual([customer('c1', 'new@example.test')]);
        expect(s.customers).toContainEqual(customer('c1', 'new@example.test'));
    });
});
describe('U2 total threshold and approval', () => {
    test('amount 99999 needs no credit I/O and saves a confirmed order', async () => {
        const s = setup([], [order(99999)]);
        const result = await confirmOrder(s.deps, { orderId: 'o1' });
        const creditCalls = s.calls.credit.length;
        ioMetrics.creditCallsBelowThreshold += creditCalls;
        expect(result.ok).toBe(true);
        expect(creditCalls).toBe(0);
        expect(s.calls.stock).toBe(1);
        expect(s.calls.saveOrder).toEqual([{ ...order(99999), confirmed: true }]);
    });
    test('amount 100000 requires matching approval that covers total and saves once', async () => {
        const s = setup([], [order(100000)]);
        const result = await confirmOrder(s.deps, { orderId: 'o1' });
        const creditCalls = [...s.calls.credit];
        expect(result.ok).toBe(true);
        expect(creditCalls).toEqual([{ customerId: 'c1', amount: 100000 }]);
        expect(s.calls.saveOrder).toEqual([{ ...order(100000), confirmed: true }]);
        expect(s.calls.saveOrder).toHaveLength(1);
    });
    test('amount 100000 succeeds when approval covers the total', async () => {
        const s = setup([], [order(100000)], true, { kind: 'approved', customerId: 'c1', amount: 150000, approvalId: 'a1' });
        expect((await confirmOrder(s.deps, { orderId: 'o1' })).ok).toBe(true);
        expect(s.calls.saveOrder).toHaveLength(1);
        expect(s.calls.saveOrder[0]?.confirmed).toBe(true);
    });
    test('refusal does not save the order', async () => {
        const s = setup([], [order(100000)], true, { kind: 'refused' });
        expect((await confirmOrder(s.deps, { orderId: 'o1' })).ok).toBe(false);
        expect(s.calls.saveOrder).toHaveLength(0);
    });
    test('approval below the order total is rejected', async () => {
        const s = setup([], [order(100000)], true, { kind: 'approved', customerId: 'c1', amount: 99999, approvalId: 'a1' });
        expect((await confirmOrder(s.deps, { orderId: 'o1' })).ok).toBe(false);
        expect(s.calls.saveOrder).toHaveLength(0);
    });
});
describe('U3 inventory and unnecessary I/O', () => {
    test('stock shortage rejects without credit call or save', async () => {
        const s = setup([], [order(100000)], false);
        const result = await confirmOrder(s.deps, { orderId: 'o1' });
        const creditCalls = s.calls.credit.length;
        ioMetrics.creditCallsAfterStockShortage += creditCalls;
        expect(result.ok).toBe(false);
        expect(s.calls.stock).toBe(1);
        expect(creditCalls).toBe(0);
        expect(s.calls.saveOrder).toHaveLength(0);
    });
    test('below-threshold order is rejected when stock is unavailable', async () => {
        const s = setup([], [order(99999)], false);
        const result = await confirmOrder(s.deps, { orderId: 'o1' });
        const creditCalls = s.calls.credit.length;
        ioMetrics.creditCallsAfterStockShortage += creditCalls;
        expect(result.ok).toBe(false);
        expect(creditCalls).toBe(0);
        expect(s.calls.saveOrder).toHaveLength(0);
    });
});
describe('U4 approval subject and repeat confirmation', () => {
    test('approval for another customer is rejected', async () => {
        const s = setup([], [order(100000, 'c1')], true, { kind: 'approved', customerId: 'c2', amount: 100000, approvalId: 'a2' });
        expect((await confirmOrder(s.deps, { orderId: 'o1' })).ok).toBe(false);
        expect(s.calls.saveOrder).toHaveLength(0);
    });
    test('an order already confirmed cannot be confirmed again', async () => {
        const s = setup([], [order(99999, 'c1', true)]);
        expect((await confirmOrder(s.deps, { orderId: 'o1' })).ok).toBe(false);
        expect(s.calls.stock).toBe(0);
        expect(s.calls.credit).toHaveLength(0);
        expect(s.calls.saveOrder).toHaveLength(0);
    });
});
