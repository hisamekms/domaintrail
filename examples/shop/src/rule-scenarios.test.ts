import { rejects } from 'node:assert/strict';
import { expect, test } from 'bun:test';
import type { Billing as BillingTypes, Sales } from '../generated/domain/index.js';
import { Billing, register } from '../generated/domain/tests/index.js';
import { cases, type RuleObservation, type RuleReaction } from 'domaintrail/testing';
import type { Stored, DomainEvent } from './app/event-store.js';
import { fixedProviders } from './app/providers.js';
import { createShop } from './app/shop.js';
import type { AppError } from './app/use-cases.js';
import { idOf, makeInvoiceId, makeOrderId } from './domain/primitives.js';

const orderId = (id: string) => idOf(makeOrderId(id));
const invoiceId = (id: string) => idOf(makeInvoiceId(id));

type Mutation = 'no-op with ID' | 'no-op without ID' | 'NotAllowed' | 'VersionConflict' | 'NotFound' | 'relabelled RuleRefused';

const adapter = (afterReplay?: (shop: ReturnType<typeof createShop>, order: Sales.OrderId) => Promise<void>, mutation?: Mutation): Billing.ScenarioAdapter => ({
    async open(_request, observe) {
        const held = new Set<string>();
        const pending = new Map<string, RuleReaction[]>();
        const deliveries = new Map<string, () => Promise<void>>();
        const delivered = new Set<string>();
        const inFlight = new Map<string, number>();
        const published: Stored<DomainEvent>[] = [];
        const shop = createShop(fixedProviders(), {
            observe,
            onEvent: (event) => {
                published.push(event);
            },
            dispatch: (policy, occurrence, deliver) => {
                const family = occurrence.event.orderId;
                if (!held.has(family)) return deliver();
                const reaction = { id: occurrence.meta.eventId, policy: `Billing.${policy}`, origin: occurrence.meta.correlationId };
                pending.set(family, [...(pending.get(family) ?? []), reaction]);
                deliveries.set(reaction.id, deliver);
            },
        });
        if (mutation === 'NotAllowed' || mutation === 'VersionConflict' || mutation === 'NotFound' || mutation === 'relabelled RuleRefused') {
            shop.app.voidInvoice = async (id, cause) => {
                const invoice = await shop.invoices.load(id);
                if (!invoice || !cause) throw new Error('Expected a correlated void attempt');
                const error =
                    mutation === 'relabelled RuleRefused'
                        ? ({
                              type: 'RuleRefused',
                              rule: 'Billing.CancelOrPay',
                              clause: 'never',
                              command: 'Billing.Invoice.void',
                              root: invoice.aggregate.order,
                          } as const)
                        : mutation === 'NotAllowed'
                          ? ({ type: 'NotAllowed', command: 'void', state: invoice.aggregate.state } as const)
                          : mutation === 'NotFound'
                            ? ({ type: 'NotFound', aggregate: 'Invoice', id } as const)
                            : ({ type: 'VersionConflict', id, expected: invoice.meta.version, actual: invoice.meta.version + 1 } as const);
                await observe({
                    at: 'refusedAttempt',
                    command: 'Billing.Invoice:void',
                    aggregate: 'Billing.Invoice',
                    family: invoice.aggregate.order,
                    id,
                    attempt: cause.causationId ?? cause.correlationId,
                    reason: mutation === 'NotFound' || mutation === 'VersionConflict' ? { kind: 'technical', reason: mutation } : { kind: 'domain', error },
                });
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the relabelled error deliberately violates voidInvoice's contract
                return { ok: false as const, error: error as AppError };
            };
        }

        const customer = await shop.app.registerCustomer('Test Customer', 'scenario@example.com');
        if (!customer.ok) throw new Error(customer.error.type);
        const seed = async (): Promise<{ order: Sales.OrderId; invoice: BillingTypes.InvoiceId }> => {
            const placed = await shop.app.placeOrder(customer.value.id);
            if (!placed.ok) throw new Error(placed.error.type);
            const id = placed.value.id;
            const item = await shop.app.addItem(id, { sku: 'ABC-0001', quantity: 1, unitPrice: { amount: '12.50', currency: 'USD' } });
            if (!item.ok) throw new Error(item.error.type);
            const confirmed = await shop.app.confirmOrder(id);
            if (!confirmed.ok) throw new Error(confirmed.error.type);
            const invoices = await shop.correlations.invoicesByOrder(id);
            if (invoices.length !== 1) throw new Error('Expected one open invoice for the scenario');
            return { order: id, invoice: invoices[0]! };
        };
        const primary = await seed();
        const other = await seed();
        const targets = new Map([
            [String(primary.order), primary],
            [String(other.order), other],
        ]);
        const split: NonNullable<Awaited<ReturnType<Billing.ScenarioAdapter['open']>>['split']> = async ({ command, id, attempt }) => {
            const cause = { correlationId: attempt };
            const finish =
                command === 'Sales.Order:cancel'
                    ? await shop.app.prepareCancelOrder(orderId(id), 'Requested', cause)
                    : await shop.app.preparePayInvoice(invoiceId(id), cause);
            return {
                async commit() {
                    const result = await finish();
                    return result.ok ? { ok: true, outcome: result.value.state } : result;
                },
            };
        };
        return {
            family: primary.order,
            unrelated: other.order,
            target(command, family) {
                const binding = targets.get(family);
                if (!binding) throw new Error(`Unknown family ${family}`);
                return command === 'Sales.Order:cancel' ? binding.order : binding.invoice;
            },
            async run(call) {
                const { command, id, attempt } = call;
                const cause = { correlationId: attempt };
                const result =
                    command === 'Sales.Order:cancel'
                        ? await shop.app.cancelOrder(orderId(id), 'Requested', cause)
                        : await shop.app.payInvoice(invoiceId(id), cause);
                return result.ok ? { ok: true, outcome: result.value.state } : result;
            },
            split,
            hold: (family) => {
                held.add(family);
            },
            work: (family) => ({ pending: pending.get(family) ?? [], inFlight: inFlight.get(family) ?? 0 }),
            async deliver(family, reaction) {
                const deliver = deliveries.get(reaction.id);
                if (!deliver) throw new Error(`Unknown delivery ${reaction.id}`);
                pending.set(
                    family,
                    (pending.get(family) ?? []).filter(({ id }) => id !== reaction.id),
                );
                if (reaction.policy === 'Billing.VoidCancelledInvoice' && (mutation === 'no-op with ID' || mutation === 'no-op without ID')) {
                    const result = { kind: 'noop', id: targets.get(family)!.invoice, reason: 'ignored cancellation' } as const;
                    if (mutation === 'no-op without ID') Reflect.deleteProperty(result, 'id');
                    return result;
                }
                inFlight.set(family, (inFlight.get(family) ?? 0) + 1);
                try {
                    await deliver();
                    if (delivered.has(reaction.id)) await afterReplay?.(shop, orderId(family));
                    delivered.add(reaction.id);
                } finally {
                    inFlight.set(family, (inFlight.get(family) ?? 1) - 1);
                }
            },
            async read(aggregate, id) {
                return aggregate === 'Sales.Order' ? (await shop.orders.load(orderId(id)))?.aggregate : (await shop.invoices.load(invoiceId(id)))?.aggregate;
            },
            matches(aggregate, reference, family) {
                if (aggregate !== 'Billing.Invoice' || reference !== 'order') throw new Error(`Unknown correlation ${aggregate}.${reference}`);
                return shop.correlations.invoicesByOrder(orderId(family));
            },
            async snapshot(family) {
                const id = orderId(family);
                return {
                    order: await shop.orders.load(id),
                    invoices: await shop.invoices.findAll((invoice) => invoice.order === id),
                    events: published.filter(({ event }) => ('orderId' in event && event.orderId === id) || ('order' in event && event.order === id)),
                    refunds: shop.policies.refundRequests.filter(({ order }) => order === id),
                };
            },
        };
    },
});

register(Billing.scenarios(adapter()));

test('explains the expected post-drain refusal after cancellation voids the invoice', async () => {
    const entry = cases(Billing.scenarios(adapter())).find(
        ({ name }) => name.includes('Sales.Order:cancel then Billing.Invoice:pay') && name.endsWith(' > post-drain'),
    );
    if (!entry) throw new Error('Expected a post-drain cancellation scenario');
    await entry.run();
    expect(entry.unsupportedReason?.()).toStartWith('refused for CommandUnavailable');
    expect(entry.unsupportedReason?.()).toContain('This refusal is expected after modeled policy delivery. No adapter change is needed.');
    expect(entry.unsupportedReason?.()).not.toContain('Use ScenarioAdapter.open');
});

test.each([
    ['no-op with ID', /expected a commit of Billing\.Invoice:void/],
    ['no-op without ID', /reported a no-op without a target ID/],
    ['NotAllowed', /expected a commit of Billing\.Invoice:void/],
    ['VersionConflict', /expected a commit of Billing\.Invoice:void/],
    ['NotFound', /expected a commit of Billing\.Invoice:void/],
    ['relabelled RuleRefused', /refused in the name of .* which does not apply here/],
] as const)('rejects a dropped cancellation reaction (%s)', async (mutation, diagnostic) => {
    const entry = cases(Billing.scenarios(adapter(undefined, mutation))).find(
        ({ name }) => name.includes('Sales.Order:cancel then Billing.Invoice:pay') && name.endsWith(' > first alone'),
    );
    if (!entry) throw new Error('Expected a first-alone cancellation scenario');
    await rejects(async () => entry.run(), diagnostic);
});

test('replaying cancellation witnesses that the already voided invoice refuses a second void', async () => {
    const shopAdapter = adapter();
    const observations: RuleObservation[] = [];
    const suite = Billing.scenarios({
        open: (request, observe) =>
            shopAdapter.open(request, async (event) => {
                observations.push(event);
                await observe(event);
            }),
    });
    const entry = cases(suite).find(({ name }) => name.endsWith(' > duplicate delivery'));
    if (!entry) throw new Error('Expected a duplicate-delivery scenario');
    await entry.run();
    const voids = observations.filter(({ command }) => command === 'Billing.Invoice:void');
    const commit = voids.find(({ at }) => at === 'commit');
    expect(commit).toBeDefined();
    expect(voids).toContainEqual(expect.objectContaining({ at: 'refusedAttempt', attempt: commit!.attempt, id: commit!.id }));
});

const replay = async (effect: NonNullable<Parameters<typeof adapter>[0]>, diagnostic: RegExp) => {
    const entry = cases(Billing.scenarios(adapter(effect))).find(({ name }) => name.endsWith(' > duplicate delivery'));
    if (!entry) throw new Error('Expected a duplicate-delivery scenario');
    await rejects(async () => entry.run(), diagnostic);
};

test('replaying cancellation must not issue another invoice', async () => {
    await replay(async (shop, order) => {
        const original = await shop.invoices.find((invoice) => invoice.order === order);
        if (!original) throw new Error('Expected the original invoice');
        await shop.app.issueInvoice({ id: invoiceId(shop.providers.newId('invoice')), order, billedAmount: original.aggregate.billedAmount });
    }, /replaying Billing\.VoidCancelledInvoice delivery .* changed family|violates correlation cardinality/);
});

test('replaying cancellation must not record another refund event', async () => {
    await replay(async (shop, orderId) => {
        await shop.events.record([{ type: 'Sales.RefundRequested', orderId }], { correlationId: 'duplicate-refund' });
    }, /replaying Billing\.VoidCancelledInvoice delivery .* changed family/);
});
