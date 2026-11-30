import { rejects } from 'node:assert/strict';
import { expect, test } from 'bun:test';
import { cases, ruleScenarioSuite, type RuleInvocation, type RuleReaction, type RuleScenarioAdapter, type RuleScenarioItem } from '../testing/index.js';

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
    trace?: string[];
}

function fixture(options: FixtureOptions = {}): RuleScenarioAdapter {
    return {
        open(_request, observe) {
            const orders = new Map(['primary', 'unrelated'].map((id): [string, Row] => [id, { id, state: 'Open' }]));
            const shipmentId = (family: string) => `${family}-shipment`;
            const shipments = new Map<string, Row>();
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
                    pending.delete(family);
                    if (seen.has(reaction.id)) return;
                    seen.add(reaction.id);
                    if (options.noopDelivery) return;
                    if (options.unobservedDelivery) {
                        events.set(family, ['recalled']);
                        return;
                    }
                    const id = shipmentId(family);
                    const before = shipments.get(id);
                    if (!before || options.omitRepair) return;
                    if (options.settle && reaction.policy === policy) inFlight.set(family, reaction);
                    const outcome = options.settle && reaction.policy === policy ? before.state : 'Recalled';
                    shipments.set(id, { ...before, state: outcome });
                    events.set(family, [...(events.get(family) ?? []), 'recalled']);
                    await observe({
                        at: 'commit',
                        command: recall,
                        attempt: reaction.id,
                        family,
                        id,
                        aggregate: 'Dispatch.Shipment',
                        before,
                        outcome,
                    });
                },
                read: (aggregate, id) => (aggregate === 'Sales.Order' ? orders : shipments).get(id),
                matches: (_aggregate, _reference, family) => [...shipments.keys()].filter((id) => id.startsWith(`${family}-`)),
                snapshot: (family) => ({
                    order: orders.get(family),
                    shipments: [...shipments.values()].filter(({ order }) => order === family),
                    journal: journal.get(family),
                    events: events.get(family),
                }),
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
    await rejects(async () => scenario('pre-drain', fixture({ noopDelivery: true })).run(), /did not observe a commit of Dispatch\.Shipment:recall/);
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
