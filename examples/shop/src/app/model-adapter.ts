// oxlint-disable typescript/no-unsafe-type-assertion -- ModelAdapter uses unknown command inputs; the generated ModelSpec validates these inputs at runtime.
import type { Sales, Timestamp } from '../../generated/domain/index.js';
import type { ModelAdapter } from 'domaintrail/testing';
import { fixedProviders } from './providers.js';
import { createShop } from './shop.js';
import type { DomainEvent } from './event-store.js';

type Order = Sales.Order;
type OrderId = Sales.Order['id'];
type OrderTransition = Sales.OrderTransition;

export interface OrderModelAdapterOptions {
    /** Test mutant: persist orders with their items dropped. */
    readonly dropItemsOnSave?: boolean;
    /** Test mutant: publish OrderPlaced when addItem is rejected. */
    readonly publishEventOnRejectedAddItem?: boolean;
    /** Test mutant: save a different confirmation timestamp than the use case returned. */
    readonly wrongConfirmedAtOnSave?: boolean;
}

/** An Order adapter that drives the shop use cases and observes its repositories and event bus. */
export function orderModelAdapter(options: OrderModelAdapterOptions = {}): ModelAdapter<Order, OrderId, OrderTransition, DomainEvent> {
    let shop: ReturnType<typeof createShop>;
    let published: DomainEvent[] = [];
    let nextCustomerId: string[] = [];
    let nextOrderId: string[] = [];
    let nextItemId: string[] = [];
    let nextTimes: Timestamp[] = [];
    let emailNumber = 0;

    const reset = async (): Promise<void> => {
        published = [];
        nextCustomerId = [];
        nextOrderId = [];
        nextItemId = [];
        nextTimes = [];
        emailNumber = 0;
        const clock = fixedProviders();
        const providers = {
            newId(kind: string): string {
                const override =
                    kind === 'customer' ? nextCustomerId.shift() : kind === 'order' ? nextOrderId.shift() : kind === 'item' ? nextItemId.shift() : undefined;
                return override ?? clock.newId(kind);
            },
            now(): Timestamp {
                return nextTimes.shift() ?? clock.now();
            },
        };
        shop = createShop(providers, {
            onEvent: ({ event }) => {
                published.push(event);
            },
        });
        if (options.dropItemsOnSave) {
            const save = shop.orders.save.bind(shop.orders);
            shop.orders.save = async (aggregate, expected, at) => save({ ...aggregate, items: [] }, expected, at);
        }
        if (options.wrongConfirmedAtOnSave) {
            const save = shop.orders.save.bind(shop.orders);
            shop.orders.save = async (aggregate, expected, at) =>
                save('confirmedAt' in aggregate ? { ...aggregate, confirmedAt: 'wrong-confirmation-time' as Timestamp } : aggregate, expected, at);
        }
        if (options.publishEventOnRejectedAddItem) {
            const addItem = shop.app.addItem.bind(shop.app);
            shop.app.addItem = async (id, input, cause) => {
                const result = await addItem(id, input, cause);
                if (!result.ok) {
                    await shop.events.record([{ type: 'Sales.OrderPlaced', orderId: id }], { correlationId: 'model-adapter-mutant' });
                }
                return result;
            };
        }
    };

    const successful = (aggregate: Order, events: readonly DomainEvent[]): OrderTransition['result'] => {
        const eventMap: Record<string, DomainEvent> = {};
        for (const event of events) {
            if (Object.hasOwn(eventMap, event.type)) {
                throw new Error(`Order model adapter cannot represent multiple events of type ${event.type} in one result`);
            }
            eventMap[event.type] = event;
        }
        return { ok: true, value: { [aggregate.state]: { aggregate, events: eventMap } } } as OrderTransition['result'];
    };
    const rejected = async (error: unknown, command: string, id?: OrderId): Promise<OrderTransition['result']> => {
        if (error && typeof error === 'object' && 'type' in error && error.type === 'NotAllowed') {
            const state = id === undefined ? undefined : (await shop.orders.load(id))?.aggregate.state;
            return {
                ok: false,
                error: { type: 'CommandUnavailable', aggregate: 'Sales.Order', command, state },
            } as OrderTransition['result'];
        }
        return { ok: false, error } as OrderTransition['result'];
    };

    return {
        reset,
        async execute(command, params, id) {
            let start = published.length;
            let result: { readonly ok: boolean; readonly value?: Order; readonly error?: unknown };
            switch (command) {
                case 'place': {
                    const input = params as Sales.PlaceOrderParams;
                    const customer = await shop.customers.load(input.customer);
                    if (!customer) {
                        const setupEventIndex = published.length;
                        nextCustomerId.push(input.customer);
                        const registered = await shop.app.registerCustomer('MBT Customer', `mbt-${++emailNumber}@example.com`);
                        if (!registered.ok) return await rejected(registered.error, command, id);
                        // Customer registration only supplies the Order use case's foreign key; it is fixture setup.
                        published.splice(setupEventIndex);
                    }
                    nextOrderId.push(input.id);
                    start = published.length;
                    result = await shop.app.placeOrder(input.customer);
                    break;
                }
                case 'addItem': {
                    const input = params as Sales.AddItemOrderParams;
                    nextItemId.push(input.item.id);
                    result = await shop.app.addItem(id!, {
                        sku: input.item.sku,
                        quantity: input.item.quantity,
                        unitPrice: { amount: String(input.item.unitPrice.amount), currency: input.item.unitPrice.currency },
                    });
                    break;
                }
                case 'confirm': {
                    const input = params as Sales.ConfirmOrderParams;
                    nextTimes.push(input.at);
                    result = await shop.app.confirmOrder(id!);
                    break;
                }
                case 'cancel': {
                    const input = params as Sales.CancelOrderParams;
                    result = await shop.app.cancelOrder(id!, input.reason);
                    break;
                }
                case 'changeNote': {
                    const input = params as Sales.ChangeNoteOrderParams;
                    result = await shop.app.changeNote(id!, input.note);
                    break;
                }
                default:
                    throw new Error(`Unknown Order model command: ${command}`);
            }
            if (!result.ok) return await rejected(result.error, command, id);
            return successful(result.value!, published.slice(start));
        },
        async snapshot(id) {
            return (await shop.orders.load(id))?.aggregate;
        },
        async drainEvents() {
            const events: readonly DomainEvent[] = published;
            published = [];
            return events;
        },
    };
}
