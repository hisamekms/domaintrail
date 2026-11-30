// Wires the application: repositories, the event store with its bus, the use cases and the policies.
import type { Billing, Sales } from '../../generated/domain/index.js';
import { idOf, makeInvoiceId } from '../domain/primitives.js';
import { InMemoryEventStore, type Subscriber } from './event-store.js';
import { billingPolicies, registerPolicies, type PolicyDelivery } from './policies.js';
import type { Providers } from './providers.js';
import { InMemoryRepository } from './repositories.js';
import { useCases, type CommandObservation } from './use-cases.js';

/** `onEvent` sees every event before the policies react to it (for a log in event order). */
export function createShop(
    providers: Providers,
    {
        log = () => {},
        onEvent,
        observe,
        dispatch,
    }: {
        log?: (line: string) => void;
        onEvent?: Subscriber;
        observe?: (event: CommandObservation) => Promise<void>;
        dispatch?: PolicyDelivery;
    } = {},
) {
    const deps = {
        customers: new InMemoryRepository<Sales.CustomerId, Sales.Customer>(),
        orders: new InMemoryRepository<Sales.OrderId, Sales.Order>(),
        invoices: new InMemoryRepository<Billing.InvoiceId, Billing.Invoice>(),
        events: new InMemoryEventStore(providers),
        providers,
        ...(observe && { observe }),
    };
    if (onEvent) deps.events.subscribe(onEvent);
    const app = useCases(deps);
    const correlations: Billing.BillingCorrelations = {
        invoicesByOrder: async (id) => (await deps.invoices.findAll((invoice) => invoice.order === id)).map(({ aggregate }) => aggregate.id),
    };
    const billing = billingPolicies({
        correlations,
        loadOrder: async (id) => (await deps.orders.load(id))?.aggregate,
        newInvoiceId: () => idOf(makeInvoiceId(providers.newId('invoice'))),
    });
    const policies = registerPolicies(deps.events, deps.invoices, app, billing, log, dispatch);
    return { ...deps, app, policies, correlations };
}
