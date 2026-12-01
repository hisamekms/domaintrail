import { rejects } from 'node:assert/strict';
import { expect, test } from 'bun:test';
import {
    cases,
    ruleScenarioSuite as generatedSuite,
    ruleScenarioSummary,
    type RuleCommandEligibility,
    type RuleInvocation,
    type RuleReaction,
    type RuleRefusalReason,
    type RuleScenarioAdapter,
    type RuleScenarioItem,
} from 'domaintrail/testing';

function expectDiagnostic(message: string | undefined, headline: string, hook: string) {
    expect(message).toStartWith(headline);
    expect(message).toContain(hook);
    const snippet = /```ts\n([\s\S]*?)\n```/.exec(message ?? '')?.[1];
    expect(snippet).toBeDefined();
    expect(snippet!.split('\n').length).toBeGreaterThanOrEqual(3);
    expect(snippet!.split('\n').length).toBeLessThanOrEqual(6);
    expect(message).toEndWith('See `npx dt guide rule-scenarios`.');
}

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
    credit: { kind: 'refusal', decision: 'refused' },
} satisfies RuleScenarioItem;

type Row = { id: string; state: string; order?: string };
const holds = (order: Row, shipment?: Row) => order.state !== 'Cancelled' || shipment?.state !== 'Sent';
const descriptor = {
    id: 'Dispatch.CancelOrDispatch#never',
    rule: 'Dispatch.CancelOrDispatch',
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
    when: (order: Row) => order.state === 'Cancelled',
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
    refusal?: RuleRefusalReason;
    alwaysRefuse?: string;
    input?: { note: string };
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
                const refused = command === options.alwaysRefuse || (!isCancel && !options.settle && (cancelledAtRead || (recheck && cancelled(family))));
                if (refused) {
                    const error =
                        target.get(id)?.state === 'Recalled'
                            ? { type: 'CommandUnavailable' }
                            : { type: 'RuleRefused', rule: descriptor.rule, root: family, clause: 'never', command: command.replace(':', '.') };
                    if (options.mutateOnRefusal) journal.set(family, 1);
                    const reason = options.refusal ?? { kind: 'domain', error };
                    if (options.observeRefusal !== false)
                        await observe({ at: 'refusedAttempt', command, family, id, attempt, aggregate, input: options.input, reason });
                    return { ok: false, error: reason.kind === 'domain' ? reason.error : reason.reason } as const;
                }
                const before = target.get(id);
                const outcome = isCancel ? 'Cancelled' : 'Sent';
                target.set(id, { id, state: outcome, ...(!isCancel && { order: family }) });
                await observe({ at: 'commit', command, family, id, attempt, aggregate, before, outcome, input: options.input });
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
                        await observe({ ...target, at: 'refusedAttempt', reason: { kind: 'domain', error: { type: 'CommandUnavailable' } } });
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

type TestDescriptor = Parameters<typeof generatedSuite>[0] & {
    reactionSources?: Readonly<Record<string, readonly { state?: string; requires?: boolean }[]>>;
};

const ruleScenarioSuite = (rule: TestDescriptor, adapter: RuleScenarioAdapter, required: readonly string[]) => {
    const recallSources = rule.reactionSources?.[recall] ?? [];
    const eligibility = (sources: RuleCommandEligibility['sources'], command: Partial<RuleCommandEligibility> = {}): RuleCommandEligibility => ({
        sources,
        factory: false,
        reaction: false,
        requires: false,
        outcomes: [],
        errors: [],
        competing: [],
        requirements: [],
        ...command,
    });
    return generatedSuite(rule, adapter, required, {
        clauses: [],
        commands: {
            [dispatch]: eligibility([{ state: 'Waiting' }], { competing: [descriptor.rule], outcomes: [{ state: 'Waiting', to: 'Sent', outcome: 'Sent' }] }),
            [recall]: eligibility(recallSources, { requires: recallSources.some(({ requires }) => requires) }),
        },
    });
};

const scenario = (name: string, adapter: RuleScenarioAdapter, rule: TestDescriptor = descriptor) => {
    const found = cases(ruleScenarioSuite(rule, adapter, [policy])).find((entry) => entry.name.endsWith(` > ${name}`));
    if (!found) throw new Error(`No scenario ${name}`);
    return found;
};

test('serial admission witnesses the refusal independently and checks that its effects are empty', async () => {
    await scenario('pre-drain', fixture()).run();
    await scenario('post-drain', fixture()).run();
    await rejects(
        async () => scenario('pre-drain', fixture({ observeRefusal: false })).run(),
        (error: Error) => {
            expectDiagnostic(error.message, 'Dispatch.Shipment:dispatch', 'await observe');
            expect(error.message).toContain('expected an independent refused attempt');
            expect(error.message).toContain('aggregate, input');
            return true;
        },
    );
    await rejects(async () => scenario('pre-drain', fixture({ mutateOnRefusal: true })).run(), /refused Dispatch\.Shipment:dispatch changed family/);
});

test('duplicates the same queued occurrence, and reports a causal escape as unsupported', async () => {
    const trace: string[] = [];
    await scenario('duplicate delivery', fixture({ trace })).run();
    expect(trace.filter((entry) => entry === 'deliver first-reaction')).toEqual(['deliver first-reaction', 'deliver first-reaction']);
    const escaped = ruleScenarioSuite(descriptor, fixture({ escape: true }), [policy]);
    await cases(escaped)
        .find(({ name }) => name.endsWith(' > pre-drain'))!
        .run();
    expectDiagnostic(Object.keys(ruleScenarioSummary(escaped)[0]!.unsupported)[0], 'unsupported scope: policy selected an external target', 'session.work');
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
        if (reportedDelivery === 'noop') await scenario('pre-drain', fixture({ reportedDelivery }), guarded).run();
        await scenario('pre-drain', fixture({ reportedDelivery, create: true })).run();
        await rejects(
            async () => scenario('pre-drain', fixture({ reportedDelivery })).run(),
            /expected a commit of Dispatch\.Shipment:recall|reported unavailable in a source state/,
        );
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
        const open = { ...descriptor, items: [{ ...item, question, credit: { kind: 'none' as const } }] };
        const permitsBoth = { ...open, holds: () => true };
        const admitted = scenario('pre-drain', fixture({ settle: true }), permitsBoth);
        expect(admitted.name).toContain('admission not asserted (no rule answers it)');
        await admitted.run();
        await scenario('overlapping reads', fixture(), permitsBoth).run();
        await scenario('post-drain', fixture(), permitsBoth).run();
        await rejects(async () => scenario('pre-drain', fixture({ settle: true }), open).run(), /violated at commit of Dispatch\.Shipment:dispatch/);
        await rejects(async () => scenario('post-drain', { ...fixture({ lastOrderGuard: true }), seed: 40 }, permitsBoth).run(), /refused in the name of /);
    }
});

test('conditional refusal requires independent evidence of the named rule', async () => {
    const rule = {
        ...descriptor,
        holds: () => true,
        items: [{ ...item, credit: { kind: 'conditionalRefusal', decision: 'refusedWhen', basis: 'stated' } }],
    } as const;
    const suite = ruleScenarioSuite(rule, fixture(), [policy]);
    await cases(suite)
        .find(({ name }) => name.endsWith(' > pre-drain'))!
        .run();
    expect(ruleScenarioSummary(suite)[0]?.exercised).toBe(1);
    await scenario('pre-drain', fixture({ settle: true }), rule).run();
    await rejects(async () => scenario('pre-drain', fixture(), { ...rule, when: () => false }).run(), /refused in the name of .* does not apply/);
    await rejects(async () => scenario('pre-drain', fixture({ settle: true }), { ...descriptor, holds: () => true }).run(), /must be refused/);
});

test('required outcomes omit the zero-credit label', () => {
    const rule = {
        ...descriptor,
        items: [{ ...item, question: 'outcome', credit: { kind: 'bothSucceed', decision: 'required', basis: 'evaluated' } }],
    } as const;
    expect(scenario('pre-drain', fixture(), rule).name).not.toContain('admission not asserted');
});

test('checks exercise after the adapter documents an unmatched clause', async () => {
    const rule = { ...descriptor, items: [] };
    await rejects(
        async () => scenario('clause was exercised', fixture(), rule).run(),
        (error: Error) => {
            expectDiagnostic(error.message, 'rule Dispatch.CancelOrDispatch#never was never exercised', 'ScenarioAdapter.unmatched');
            expect(error.message).toContain("Dispatch.ScenarioAdapter['unmatched']");
            expect(error.message).toContain('"Dispatch.CancelOrDispatch#never": { unsupported:');
            return true;
        },
    );
    const adapter = { ...fixture(), unmatched: { [rule.id]: { unsupported: 'no policy path' } } };
    const entries = cases(ruleScenarioSuite(rule, adapter, [policy]));
    expect(entries[0]).toMatchObject({
        skip: expect.stringContaining('ScenarioAdapter.unmatched'),
        name: expect.stringContaining('skipped: no policy path'),
    });
    await rejects(
        async () => entries[1]!.run(),
        (error: Error) => {
            expectDiagnostic(error.message, 'rule Dispatch.CancelOrDispatch#never was never exercised: no policy path (1)', 'ScenarioAdapter.open');
            expect(error.message).toContain('Check the modeled command and policy path');
            expect(error.message).not.toContain('ScenarioAdapter.unmatched');
            return true;
        },
    );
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
    expect(entry?.name).toContain(reason);
    expectDiagnostic(entry?.skip, reason, 'ScenarioAdapter.open');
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
            credit: { kind: 'none' as const },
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
                                reason: { kind: 'domain', error: { type: 'CommandUnavailable' } },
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
        expect(entries.filter(({ skip }) => !skip)).toHaveLength(6);
        for (const entry of entries) {
            trace.length = 0;
            await entry.run();
            if (entry.skip || entry.name.endsWith(' > clause was exercised')) continue;
            const steps = trace.filter(({ family }) => family === trace[0]?.family).map(({ step }) => step);
            const prefix = entry.name.endsWith('duplicate delivery') ? [dispatch, prepare, prepare, route, route] : [dispatch, prepare, route];
            expect(entry.name.endsWith(' alone') ? steps : steps.slice(0, prefix.length)).toEqual(prefix);
        }

        const settled = { ...rule, form: 'settled', observationPoints: [{ at: 'familyQuiescence' }], holds: () => false } as const;
        await rejects(async () => scenario(emitterFirst ? 'second alone' : 'first alone', adapter, settled).run(), /familyQuiescence of /);

        mismatch = true;
        const alone = emitterFirst ? 'first alone' : 'second alone';
        const mismatched = ruleScenarioSuite(rule, adapter, [policy]);
        await cases(mismatched)
            .find(({ name }) => name.endsWith(` > ${alone}`))!
            .run();
        expect(Object.keys(ruleScenarioSummary(mismatched)[0]!.unsupported)).toContainEqual(expect.stringContaining('did not observe one matching attempt'));

        const invalid = { ...rule, items: [{ ...scenarioItem, pathPolicies: [] }] };
        const skipped = cases(ruleScenarioSuite(invalid, adapter, [policy]));
        expect(skipped).toHaveLength(2);
        expect(skipped[0]?.skip).toContain('no path prefix');
    }
});

test('runs a refusal only once when the matching outcome is not applicable', () => {
    const rule = {
        ...descriptor,
        items: [item, { ...item, id: 'outcome', question: 'outcome', credit: { kind: 'none', decision: 'notApplicable' } }],
    } as const;
    expect(cases(ruleScenarioSuite(rule, fixture(), [policy]))).toHaveLength(7);
});

test('checks the second command against an unrelated family and reports the seed', async () => {
    const adapter = fixture({ lastOrderGuard: true });
    const control = scenario('post-drain', { ...adapter, seed: 40 });
    expect(control.name).toContain('seed 40, primary fixture 2');
    await rejects(async () => control.run(), /refused in the name of /);
    const reversed = scenario('post-drain', { ...adapter, seed: 43 });
    expect(reversed.name).toContain('seed 43, primary fixture 1');
    await rejects(async () => reversed.run(), /must be refused|violated at commit/);
});

test('overlapping reads complete before either commit and report independently of serial schedules', async () => {
    await rejects(
        async () => scenario('overlapping reads', fixture({ noSplit: true })).run(),
        (error: Error) => {
            expectDiagnostic(error.message, 'overlapping reads require a split hook', 'session.split');
            expect(error.message).toContain('ScenarioAdapter.overlapping.unsupported');
            return true;
        },
    );
    const skipped = cases(ruleScenarioSuite(descriptor, { ...fixture({ noSplit: true }), overlapping: { unsupported: 'single writer' } }, [policy])).find(
        ({ skip }) => skip,
    );
    expect(skipped?.name).toContain('skipped: single writer');
    expectDiagnostic(skipped?.skip, 'single writer', 'ScenarioAdapter.overlapping.unsupported');
    expect(skipped?.skip).toContain("Dispatch.ScenarioAdapter['overlapping']");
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
        items: [{ ...item, question: 'outcome', credit: { kind: 'none' as const } }],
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

const eligible = (state: string, to: string, overrides: Partial<RuleCommandEligibility> = {}): RuleCommandEligibility => ({
    factory: false,
    reaction: false,
    sources: [{ state }],
    outcomes: [{ state, to, outcome: to }],
    requires: false,
    errors: [],
    competing: [],
    requirements: [],
    ...overrides,
});

const findCase = (suite: ReturnType<typeof generatedSuite>, name: string) => cases(suite).find((entry) => entry.name.endsWith(` > ${name}`))!;

test('uses the failing rule clause in the hint for a malformed RuleRefused', async () => {
    const refusal = {
        kind: 'domain',
        error: { type: 'RuleRefused', rule: descriptor.rule, clause: 'allow', command: dispatch.replace(':', '.'), root: 'primary' },
    } as const;
    await rejects(
        async () => scenario('pre-drain', { ...fixture({ refusal }), seed: 43 }).run(),
        (error: Error) => {
            expectDiagnostic(error.message, 'RuleRefused for Dispatch.CancelOrDispatch does not identify', descriptor.id);
            expect(error.message).toContain('clause: failingClause');
            expect(error.message).not.toContain("clause: 'never'");
            return true;
        },
    );
});

test('points to the model and application for an unmodeled domain refusal', async () => {
    const refusal = { kind: 'domain', error: { type: 'Dispatch.Unmodelled' } } as const;
    const suite = ruleScenarioSuite(descriptor, fixture({ refusal }), [policy]);
    const entry = findCase(suite, 'pre-drain');
    await entry.run();
    const message = entry.unsupportedReason?.();
    expectDiagnostic(
        message,
        'refused for a reason the model does not have: Dispatch.Unmodelled',
        'The model lacks this error. Add it to the model or fix the application',
    );
    expect(ruleScenarioSummary(suite)[0]?.modelGaps).toEqual({ [message!]: 1 });
});

test.each([
    [cancel, { kind: 'domain', error: { type: 'Ordering.Unknown' } }, 'first alone'],
    [cancel, { kind: 'technical', reason: 'NotFound' }, 'pre-drain'],
    [dispatch, { kind: 'technical', reason: 'NotFound' }, 'second alone'],
    [dispatch, { kind: 'technical', reason: 'VersionConflict' }, 'post-drain'],
    [dispatch, { kind: 'domain', error: { type: 'Dispatch.OrderNotOpen' } }, 'second alone'],
] as const)('rejects an always-refused %s (%j) in %s', async (command, refusal, schedule) => {
    const suite = generatedSuite(descriptor, fixture({ alwaysRefuse: command, refusal }), [policy], {
        clauses: [],
        commands: {
            [dispatch]: eligible('Waiting', 'Sent', {
                requires: true,
                errors: ['Dispatch.OrderNotOpen'],
                requirements: [{ key: 'open', error: 'Dispatch.OrderNotOpen', checkable: true }],
                check: () => 'open',
            }),
        },
    });
    await rejects(async () => findCase(suite, schedule).run(), /must succeed.*refused for/);
});

test.each([
    { kind: 'domain', error: { type: 'Dispatch.Unmodelled' } },
    { kind: 'technical', reason: 'VersionConflict' },
] as const)('requires both commits for an evaluated outcome with a %s refusal', async (refusal) => {
    const rule = {
        ...descriptor,
        items: [{ ...item, question: 'outcome', credit: { kind: 'bothSucceed', decision: 'required', basis: 'evaluated' } }],
    } as const;
    await rejects(async () => scenario('pre-drain', fixture({ refusal }), rule).run(), /must succeed.*refused for/);
});

test('verifies a rule refusal using the proposed value of a written field', async () => {
    const rule = {
        ...descriptor,
        when: (order: Row, shipment: Row) => shipment.state === 'Sent' && shipment.order !== order.id,
    };
    const make = (guard: typeof rule.when, input?: FixtureOptions['input'], proposed?: RuleCommandEligibility['proposed'], source = 'Waiting') =>
        generatedSuite({ ...rule, when: guard }, fixture(input ? { input } : {}), [policy], {
            clauses: [],
            commands: {
                [dispatch]: eligible(source, 'Sent', {
                    competing: [rule.rule],
                    outcomes: [{ state: 'Waiting', to: 'Sent', outcome: 'Sent', unknownFields: ['order'] }],
                    ...(proposed && { proposed }),
                }),
            },
        });
    const proposed: NonNullable<RuleCommandEligibility['proposed']> = (_outcome, _field, _state, _kind, _pre, input) => (input as { note: string }).note;

    for (const suite of [
        make(rule.when, undefined, proposed),
        make(rule.when, { note: 'another order' }),
        make((order, shipment) => shipment.order !== order.id, undefined, proposed, 'Unavailable'),
    ]) {
        const entry = findCase(suite, 'pre-drain');
        await entry.run();
        expect(entry.unsupportedReason?.()).toContain('could not check');
        expect(ruleScenarioSummary(suite)[0]?.exercised).toBe(0);
    }

    const verifiable = make(rule.when, { note: 'another order' }, proposed);
    await findCase(verifiable, 'pre-drain').run();
    expect(ruleScenarioSummary(verifiable)[0]?.exercised).toBe(1);

    const claimFalse = /refused in the name of .* which does not apply/;
    const stableFalse = make((order, shipment) => shipment.state === 'Waiting' && shipment.order !== order.id);
    await rejects(async () => findCase(stableFalse, 'pre-drain').run(), claimFalse);
    const proposedFalse = make((_order, shipment) => shipment.order === 'unreported', { note: 'another order' }, proposed);
    await rejects(async () => findCase(proposedFalse, 'pre-drain').run(), claimFalse);
});

test.each([{ input: undefined }, { input: { note: 'reported' } }])('credits a refusal naming a competing rule with %j', async ({ input }) => {
    const step = {
        ...descriptor,
        form: 'stepNever',
        mover: 's',
        enters: ['Sent'],
        holds: () => true,
    } as const;
    const competing = { ...descriptor, id: 'Dispatch.Contents#never', rule: 'Dispatch.Contents', when: () => undefined };
    const refusal = {
        kind: 'domain',
        error: { type: 'RuleRefused', rule: competing.rule, clause: 'never', command: dispatch.replace(':', '.'), root: 'primary' },
    } as const;
    const make = (rule: TestDescriptor, named: boolean | undefined) =>
        generatedSuite(rule, { ...fixture({ refusal, input }), seed: 43 }, [policy], {
            clauses: [{ ...competing, when: () => named }],
            commands: { [dispatch]: eligible('Waiting', 'Sent', { competing: [step.rule, competing.rule] }) },
        });

    for (const rule of [step, descriptor]) {
        for (const named of [true, undefined]) {
            const exercised = make(rule, named);
            await findCase(exercised, 'pre-drain').run();
            expect(ruleScenarioSummary(exercised)[0]).toMatchObject({ exercised: 1, neverExercised: false });
        }
    }

    await rejects(async () => findCase(make(step, false), 'pre-drain').run(), /refused in the name of Dispatch\.Contents, which does not apply/);

    const unsupported = make({ ...step, when: () => false }, undefined);
    const entry = findCase(unsupported, 'pre-drain');
    await entry.run();
    expect(entry.unsupportedReason?.()).toContain('could not check Dispatch.Contents');
    await rejects(async () => findCase(unsupported, 'clause was exercised').run(), /never exercised/);
});

test('accepts a true rule-first refusal when the command source is already unavailable', async () => {
    const rule = {
        ...descriptor,
        form: 'stepNever',
        mover: 's',
        enters: ['Sent'],
        observationPoints: [{ at: 'participantCommit', participant: 's' }],
        holds: () => true,
    } as const;
    const refusal = {
        kind: 'domain',
        error: { type: 'RuleRefused', rule: rule.rule, clause: 'never', command: dispatch.replace(':', '.'), root: 'primary' },
    } as const;
    const suite = generatedSuite(rule, { ...fixture({ refusal }), seed: 43 }, [policy], {
        clauses: [],
        commands: { [dispatch]: eligible('Waiting', 'Sent', { competing: [rule.rule] }) },
    });
    await findCase(suite, 'post-drain').run();
    expect(ruleScenarioSummary(suite)[0]).toMatchObject({ exercised: 1, neverExercised: false });
});

test('explains local and competing rule refusals caused by a post-drain delivery', async () => {
    const rule = { ...descriptor, when: () => false };
    const competing = {
        ...descriptor,
        id: 'Dispatch.RecallBlocksDispatch#never',
        rule: 'Dispatch.RecallBlocksDispatch',
        form: 'stepNever',
        mover: 's',
        enters: ['Sent'],
        when: (_order: Row, shipment: Row) => shipment.state === 'Recalled',
    } as const;
    const eligibility = eligible('Waiting', 'Sent', {
        sources: [{ state: 'Waiting' }, { state: 'Recalled' }],
        outcomes: [
            { state: 'Waiting', to: 'Sent', outcome: 'Sent' },
            { state: 'Recalled', to: 'Sent', outcome: 'Sent' },
        ],
        competing: [competing.rule],
        requires: true,
        errors: ['Dispatch.AlreadyRecalled'],
        requirements: [{ key: 'notRecalled', error: 'Dispatch.AlreadyRecalled', checkable: true }],
        check: (pre) => (pre && typeof pre === 'object' && 'state' in pre && pre.state === 'Recalled' ? 'notRecalled' : undefined),
    });
    const errors = [
        { type: 'Dispatch.AlreadyRecalled' },
        { type: 'RuleRefused', rule: competing.rule, clause: 'never', command: dispatch.replace(':', '.'), root: 'primary' },
    ];
    for (const error of errors) {
        const suite = generatedSuite(rule, { ...fixture({ refusal: { kind: 'domain', error } }), seed: 43 }, [policy], {
            clauses: [competing],
            commands: { [dispatch]: eligibility },
        });
        const entry = findCase(suite, 'post-drain');
        await entry.run();
        expect(entry.unsupportedReason?.()).toContain('This refusal is expected after modeled policy delivery. No adapter change is needed.');
    }
});

test('N8: allow checks local and competing blockers and counts technical and unknown reasons', async () => {
    const allow = {
        ...descriptor,
        id: 'Dispatch.AllowDispatch#allow',
        rule: 'Dispatch.AllowDispatch',
        form: 'allow',
        command: dispatch,
        mover: 's',
        when: undefined,
        while: (order: Row) => order.state === 'Cancelled',
        items: [{ ...item, credit: { kind: 'success' } }],
    } as const;
    const competing = { ...descriptor, holds: () => true };
    const note = {
        requires: true,
        inputRequired: true,
        errors: ['Dispatch.NoteRequired'],
        requirements: [{ key: 'note', error: 'Dispatch.NoteRequired', checkable: true }],
        check: (_pre: unknown, input: unknown) => ((input as { note: string }).note ? undefined : 'note'),
    } as const;
    const local = { kind: 'domain', error: { type: 'Dispatch.NoteRequired' } } as const;
    const make = (adapter: RuleScenarioAdapter, eligibility: RuleCommandEligibility, other?: TestDescriptor) =>
        generatedSuite(allow, adapter, [policy], { commands: { [dispatch]: eligibility }, clauses: other ? [other] : [] });

    const required = make(fixture({ refusal: local, input: { note: '' } }), eligible('Waiting', 'Sent', note));
    await findCase(required, 'pre-drain').run();
    expect(findCase(required, 'pre-drain').unsupportedReason?.()).toContain('Use ScenarioAdapter.open to seed');
    expect(Object.entries(ruleScenarioSummary(required)[0]!.unsupported)).toContainEqual([expect.stringContaining('refused for Dispatch.NoteRequired'), 1]);
    const falseClaim = make(fixture({ refusal: local, input: { note: 'valid' } }), eligible('Waiting', 'Sent', note));
    await rejects(async () => findCase(falseClaim, 'pre-drain').run(), /note holds for this input/);
    const missingInput = make(fixture({ refusal: local }), eligible('Waiting', 'Sent', note));
    await findCase(missingInput, 'pre-drain').run();
    expectDiagnostic(findCase(missingInput, 'pre-drain').unsupportedReason?.(), 'allow unverifiable: no input reported', 'await observe');

    const claimedAfterExternal = make(
        fixture({ refusal: local, input: { note: 'valid' } }),
        eligible('Waiting', 'Sent', {
            ...note,
            requirements: [{ key: 'external', error: 'Dispatch.External', checkable: false }, ...note.requirements],
            check: (pre, input, only) => (only?.includes('note') ? note.check(pre, input) : 'external'),
        }),
    );
    await rejects(async () => findCase(claimedAfterExternal, 'pre-drain').run(), /note holds for this input/);

    const declared = make(fixture({ refusal: local }), eligible('Waiting', 'Sent', { errors: ['Dispatch.NoteRequired'] }));
    await findCase(declared, 'pre-drain').run();
    expect(findCase(declared, 'pre-drain').unsupportedReason?.()).toStartWith('refused for cannot verify declared error Dispatch.NoteRequired');

    const overlap = generatedSuite(
        { ...allow, while: (order: Row) => order.state === 'Open' },
        fixture({ recheck: true, refusal: { kind: 'domain', error: { type: 'Dispatch.Unmodelled' } } }),
        [policy],
        { commands: { [dispatch]: eligible('Waiting', 'Sent') }, clauses: [] },
    );
    const overlapCase = findCase(overlap, 'overlapping reads');
    await overlapCase.run();
    expect(overlapCase.unsupportedReason?.()).toContain('while guard was false');

    const otherRule = make(fixture(), eligible('Waiting', 'Sent', { competing: [competing.rule] }), competing);
    await findCase(otherRule, 'pre-drain').run();
    expect(Object.entries(ruleScenarioSummary(otherRule)[0]!.unsupported)).toContainEqual([
        expect.stringContaining('refused for Dispatch.CancelOrDispatch'),
        1,
    ]);

    const unknown = { kind: 'domain', error: { type: 'Dispatch.Unmodelled' } } as const;
    const overBlocked = make(fixture({ refusal: unknown, recheck: true }), eligible('Waiting', 'Sent'));
    await rejects(async () => findCase(overBlocked, 'overlapping reads').run(), /refused while Dispatch.AllowDispatch allows it/);
    expect(Object.entries(ruleScenarioSummary(overBlocked)[0]!.modelGaps)).toContainEqual([
        expect.stringContaining('refused for a reason the model does not have: Dispatch.Unmodelled'),
        1,
    ]);

    const technical = make(fixture({ refusal: { kind: 'technical', reason: 'refused for timeout' }, recheck: true }), eligible('Waiting', 'Sent'));
    for (const entry of cases(technical).slice(0, -1)) await entry.run();
    await rejects(async () => findCase(technical, 'clause was exercised').run(), /never exercised: refused for timeout/);
    expect(ruleScenarioSummary(technical)[0]).toMatchObject({ technical: 4, exercised: 0, neverExercised: true });
});

test('N8: an eligible refusal during drain fails using the standalone command as evidence', async () => {
    const allow = {
        ...descriptor,
        form: 'allow',
        command: recall,
        mover: 's',
        while: (order: Row) => order.state === 'Cancelled',
        items: [{ ...item, credit: { kind: 'none' } }],
    } as const;
    const base = fixture({ settle: true });
    const adapter: RuleScenarioAdapter = {
        async open(request, observe) {
            const session = await base.open(request, (event) => observe(event.command === recall ? { ...event, input: { note: 'valid' } } : event));
            return {
                ...session,
                async deliver(family, reaction) {
                    if (reaction.origin !== 'first') return session.deliver(family, reaction);
                    await observe({
                        at: 'refusedAttempt',
                        family,
                        attempt: reaction.id,
                        command: recall,
                        aggregate: 'Dispatch.Shipment',
                        id: `${family}-shipment`,
                        input: { note: 'valid' },
                        reason: { kind: 'domain', error: { type: 'Dispatch.Unmodelled' } },
                    });
                },
            };
        },
    };
    const suite = generatedSuite(allow, adapter, [policy], {
        clauses: [],
        commands: {
            [recall]: eligible('Waiting', 'Sent', {
                requires: true,
                inputRequired: true,
                check: () => undefined,
                sources: [{ state: 'Waiting' }, { state: 'Sent' }],
                outcomes: [
                    { state: 'Waiting', outcome: 'Waiting' },
                    { state: 'Sent', outcome: 'Sent' },
                ],
            }),
        },
    });
    await rejects(async () => findCase(suite, 'pre-drain').run(), /refused while .* allows it/);
});

test('N3: a settled item checks other never clauses of its family before drain', async () => {
    const settled = {
        ...descriptor,
        id: 'Dispatch.Settled#settled',
        rule: 'Dispatch.Settled',
        form: 'settled',
        holds: () => true,
        observationPoints: [{ at: 'familyQuiescence' }],
        items: [{ ...item, question: 'outcome', credit: { kind: 'bothSucceed', basis: 'stated' } }],
    } as const;
    const suite = generatedSuite(settled, fixture({ settle: true }), [policy], { clauses: [descriptor], commands: {} });
    await rejects(async () => findCase(suite, 'pre-drain').run(), /Dispatch.CancelOrDispatch#never violated at pre-drain/);
});

test.each([
    ['o', () => false, cancel],
    ['s', (_order: Row, _before: Row, after: Row) => after.state !== 'Recalled', recall],
] as const)('checks a sibling step-never rule for %s from the first commit through drain', async (participant, holds, command) => {
    const sibling = {
        ...descriptor,
        form: 'stepNever',
        observationPoints: [{ at: 'participantCommit', participant }],
        holds,
    } as const;
    const rule = { ...descriptor, id: 'Dispatch.Other#never', holds: () => true, items: [{ ...item, credit: { kind: 'none' } }] } as const;
    const suite = generatedSuite(rule, fixture(), [policy], { clauses: [sibling], commands: {} });
    await rejects(async () => findCase(suite, 'pre-drain').run(), new RegExp(`violated at commit of ${command}`));
});

test('a commit check exercises a none-credit clause even when an effect witness is missing', async () => {
    const rule = {
        ...descriptor,
        holds: () => true,
        items: [{ ...item, credit: { kind: 'none' }, repeatedEffect: [{ policies: [policy, 'Dispatch.Other'], command: recall }] }],
    } as const;
    const suite = generatedSuite(rule, fixture({ settle: true }), [policy], { clauses: [], commands: {} });
    await findCase(suite, 'first alone').run();
    expect(ruleScenarioSummary(suite)[0]?.checkedAtCommit).toBe(0);
    const entry = findCase(suite, 'pre-drain');
    await entry.run();
    expect(entry.unsupportedReason?.()).toContain('did not witness');
    expect(ruleScenarioSummary(suite)[0]).toMatchObject({
        checkedAtCommit: expect.any(Number),
        netEffectComparisons: 0,
        unsupported: {},
        exercised: 0,
    });
    expect(ruleScenarioSummary(suite)[0]!.checkedAtCommit).toBeGreaterThan(0);
    await findCase(suite, 'clause was exercised').run();

    const unobserved = generatedSuite({ ...rule, observationPoints: [] }, fixture({ settle: true }), [policy], { clauses: [], commands: {} });
    await findCase(unobserved, 'pre-drain').run();
    await rejects(async () => findCase(unobserved, 'clause was exercised').run(), /never exercised: did not witness/);

    const vacuous = generatedSuite({ ...rule, commitGuard: () => false }, fixture({ settle: true }), [policy], { clauses: [], commands: {} });
    await findCase(vacuous, 'pre-drain').run();
    expect(ruleScenarioSummary(vacuous)[0]).toMatchObject({ exercised: 0, checkedAtCommit: 0, neverExercised: true });

    const incomplete = generatedSuite(rule, fixture({ create: true }), [policy], { clauses: [], commands: {} });
    await findCase(incomplete, 'first alone').run();
    expect(ruleScenarioSummary(incomplete)[0]).toMatchObject({ checkedAtCommit: 0, neverExercised: true });
});

test('N2: an equal-value commit is visible as unsupported and earns no refusal credit', async () => {
    const rule = {
        ...descriptor,
        form: 'stepNever',
        holds: () => true,
        items: [{ ...item, equalValue: true, credit: { kind: 'conditionalRefusal' } }],
    } as const;
    const base = fixture({ settle: true });
    const seen: unknown[] = [];
    const adapter: RuleScenarioAdapter = {
        ...base,
        equalValueInput: () => ({ value: 'same' }),
        async open(request, observe) {
            const session = await base.open(request, observe);
            return {
                ...session,
                run(call) {
                    if (call.input) seen.push(call.input);
                    return session.run(call);
                },
            };
        },
    };
    const suite = generatedSuite(rule, adapter, [policy], { clauses: [], commands: {} });
    await findCase(suite, 'equal value').run();
    expect(seen).toEqual([{ value: 'same' }]);
    const [summary] = ruleScenarioSummary(suite);
    expect(summary?.exercised).toBe(0);
    expect(Object.entries(summary!.unsupported)).toEqual([
        [expect.stringContaining('Dispatch.CancelOrDispatch not exercised: equal-value attempt committed'), 1],
    ]);

    const missing = generatedSuite(rule, base, [policy], { clauses: [], commands: {} });
    const entry = findCase(missing, 'equal value');
    await entry.run();
    expectDiagnostic(entry.unsupportedReason?.(), 'unsupported scope: equal-value case needs an input', 'equalValueInput');
    await rejects(
        async () => findCase(missing, 'clause was exercised').run(),
        (error: Error) => {
            expectDiagnostic(error.message, 'rule Dispatch.CancelOrDispatch#never was never exercised', 'equalValueInput');
            return true;
        },
    );
});

test('N4: witnesses distinct delivery origins in both orders and compares each with a fresh post-drain baseline', async () => {
    const right = 'Billing.RestoreRest';
    const left = 'Billing.RestoreLine';
    const restore = 'Billing.CreditLine:restore';
    const pair = {
        ...item,
        credit: { kind: 'none' },
        repeatedEffect: [{ policies: [left, right], command: restore }],
    } as const;
    const rule = { ...descriptor, holds: () => true, items: [pair] };
    const base = fixture({ settle: true, omitRepair: true });
    const opens: string[] = [];
    const make = (mutate: boolean, withNetEffect = true): RuleScenarioAdapter => ({
        async open(request, observe) {
            opens.push(request.schedule);
            const session = await base.open(request, observe);
            const pending = new Map<string, RuleReaction[]>();
            const delivered = new Set<string>();
            const amount = new Map<string, number>();
            return {
                ...session,
                async run(call) {
                    const result = await session.run(call);
                    if (result.ok) {
                        const entry = { id: `${call.family}-${call.attempt}`, origin: call.attempt, policy: call.command === cancel ? left : right };
                        pending.set(call.family, [...(pending.get(call.family) ?? []), entry]);
                    }
                    return result;
                },
                async work(family) {
                    const work = await session.work(family);
                    if ('unsupportedScope' in work) return work;
                    return { ...work, pending: [...work.pending, ...(pending.get(family) ?? [])] };
                },
                deliver(family, reaction) {
                    if (reaction.policy !== left && reaction.policy !== right) return session.deliver(family, reaction);
                    const work = pending.get(family) ?? [];
                    pending.set(
                        family,
                        work.filter(({ id }) => id !== reaction.id),
                    );
                    if (!delivered.has(reaction.id)) {
                        delivered.add(reaction.id);
                        amount.set(family, (amount.get(family) ?? 0) + (mutate && work.length > 1 ? 2 : 1));
                    }
                    return { kind: 'noop', id: family, reason: 'effects witnessed by netEffect' };
                },
                ...(withNetEffect && { netEffect: (family: string) => amount.get(family) }),
            };
        },
    });
    for (const order of ['forward', 'reverse'] as const) {
        const correct = generatedSuite(rule, make(false), [policy], { clauses: [], commands: {} });
        await findCase(correct, `delivery orders (${order})`).run();
        expect(ruleScenarioSummary(correct)[0]).toMatchObject({ unsupported: {}, netEffectComparisons: 1 });
        const mutant = generatedSuite(rule, make(true), [policy], { clauses: [], commands: {} });
        await rejects(async () => findCase(mutant, `delivery orders (${order})`).run(), /net effect differs from post-drain baseline/);
    }
    const preDrain = generatedSuite(rule, make(true), [policy], { clauses: [], commands: {} });
    await rejects(async () => findCase(preDrain, 'pre-drain').run(), /net effect differs from post-drain baseline/);
    expect(opens).toEqual([
        'delivery orders',
        'post-drain',
        'delivery orders',
        'post-drain',
        'delivery orders',
        'post-drain',
        'delivery orders',
        'post-drain',
        'pre-drain',
        'post-drain',
    ]);
    const withoutNetEffect = generatedSuite(rule, make(false, false), [policy], { clauses: [], commands: {} });
    const entry = findCase(withoutNetEffect, 'pre-drain');
    await entry.run();
    expectDiagnostic(entry.unsupportedReason?.(), 'netEffect hook is required for this comparison', 'netEffect(family, item)');
    expect(ruleScenarioSummary(withoutNetEffect)[0]).toMatchObject({
        exercised: 0,
        neverExercised: false,
        unsupported: {},
        unsupportedComparisons: { [entry.unsupportedReason!()!]: 1 },
        netEffectComparisons: 0,
    });
});

test('checks a factory refusal against its reserved ID and input join key', async () => {
    const create = {
        ...descriptor,
        when: (order: Row, candidate: Row) => order.state === 'Cancelled' && candidate.state === 'Sent' && candidate.order === order.id,
        items: [{ ...item, second: { ...item.second, outcomes: [{ outcome: 'Sent', to: 'Sent' }] } }],
    } as const;
    const base = fixture({ create: true });
    const suite = generatedSuite(
        create,
        {
            open: (request, observe) =>
                base.open(request, (event) => observe(event.at === 'refusedAttempt' ? { ...event, input: { order: event.family } } : event)),
        },
        [policy],
        {
            clauses: [],
            commands: { [dispatch]: eligible('Waiting', 'Sent', { factory: true, outcomes: [{ outcome: 'Sent', to: 'Sent' }], competing: [descriptor.rule] }) },
        },
    );
    await findCase(suite, 'pre-drain').run();
    expect(ruleScenarioSummary(suite)[0]?.exercised).toBe(1);
});

test('reports a refused policy under its item and still checks the settled predicate', async () => {
    const settled = {
        ...descriptor,
        id: 'Dispatch.Settled#settled',
        rule: 'Dispatch.Settled',
        form: 'settled',
        observationPoints: [{ at: 'familyQuiescence' }],
        holds: () => false,
        items: [{ ...item, question: 'outcome', credit: { kind: 'bothSucceed', basis: 'stated' } }],
    } as const;
    const base = fixture({ settle: true, reportedDelivery: 'refused' });
    const adapter: RuleScenarioAdapter = {
        open: (request, observe) =>
            base.open(request, (event) =>
                observe(
                    event.at === 'refusedAttempt' && event.command === recall
                        ? {
                              ...event,
                              reason: {
                                  kind: 'domain',
                                  error: {
                                      type: 'RuleRefused',
                                      clause: 'never',
                                      rule: descriptor.rule,
                                      root: event.family,
                                      command: recall.replace(':', '.'),
                                  },
                              },
                          }
                        : event,
                ),
            ),
    };
    const competing = { ...descriptor, holds: () => true };
    const suite = generatedSuite(settled, adapter, [policy], {
        clauses: [competing],
        commands: {
            [recall]: eligible('Sent', 'Recalled', {
                competing: [competing.rule],
                outcomes: [
                    { state: 'Waiting', to: 'Recalled', outcome: 'Recalled' },
                    { state: 'Sent', to: 'Recalled', outcome: 'Recalled' },
                ],
            }),
        },
    });
    await rejects(async () => findCase(suite, 'pre-drain').run(), /Dispatch.Settled#settled violated at familyQuiescence/);
    expect(ruleScenarioSummary(suite)[0]?.refusedDeliveries).toContainEqual({ item: item.id, policy, rule: competing.rule });

    const unverifiable = generatedSuite({ ...settled, holds: () => true }, adapter, [policy], {
        clauses: [{ ...competing, when: () => undefined }],
        commands: { [recall]: eligible('Waiting', 'Recalled', { competing: [competing.rule] }) },
    });
    const entry = findCase(unverifiable, 'first alone');
    await entry.run();
    expect(entry.unsupportedReason?.()).toStartWith(`refused for could not check ${competing.rule}`);
});
