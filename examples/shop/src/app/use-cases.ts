// The use cases: the application around the pure commands. Each one turns raw input into domain values (with the
// `make…` constructors, and the factories of verified types for the checks beyond the aggregate), loads the aggregate, rejects a state the command does not accept, calls the command with the
// IDs and the time from the providers, and on success saves the aggregate and records its events. A domain error is
// returned as it is, typed by the command's contract; nothing is saved and no event is recorded.
import type { RuleObservation } from 'domaintrail/testing';
import { Billing, Sales, eventList, err, ok, outcome, parseDecimal, type Common, type Result } from '../../generated/domain/index.js';
import { customerCommands } from '../domain/customer-commands.js';
import { invoiceCommands } from '../domain/invoice-commands.js';
import { orderCommands } from '../domain/order-commands.js';
import { idOf, makeAmount, makeCustomerId, makeEmailAddress, makeOrderId, makeOrderItemId, makeQuantity, makeSku } from '../domain/primitives.js';
import type { Cause, DomainEvent, InMemoryEventStore } from './event-store.js';
import type { Providers } from './providers.js';
import type { CustomerRepository, InvoiceRepository, OrderRepository, Repository, VersionConflict, Versioned } from './repositories.js';
import { verifications } from './verifications.js';

export interface Deps {
    readonly customers: CustomerRepository;
    readonly orders: OrderRepository;
    readonly invoices: InvoiceRepository;
    readonly events: InMemoryEventStore;
    readonly providers: Providers;
    readonly observe?: (event: CommandObservation) => Promise<void>;
}

interface CommandTarget {
    readonly command: string;
    readonly aggregate: string;
    readonly family: Sales.OrderId;
    readonly id: string;
}

export type CommandObservation = RuleObservation & { readonly family: Sales.OrderId };

export interface NotFound {
    readonly type: 'NotFound';
    readonly aggregate: 'Customer' | 'Order' | 'Invoice';
    readonly id: string;
}

/**
 * The aggregate is in a state the command does not accept (`confirm` of a cancelled order, `pay` of a paid invoice).
 * The contracts make this the caller's check: a command's parameter is typed by its source states, so the domain has no
 * error for it.
 */
export interface NotAllowed {
    readonly type: 'NotAllowed';
    readonly command: string;
    readonly state: string;
}

export interface NotADecimal {
    readonly type: 'NotADecimal';
    readonly value: string;
}

/** Errors reported by the application around the command decision. */
export type AppError = NotFound | NotAllowed | VersionConflict | OrderPaymentRefusal | ScenarioUnavailable;

type ScenarioUnavailable = Sales.CancelOrderUnavailable | Billing.PayInvoiceUnavailable | Billing.VoidInvoiceUnavailable;

type OrderPaymentRefusal = Sales.CancelOrderRuleRefusal | Billing.PayInvoiceRuleRefusal;

/** An order item as it comes in from outside: plain values, not yet domain primitives. */
export interface ItemInput {
    readonly sku: string;
    readonly quantity: number;
    readonly unitPrice: { readonly amount: string; readonly currency: Common.Currency };
}

export type UseCases = ReturnType<typeof useCases>;

export function useCases({ customers, orders, invoices, events, providers, observe }: Deps) {
    const request = (): Cause => ({ correlationId: providers.newId('request') });
    const { makeAvailableEmail } = verifications(customers);
    const familyWrites = new Map<Sales.OrderId, Promise<void>>();

    async function withFamilyWrite<T>(family: Sales.OrderId, write: () => Promise<T>): Promise<T> {
        const previous = familyWrites.get(family);
        const { promise, resolve } = Promise.withResolvers<void>();
        familyWrites.set(family, promise);
        await previous;
        try {
            return await write();
        } finally {
            resolve();
            if (familyWrites.get(family) === promise) familyWrites.delete(family);
        }
    }

    async function load<Id extends string, A extends { readonly id: Id }>(
        repo: Repository<Id, A>,
        aggregate: NotFound['aggregate'],
        id: Id,
    ): Promise<Result<Versioned<A>, NotFound>> {
        const loaded = await repo.load(id);
        return loaded ? ok(loaded) : err({ type: 'NotFound', aggregate, id });
    }

    /** Saves the outcome of a command and records its events; `expected` is the loaded version. */
    async function commit<Id extends string, A extends { readonly id: Id }, T extends A>(
        repo: Repository<Id, A>,
        aggregate: T,
        expected: number | undefined,
        emitted: readonly DomainEvent[],
        cause: Cause,
        observation?: CommandTarget & { readonly before: unknown; readonly outcome: string },
        guard?: { readonly family: Sales.OrderId; readonly blocked: () => Promise<boolean>; readonly refusal: OrderPaymentRefusal },
    ): Promise<Result<T, VersionConflict | OrderPaymentRefusal>> {
        const persist = async () => {
            // The prepared decision can be stale. Re-read the cross-aggregate guard under the family lock.
            if (guard && observation && (await guard.blocked())) return refuse(observation, cause, guard.refusal);
            const saved = await repo.save(aggregate, expected, providers.now());
            if (!saved.ok) return observation ? refuse(observation, cause, saved.error) : saved;
            if (observation) await observe?.({ ...observation, at: 'commit', attempt: cause.causationId ?? cause.correlationId });
            return saved;
        };
        const saved = guard ? await withFamilyWrite(guard.family, persist) : await persist();
        if (!saved.ok) return saved;
        // Policies run after the family write is released and can start their own writes.
        await events.record(emitted, cause);
        return ok(aggregate);
    }

    async function refuse<E extends { readonly type: string }>(target: CommandTarget, cause: Cause, error: E, input?: unknown) {
        const reason = error.type === 'VersionConflict' ? { kind: 'technical' as const, reason: error.type } : { kind: 'domain' as const, error };
        await observe?.({ ...target, at: 'refusedAttempt', attempt: cause.causationId ?? cause.correlationId, reason, input });
        return err(error);
    }

    const notAllowed = (command: string, state: string) => err<NotAllowed>({ type: 'NotAllowed', command, state });

    async function prepareCancelOrder(
        id: Sales.OrderId,
        reason: Sales.CancelReason,
        cause = request(),
    ): Promise<() => Promise<Result<Sales.CancelledOrder, Sales.NoteRequired | AppError>>> {
        const loaded = await load(orders, 'Order', id);
        if (!loaded.ok) return async () => loaded;
        const order = loaded.value.aggregate;
        const target = { command: 'Sales.Order:cancel', aggregate: 'Sales.Order', family: id, id };
        if (!Sales.canCancelOrder(order))
            return () =>
                refuse(
                    target,
                    cause,
                    {
                        type: 'CommandUnavailable',
                        aggregate: 'Sales.Order',
                        command: 'cancel',
                        state: order.state,
                        expected: ['Draft', 'Confirmed'],
                    } satisfies Sales.CancelOrderUnavailable,
                    { reason },
                );
        const blocked = async () => (await invoices.find((invoice) => invoice.order === id && invoice.state === 'Paid')) !== undefined;
        const refusal = Sales.ruleRefused('Order.cancel', 'Billing.CancelOrPay', target.family);
        if (await blocked()) return () => refuse(target, cause, refusal, { reason });
        const r = orderCommands.cancel(order, { reason });
        if (!r.ok) return () => refuse(target, cause, r.error, { reason });
        const { aggregate, events: emitted } = outcome(r.value);
        return () =>
            commit(
                orders,
                aggregate,
                loaded.value.meta.version,
                eventList(emitted),
                cause,
                { ...target, before: order, outcome: 'Cancelled' },
                { family: target.family, blocked, refusal },
            );
    }

    async function preparePayInvoice(id: Billing.InvoiceId, cause = request()): Promise<() => Promise<Result<Billing.PaidInvoice, AppError>>> {
        const loaded = await load(invoices, 'Invoice', id);
        if (!loaded.ok) return async () => loaded;
        const invoice = loaded.value.aggregate;
        const target = { command: 'Billing.Invoice:pay', aggregate: 'Billing.Invoice', family: invoice.order, id };
        if (!Billing.canPayInvoice(invoice))
            return () =>
                refuse(target, cause, {
                    type: 'CommandUnavailable',
                    aggregate: 'Billing.Invoice',
                    command: 'pay',
                    state: invoice.state,
                    expected: ['Open'],
                } satisfies Billing.PayInvoiceUnavailable);
        const blocked = async () => (await orders.load(invoice.order))?.aggregate.state === 'Cancelled';
        const refusal = Billing.ruleRefused('Invoice.pay', 'Billing.CancelOrPay', target.family);
        if (await blocked()) return () => refuse(target, cause, refusal);
        const r = invoiceCommands.pay(invoice, { paidAt: providers.now() });
        if (!r.ok) return () => refuse(target, cause, r.error);
        const { aggregate, events: emitted } = outcome(r.value);
        return () =>
            commit(
                invoices,
                aggregate,
                loaded.value.meta.version,
                eventList(emitted),
                cause,
                { ...target, before: invoice, outcome: 'Paid' },
                { family: target.family, blocked, refusal },
            );
    }

    return {
        prepareCancelOrder,
        preparePayInvoice,

        async registerCustomer(
            name: string,
            email: string,
            cause = request(),
        ): Promise<Result<Sales.Customer, Common.InvalidEmailAddress | Sales.EmailTaken | AppError>> {
            const address = makeEmailAddress(email);
            if (!address.ok) return address;
            const available = await makeAvailableEmail(address.value, undefined); // a new customer: no one to leave out
            if (!available.ok) return available;
            const r = customerCommands.register({ id: idOf(makeCustomerId(providers.newId('customer'))), name, email: available.value });
            if (!r.ok) return r; // `never` today; kept so that an error added to the DSL is returned, not lost
            const { aggregate, events: emitted } = outcome(r.value);
            return commit(customers, aggregate, undefined, eventList(emitted), cause);
        },

        async renameCustomer(id: Sales.CustomerId, name: string, cause = request()): Promise<Result<Sales.Customer, AppError>> {
            const loaded = await load(customers, 'Customer', id);
            if (!loaded.ok) return loaded;
            const r = customerCommands.rename(loaded.value.aggregate, { name });
            if (!r.ok) return r;
            const { aggregate, events: emitted } = outcome(r.value);
            return commit(customers, aggregate, loaded.value.meta.version, eventList(emitted), cause);
        },

        async changeEmail(
            id: Sales.CustomerId,
            email: string,
            cause = request(),
        ): Promise<Result<Sales.Customer, Common.InvalidEmailAddress | Sales.EmailTaken | AppError>> {
            const address = makeEmailAddress(email);
            if (!address.ok) return address;
            const loaded = await load(customers, 'Customer', id);
            if (!loaded.ok) return loaded;
            const available = await makeAvailableEmail(address.value, id); // the customer may keep its own address
            if (!available.ok) return available;
            const r = customerCommands.changeEmail(loaded.value.aggregate, { email: available.value });
            if (!r.ok) return r;
            const { aggregate, events: emitted } = outcome(r.value);
            return commit(customers, aggregate, loaded.value.meta.version, eventList(emitted), cause);
        },

        // `references customer` is an ID only; that the customer exists is the application's check, not the command's.
        async placeOrder(customer: Sales.CustomerId, cause = request()): Promise<Result<Sales.DraftOrder, AppError>> {
            const known = await load(customers, 'Customer', customer);
            if (!known.ok) return known;
            const r = orderCommands.place({ id: idOf(makeOrderId(providers.newId('order'))), customer });
            if (!r.ok) return r;
            const { aggregate, events: emitted } = outcome(r.value);
            return commit(orders, aggregate, undefined, eventList(emitted), cause);
        },

        async addItem(
            id: Sales.OrderId,
            input: ItemInput,
            cause = request(),
        ): Promise<
            Result<
                Sales.DraftOrder,
                Sales.DuplicateSku | Sales.CurrencyMismatch | Sales.InvalidSku | Sales.InvalidQuantity | Common.InvalidAmount | NotADecimal | AppError
            >
        > {
            const sku = makeSku(input.sku);
            if (!sku.ok) return sku;
            const quantity = makeQuantity(input.quantity);
            if (!quantity.ok) return quantity;
            const decimal = parseDecimal(input.unitPrice.amount);
            if (decimal === undefined) return err({ type: 'NotADecimal', value: input.unitPrice.amount });
            const amount = makeAmount(decimal);
            if (!amount.ok) return amount;
            const loaded = await load(orders, 'Order', id);
            if (!loaded.ok) return loaded;
            const order = loaded.value.aggregate;
            if (!Sales.canAddItemOrder(order)) return notAllowed('addItem', order.state);
            const item: Sales.OrderItem = {
                id: idOf(makeOrderItemId(providers.newId('item'))),
                sku: sku.value,
                quantity: quantity.value,
                unitPrice: { amount: amount.value, currency: input.unitPrice.currency },
            };
            const r = orderCommands.addItem(order, { item });
            if (!r.ok) return r;
            const { aggregate, events: emitted } = outcome(r.value);
            return commit(orders, aggregate, loaded.value.meta.version, eventList(emitted), cause);
        },

        // The business time of the confirmation is the time of the request here; an import would pass the original one.
        async confirmOrder(id: Sales.OrderId, cause = request()): Promise<Result<Sales.ConfirmedOrder, Sales.EmptyOrder | AppError>> {
            const loaded = await load(orders, 'Order', id);
            if (!loaded.ok) return loaded;
            const order = loaded.value.aggregate;
            if (!Sales.canConfirmOrder(order)) return notAllowed('confirm', order.state);
            const r = orderCommands.confirm(order, { at: providers.now() });
            if (!r.ok) return r;
            const { aggregate, events: emitted } = outcome(r.value);
            return commit(orders, aggregate, loaded.value.meta.version, eventList(emitted), cause);
        },

        async cancelOrder(id: Sales.OrderId, reason: Sales.CancelReason, cause = request()) {
            return (await prepareCancelOrder(id, reason, cause))();
        },

        async changeNote(id: Sales.OrderId, note: string | undefined, cause = request()): Promise<Result<Sales.DraftOrder | Sales.ConfirmedOrder, AppError>> {
            const loaded = await load(orders, 'Order', id);
            if (!loaded.ok) return loaded;
            const order = loaded.value.aggregate;
            if (!Sales.canChangeNoteOrder(order)) return notAllowed('changeNote', order.state);
            const r = orderCommands.changeNote(order, { note });
            if (!r.ok) return r;
            const { aggregate, events: emitted } = outcome(r.value);
            return commit(orders, aggregate, loaded.value.meta.version, eventList(emitted), cause);
        },

        /**
         * Billing: issues an invoice. Run by the policy `BillConfirmedOrder` on `OrderConfirmed`, with the input its
         * handler computed (the generated `IssueInvoiceInput`: the new ID, the order and the amount). The input of a
         * factory is its parameters object as it is.
         */
        async issueInvoice(input: Billing.IssueInvoiceInput, cause = request()): Promise<Result<Billing.OpenInvoice, AppError>> {
            const r = invoiceCommands.issue(input);
            if (!r.ok) return r;
            const { aggregate, events: emitted } = outcome(r.value);
            return commit(invoices, aggregate, undefined, eventList(emitted), cause, {
                command: 'Billing.Invoice:issue',
                aggregate: 'Billing.Invoice',
                family: input.order,
                id: input.id,
                before: undefined,
                outcome: 'Open',
            });
        },

        async payInvoice(id: Billing.InvoiceId, cause = request()) {
            return (await preparePayInvoice(id, cause))();
        },

        async voidInvoice(id: Billing.InvoiceId, cause = request()): Promise<Result<Billing.VoidedInvoice, AppError>> {
            const loaded = await load(invoices, 'Invoice', id);
            if (!loaded.ok) return loaded;
            const invoice = loaded.value.aggregate;
            const target = { command: 'Billing.Invoice:void', aggregate: 'Billing.Invoice', family: invoice.order, id };
            if (!Billing.canVoidInvoice(invoice))
                return refuse(target, cause, {
                    type: 'CommandUnavailable',
                    aggregate: 'Billing.Invoice',
                    command: 'void',
                    state: invoice.state,
                    expected: ['Open'],
                } satisfies Billing.VoidInvoiceUnavailable);
            const r = invoiceCommands.void(invoice);
            if (!r.ok) return refuse(target, cause, r.error);
            const { aggregate, events: emitted } = outcome(r.value);
            return commit(invoices, aggregate, loaded.value.meta.version, eventList(emitted), cause, { ...target, before: invoice, outcome: 'Voided' });
        },
    };
}
