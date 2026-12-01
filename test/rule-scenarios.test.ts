import { rejects } from 'node:assert/strict';
import { expect, test } from 'bun:test';
import {
    cases,
    ruleScenarioSuite,
    UnsupportedRuleScope,
    type RuleInvocation,
    type RuleReaction,
    type RuleScenarioAdapter,
    type RuleScenarioItem,
} from '../testing/index.js';

const cancel = 'Sales.Order:cancel';
const dispatch = 'Dispatch.Shipment:dispatch';
const recall = 'Dispatch.Shipment:recall';
const policy = 'Dispatch.Recall';
const item = {
    id: 'item',
    findingId: 'finding',
    pathId: 'path',
    order: 'emitterFirst',
    question: 'admission',
    first: { command: cancel, outcomes: [{ outcome: 'Cancelled', from: 'Open', to: 'Cancelled' }] },
    second: { command: dispatch, outcomes: [{ outcome: 'Sent', from: 'Waiting', to: 'Sent' }] },
    policy,
    pathPolicies: [],
    pathCommands: [dispatch],
    targetCommand: recall,
    credit: { kind: 'answered', decision: 'refused' },
} satisfies RuleScenarioItem;

type Row = { id: string; state: string; order?: string };
const holds = (order: Row, shipment?: Row) => order.state !== 'Cancelled' || shipment?.state !== 'Sent';
const descriptor = {
    id: 'Dispatch.CancelOrDispatch',
    form: 'never',
    binding: {
        participants: [
            { name: 'o', aggregate: 'Sales.Order', optional: false, cardinality: 'one' },
            { name: 's', aggregate: 'Dispatch.Shipment', by: 'order', optional: true, cardinality: 'one' },
        ],
    },
    observationPoints: [{ at: 'initialization' }, { at: 'bindingCreation' }, { at: 'participantCommit' }],
    reactionSources: { [recall]: [{ state: 'Waiting' }, { state: 'Sent' }, { state: 'Recalled' }] },
    items: [item],
    holds,
} as const;

interface FixtureOptions {
    noSplit?: boolean;
    recheck?: boolean;
    settle?: boolean;
    omitRepair?: boolean;
    escape?: boolean;
    mutateOnRefusal?: boolean;
    observeRefusal?: boolean;
    create?: boolean;
    invalidInitialBinding?: boolean;
    lastOrderGuard?: boolean;
    unobservedDelivery?: boolean;
    noopDelivery?: boolean;
    reportedDelivery?: 'noop' | 'refused';
    retainPendingDelivery?: boolean;
    mutateOnDelivery?: boolean;
    siblingDelivery?: 'observed' | 'with unobserved change';
    trace?: string[];
}

function fixture(options: FixtureOptions = {}): RuleScenarioAdapter {
    return {
        open(_request, observe) {
            const orders = new Map(['primary', 'unrelated'].map((id): [string, Row] => [id, { id, state: 'Open' }]));
            const shipmentId = (family: string) => `${family}-shipment`;
            const shipments = new Map<string, Row>();
            const invoices = new Map<string, Row>();
            if (!options.create) {
                for (const family of orders.keys()) shipments.set(shipmentId(family), { id: shipmentId(family), state: 'Waiting', order: family });
            }
            if (options.invalidInitialBinding) {
                for (const family of orders.keys()) {
                    orders.set(family, { id: family, state: 'Cancelled' });
                    shipments.set(`${family}-second`, { id: `${family}-second`, state: 'Sent', order: family });
                }
            }
            const pending = new Map<string, RuleReaction[]>();
            const inFlight = new Map<string, RuleReaction>();
            const journal = new Map<string, number>();
            const events = new Map<string, string[]>();
            const seen = new Set<string>();
            const reads = options.trace;
            const cancelled = (family: string) => (options.lastOrderGuard ? [...orders.values()].at(-1) : orders.get(family))?.state === 'Cancelled';
            async function commit(call: RuleInvocation, cancelledAtRead: boolean, recheck = false) {
                const { command, family, id, attempt } = call;
                const isCancel = command === cancel;
                const aggregate = isCancel ? 'Sales.Order' : 'Dispatch.Shipment';
                const target = isCancel ? orders : shipments;
                const refused = !isCancel && !options.settle && (cancelledAtRead || (recheck && cancelled(family)));
                if (refused) {
                    const error = { type: 'Blocked' };
                    if (options.mutateOnRefusal) journal.set(family, 1);
                    if (options.observeRefusal !== false) await observe({ at: 'refusedAttempt', command, family, id, attempt, aggregate, error });
                    return { ok: false, error } as const;
                }
                const before = target.get(id);
                const outcome = isCancel ? 'Cancelled' : 'Sent';
                target.set(id, { id, state: outcome, ...(!isCancel && { order: family }) });
                await observe({ at: 'commit', command, family, id, attempt, aggregate, before, outcome });
                if (isCancel) pending.set(family, [{ id: `${attempt}-reaction`, policy, origin: attempt }]);
                return { ok: true, outcome } as const;
            }
            return {
                family: 'primary',
                unrelated: 'unrelated',
                target: (command, family) => (command === cancel ? family : shipmentId(family)),
                run: (call) => commit(call, cancelled(call.family)),
                ...(!options.noSplit && {
                    async split(call: RuleInvocation) {
                        reads?.push(`read ${call.attempt}`);
                        const wasCancelled = cancelled(call.family);
                        await Promise.resolve();
                        return {
                            commit: () => {
                                reads?.push(`commit ${call.attempt}`);
                                return commit(call, wasCancelled, options.recheck);
                            },
                        };
                    },
                }),
                hold: () => {},
                work: (family) =>
                    options.escape && pending.has(family)
                        ? { unsupportedScope: 'policy selected an external target' }
                        : { pending: pending.get(family) ?? [], inFlight: inFlight.has(family) ? 1 : 0 },
                waitForInFlight(family) {
                    reads?.push(`wait ${family}`);
                    const reaction = inFlight.get(family);
                    if (!reaction) throw new Error(`No work in flight for ${family}`);
                    inFlight.delete(family);
                    pending.set(family, [{ ...reaction, id: `${reaction.id}-compensation`, policy: 'Dispatch.Compensate' }]);
                },
                async deliver(family, reaction) {
                    reads?.push(`deliver ${reaction.id}`);
                    if (!options.retainPendingDelivery) pending.delete(family);
                    if (seen.has(reaction.id)) return;
                    seen.add(reaction.id);
                    if (options.noopDelivery) return;
                    if (options.unobservedDelivery) {
                        events.set(family, ['recalled']);
                        return;
                    }
                    const id = shipmentId(family);
                    const before = shipments.get(id);
                    if (options.omitRepair && reaction.policy !== policy) return;
                    const target = { command: recall, attempt: reaction.id, family, id, aggregate: 'Dispatch.Shipment' };
                    if (options.siblingDelivery) {
                        const invoice = { id: `${family}-invoice`, state: 'Voided', order: family };
                        invoices.set(invoice.id, invoice);
                        if (options.siblingDelivery === 'with unobserved change') {
                            const extra = { ...invoice, id: `${family}-extra-invoice` };
                            invoices.set(extra.id, extra);
                        }
                        await observe({
                            ...target,
                            command: 'Billing.Invoice:void',
                            aggregate: 'Billing.Invoice',
                            id: invoice.id,
                            at: 'commit',
                            before: undefined,
                            outcome: 'Voided',
                        });
                    }
                    if (options.mutateOnDelivery) events.set(family, ['unobserved effect']);
                    if (options.reportedDelivery === 'noop') return { kind: 'noop', id, reason: 'shipment already reconciled' } as const;
                    if (options.reportedDelivery === 'refused') {
                        await observe({ ...target, at: 'refusedAttempt', error: { type: 'Unavailable' } });
                        return;
                    }
                    if (!before) return { kind: 'noop', id, reason: 'shipment missing' } as const;
                    if (options.settle && reaction.policy === policy) inFlight.set(family, reaction);
                    const outcome = options.settle && reaction.policy === policy ? before.state : 'Recalled';
                    shipments.set(id, { ...before, state: outcome });
                    events.set(family, [...(events.get(family) ?? []), 'recalled']);
                    await observe({
                        ...target,
                        at: 'commit',
                        before,
                        outcome,
                    });
                },
                read: (aggregate, id) => (aggregate === 'Sales.Order' ? orders : shipments).get(id),
                matches: (_aggregate, _reference, family) => [...shipments.keys()].filter((id) => id.startsWith(`${family}-`)),
                snapshot: (family) =>
                    options.siblingDelivery
                        ? {
                              kind: 'byRecord',
                              records: [
                                  { aggregate: 'Sales.Order', id: family, value: orders.get(family) },
                                  ...[...shipments.values()]
                                      .filter(({ order }) => order === family)
                                      .map((row) => ({ aggregate: 'Dispatch.Shipment', id: row.id, value: row })),
                                  ...[...invoices.values()]
                                      .filter(({ order }) => order === family)
                                      .map((row) => ({ aggregate: 'Billing.Invoice', id: row.id, value: row })),
                              ],
                          }
                        : {
                              order: orders.get(family),
                              shipments: [...shipments.values()].filter(({ order }) => order === family),
                              journal: journal.get(family),
                              events: events.get(family),
                          },
            };
        },
    };
}

const scenario = (name: string, adapter: RuleScenarioAdapter, rule: Parameters<typeof ruleScenarioSuite>[0] = descriptor) => {
    const found = cases(ruleScenarioSuite(rule, adapter, [policy])).find((entry) => entry.name.endsWith(` > ${name}`));
    if (!found) throw new Error(`No scenario ${name}`);
    return found;
};

test('serial admission witnesses the refusal independently and checks that its effects are empty', async () => {
    await scenario('pre-drain', fixture()).run();
    await scenario('post-drain', fixture()).run();
    await rejects(async () => scenario('pre-drain', fixture({ observeRefusal: false })).run(), /expected an independent refused attempt/);
    await rejects(async () => scenario('pre-drain', fixture({ mutateOnRefusal: true })).run(), /refused Dispatch\.Shipment:dispatch changed family/);
});

test('duplicates the same queued occurrence, and reports a causal escape as unsupported', async () => {
    const trace: string[] = [];
    await scenario('duplicate delivery', fixture({ trace })).run();
    expect(trace.filter((entry) => entry === 'deliver first-reaction')).toEqual(['deliver first-reaction', 'deliver first-reaction']);
    await rejects(async () => scenario('pre-drain', fixture({ escape: true })).run(), /unsupported scope: policy selected an external target/);
    await rejects(async () => scenario('pre-drain', fixture({ unobservedDelivery: true })).run(), /changed without a matching participant commit/);
    await rejects(async () => scenario('pre-drain', fixture({ noopDelivery: true })).run(), /did not observe a commit or refusal of Dispatch\.Shipment:recall/);
});

test('witnesses delivery through a refusal or an explicit no-op, and requires the occurrence to leave the queue', async () => {
    const unavailable = { ...descriptor, reactionSources: { [recall]: [{ state: 'Sent' }] } };
    await scenario('pre-drain', fixture({ reportedDelivery: 'refused' }), unavailable).run();
    await scenario('duplicate delivery', fixture({ reportedDelivery: 'noop' }), unavailable).run();
    await rejects(async () => scenario('pre-drain', fixture(), unavailable).run(), /expected a refusal of Dispatch\.Shipment:recall/);
    await rejects(async () => scenario('pre-drain', fixture({ reportedDelivery: 'noop', retainPendingDelivery: true }), unavailable).run(), /remained pending/);
    await rejects(
        async () => scenario('pre-drain', fixture({ reportedDelivery: 'noop', mutateOnDelivery: true }), unavailable).run(),
        /changed without a matching participant commit/,
    );

    const guarded = { ...descriptor, reactionSources: { [recall]: [{ state: 'Waiting', requires: true }] } };
    for (const reportedDelivery of ['noop', 'refused'] as const) {
        await scenario('pre-drain', fixture({ reportedDelivery }), guarded).run();
        await scenario('pre-drain', fixture({ reportedDelivery, create: true })).run();
        await rejects(async () => scenario('pre-drain', fixture({ reportedDelivery })).run(), /expected a commit of Dispatch\.Shipment:recall/);
    }
});

test('matches sibling commits to individual records outside the rule participants', async () => {
    const unavailable = { ...descriptor, reactionSources: { [recall]: [{ state: 'Sent' }] } };
    await scenario('pre-drain', fixture({ siblingDelivery: 'observed', reportedDelivery: 'noop' }), unavailable).run();
    await rejects(
        async () => scenario('pre-drain', fixture({ siblingDelivery: 'with unobserved change', reportedDelivery: 'noop' }), unavailable).run(),
        /extra-invoice.*changed without a matching commit observation/,
    );
});

test('zero-credit items allow either admission result while keeping rule checks and positive controls', async () => {
    for (const question of ['admission', 'outcome'] as const) {
        const open = { ...descriptor, items: [{ ...item, question, credit: { kind: 'zero' } }] };
        const permitsBoth = { ...open, holds: () => true };
        const admitted = scenario('pre-drain', fixture({ settle: true }), permitsBoth);
        expect(admitted.name).toContain('admission not asserted (no rule answers it)');
        await admitted.run();
        await scenario('overlapping reads', fixture(), permitsBoth).run();
        await scenario('post-drain', fixture(), permitsBoth).run();
        await rejects(async () => scenario('pre-drain', fixture({ settle: true }), open).run(), /violated at commit of Dispatch\.Shipment:dispatch/);
        await rejects(async () => scenario('post-drain', { ...fixture({ lastOrderGuard: true }), seed: 40 }, permitsBoth).run(), /must succeed on primary/);
    }
});

test('the closure credit mapping keeps guarded expectations out of the legacy oracle', async () => {
    for (const credit of [
        { kind: 'conditionalRefusal', decision: 'refusedWhen', basis: 'stated' },
        { kind: 'conditionalRefusal', decision: 'refusedOnChange', basis: 'stated' },
        { kind: 'success', decision: 'accepted', basis: 'evaluated' },
        { kind: 'bothSucceed', decision: 'required', basis: 'stated' },
    ] as const) {
        const rule = { ...descriptor, holds: () => true, items: [{ ...item, credit }] };
        const admitted = scenario('pre-drain', fixture({ settle: true }), rule);
        expect(admitted.name).toContain('admission not asserted');
        await admitted.run();
        await scenario('pre-drain', fixture(), rule).run();
    }
    const refused = { ...descriptor, holds: () => true, items: [{ ...item, credit: { kind: 'refusal', decision: 'refused', basis: 'evaluated' } as const }] };
    await scenario('pre-drain', fixture(), refused).run();
    await rejects(async () => scenario('pre-drain', fixture({ settle: true }), refused).run(), /must be refused/);
});

test('required outcomes omit the zero-credit label', () => {
    const rule = { ...descriptor, items: [{ ...item, question: 'outcome', credit: { kind: 'answered', decision: 'required' } }] } as const;
    expect(scenario('pre-drain', fixture(), rule).name).not.toContain('admission not asserted');
});

test('requires scenarios unless the unmatched rule explicitly opts out', async () => {
    const rule = { ...descriptor, items: [] };
    await rejects(async () => scenario('no matched scenarios', fixture(), rule).run(), /rule Dispatch\.CancelOrDispatch has no matched scenarios/);
    const adapter = { ...fixture(), unmatched: { [rule.id]: { unsupported: 'no policy path' } } };
    expect(cases(ruleScenarioSuite(rule, adapter, [policy]))[0]).toMatchObject({
        skip: 'no policy path',
        name: expect.stringContaining('skipped: no policy path'),
    });
});

test('reports a skipped path without opening a scenario', () => {
    const reason = 'Dispatch.Shipment.dispatch is a reaction emitter with no delivering policy on this path.';
    const rule = { ...descriptor, items: [{ ...item, skip: reason }] };
    const adapter: RuleScenarioAdapter = {
        open: () => {
            throw new Error('skipped scenario opened');
        },
    };
    const [entry] = cases(ruleScenarioSuite(rule, adapter, [policy]));
    expect(entry).toMatchObject({ skip: reason, name: expect.stringContaining(reason) });
});

test('N1: serial schedules run the two-edge prefix in pending-delivery order', async () => {
    const prepare = 'Sales.PrepareCancellation';
    const route = 'Sales.CancelOrder';
    const prepareCommand = 'Sales.DispatchLog:prepare';
    const root = { command: dispatch, outcomes: [{ outcome: 'Sent' }] };
    const normal = fixture({ settle: true });
    for (const order of ['emitterFirst', 'pathFirst'] as const) {
        const emitterFirst = order === 'emitterFirst';
        const scenarioItem = {
            ...item,
            order,
            first: emitterFirst ? item.first : root,
            second: emitterFirst ? root : item.first,
            pathPolicies: [prepare, route],
            pathCommands: [dispatch, prepareCommand, cancel],
            emitterDelivery: { side: emitterFirst ? 'first' : 'second', policy: route } as const,
            credit: { kind: 'zero' },
        };
        const rule = { ...descriptor, items: [scenarioItem], holds: () => true };
        const trace: { family: string; step: string }[] = [];
        let mismatch = false;
        const adapter: RuleScenarioAdapter = {
            async open(request, observe) {
                const session = await normal.open(request, observe);
                const pending = new Map<string, RuleReaction>();
                const origins = new Map<string, string>();
                const seen = new Set<string>();
                return {
                    ...session,
                    target(command, family, attempt) {
                        if (command === cancel) throw new Error('reaction emitter resolved via direct target');
                        return session.target(command, family, attempt);
                    },
                    async run(call) {
                        if (call.command === cancel) throw new Error('reaction emitter invoked directly');
                        trace.push({ family: call.family, step: call.command });
                        const result = await session.run(call);
                        pending.set(call.family, { id: `${call.attempt}-prepare`, policy: prepare, origin: call.attempt });
                        return result;
                    },
                    async work(family) {
                        const work = await session.work(family);
                        if ('unsupportedScope' in work) return work;
                        const next = pending.get(family);
                        const regular = work.pending.map((reaction) => ({ ...reaction, origin: origins.get(reaction.origin) ?? reaction.origin }));
                        return { ...work, pending: next ? [...regular, next] : regular };
                    },
                    async deliver(family, reaction) {
                        if (reaction.policy !== prepare && reaction.policy !== route) return session.deliver(family, reaction);
                        trace.push({ family, step: reaction.policy });
                        if (seen.has(reaction.id)) return;
                        seen.add(reaction.id);
                        pending.delete(family);
                        if (reaction.policy === prepare) {
                            await observe({
                                at: 'commit',
                                aggregate: 'Sales.DispatchLog',
                                command: prepareCommand,
                                family,
                                id: family,
                                attempt: reaction.id,
                                before: undefined,
                                outcome: 'Prepared',
                            });
                            pending.set(family, { ...reaction, id: `${reaction.id}-cancel`, policy: route });
                        } else if (mismatch) {
                            await observe({
                                at: 'refusedAttempt',
                                aggregate: 'Sales.Order',
                                command: cancel,
                                family,
                                id: family,
                                attempt: 'different attempt',
                                error: 'Unavailable',
                            });
                        } else {
                            origins.set(reaction.id, reaction.origin);
                            await session.run({ attempt: reaction.id, command: cancel, family, id: family });
                        }
                    },
                };
            },
        };
        expect(scenarioItem.pathPolicies).toEqual([prepare, route]);
        const entries = cases(ruleScenarioSuite(rule, adapter, [policy, prepare, route]));
        expect(entries.find(({ skip }) => skip)?.name).toContain('overlapping reads');
        expect(entries.filter(({ skip }) => !skip)).toHaveLength(5);
        for (const entry of entries) {
            trace.length = 0;
            await entry.run();
            if (entry.skip) continue;
            const steps = trace.filter(({ family }) => family === trace[0]?.family).map(({ step }) => step);
            const prefix = entry.name.endsWith('duplicate delivery') ? [dispatch, prepare, prepare, route, route] : [dispatch, prepare, route];
            expect(entry.name.endsWith(' alone') ? steps : steps.slice(0, prefix.length)).toEqual(prefix);
        }

        const settled = { ...rule, form: 'settled', observationPoints: [{ at: 'familyQuiescence' }], holds: () => false } as const;
        await rejects(async () => scenario(emitterFirst ? 'second alone' : 'first alone', adapter, settled).run(), /familyQuiescence of /);

        mismatch = true;
        const alone = emitterFirst ? 'first alone' : 'second alone';
        await rejects(async () => scenario(alone, adapter, rule).run(), UnsupportedRuleScope);

        const invalid = { ...rule, items: [{ ...scenarioItem, pathPolicies: [] }] };
        const skipped = cases(ruleScenarioSuite(invalid, adapter, [policy]));
        expect(skipped).toHaveLength(6);
        expect(skipped.filter(({ skip }) => skip?.includes('no path prefix'))).toHaveLength(5);
    }
});

test('runs a refusal only once when the matching outcome is not applicable', () => {
    const rule = {
        ...descriptor,
        items: [item, { ...item, id: 'outcome', question: 'outcome', credit: { kind: 'answered', decision: 'notApplicable' } }],
    } as const;
    expect(cases(ruleScenarioSuite(rule, fixture(), [policy]))).toHaveLength(6);
});

test('checks the second command against an unrelated family and reports the seed', async () => {
    const adapter = fixture({ lastOrderGuard: true });
    const control = scenario('post-drain', { ...adapter, seed: 40 });
    expect(control.name).toContain('seed 40, primary fixture 2');
    await rejects(async () => control.run(), /Dispatch\.Shipment:dispatch must succeed on primary/);
    const reversed = scenario('post-drain', { ...adapter, seed: 43 });
    expect(reversed.name).toContain('seed 43, primary fixture 1');
    await rejects(async () => reversed.run(), /must be refused|violated at commit/);
});

test('overlapping reads complete before either commit and report independently of serial schedules', async () => {
    await rejects(async () => scenario('overlapping reads', fixture({ noSplit: true })).run(), /overlapping reads require a split hook/);
    const skipped = cases(ruleScenarioSuite(descriptor, { ...fixture({ noSplit: true }), overlapping: { unsupported: 'single writer' } }, [policy])).at(-1);
    expect(skipped).toMatchObject({ skip: 'single writer', name: expect.stringContaining('skipped: single writer') });
    const trace: string[] = [];
    const overlap = scenario('overlapping reads', fixture({ trace }));
    expect(overlap.name).toContain(' > overlapping > ');
    await rejects(async () => overlap.run(), /violated at commit of Dispatch\.Shipment:dispatch/);
    expect(trace.slice(0, 4)).toEqual(['read first', 'read second', 'commit first', 'commit second']);
    await scenario('overlapping reads', fixture({ recheck: true })).run();
});

test('checks a settled outcome after the two commands and their causal work finish', async () => {
    const settled = {
        ...descriptor,
        form: 'settled',
        observationPoints: [{ at: 'familyQuiescence' }],
        items: [{ ...item, question: 'outcome', credit: { kind: 'zero' } }],
    } as const;
    const trace: string[] = [];
    await scenario('pre-drain', fixture({ settle: true, trace }), settled).run();
    expect(trace.slice(-3)).toEqual(['deliver first-reaction', expect.stringMatching(/^wait (primary|unrelated)$/), 'deliver first-reaction-compensation']);
    await rejects(async () => scenario('pre-drain', fixture({ settle: true, omitRepair: true }), settled).run(), /familyQuiescence of /);
});

test('observes every correlation match and rejects a breach of a unique reference', async () => {
    const many = {
        ...descriptor,
        binding: { participants: [descriptor.binding.participants[0], { ...descriptor.binding.participants[1], cardinality: 'many' }] },
    } as const;
    const adapter = fixture({ invalidInitialBinding: true });
    await rejects(async () => scenario('pre-drain', adapter, many).run(), /initialization of /);
    await rejects(async () => scenario('pre-drain', adapter).run(), /violates correlation cardinality/);
    const settled = { ...descriptor, form: 'settled', observationPoints: [{ at: 'familyQuiescence' }] } as const;
    await rejects(
        async () => scenario('second alone', fixture({ settle: true, invalidInitialBinding: true }), settled).run(),
        /violates correlation cardinality/,
    );
});

test('checks state and step predicates at creation with the candidate binding', async () => {
    const create = {
        ...descriptor,
        items: [{ ...item, second: { ...item.second, outcomes: [{ outcome: 'Sent', to: 'Sent' }] } }],
    } as const;
    const adapter = fixture({ create: true, settle: true });
    await rejects(async () => scenario('pre-drain', adapter, create).run(), /binding creation of Dispatch\.Shipment:dispatch/);
    const step = {
        ...create,
        form: 'stepNever',
        binding: { ...create.binding, candidateOnCreation: { participant: 's', applies: true } },
        observationPoints: [{ at: 'participantCommit', participant: 's' }],
        holds: (order: Row, before: Row | undefined, after: Row) => before !== undefined || holds(order, after),
    } as const;
    await rejects(async () => scenario('pre-drain', adapter, step).run(), /binding creation of Dispatch\.Shipment:dispatch/);
});
