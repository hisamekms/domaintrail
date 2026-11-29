// oxlint-disable typescript/no-unsafe-type-assertion -- These tests deliberately create malformed transitions and specs to verify runtime guards.
import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { ModelBasedError, modelBased, pureAdapter, type ModelAdapter, type ModelBasedOptions } from 'domaintrail/testing';
import { Sales } from '../generated/domain/index.js';
import { err } from '../generated/domain/_runtime.js';
import { Sales as SalesTests } from '../generated/domain/tests/index.js';
import { customerCommands } from './domain/customer-commands.js';
import { orderCommands } from './domain/order-commands.js';

type Order = Sales.Order;
type Id = Sales.Order['id'];
type Transition = Sales.OrderTransition;
type Adapter = ModelAdapter<Order, Id, Transition>;

function isAddItemParams(value: unknown): value is Sales.AddItemOrderParams {
    return typeof value === 'object' && value !== null && 'item' in value && typeof value.item === 'object' && value.item !== null && 'sku' in value.item;
}

function isCancelParams(value: unknown): value is Sales.CancelOrderParams {
    return typeof value === 'object' && value !== null && 'reason' in value && (value.reason === 'Other' || value.reason === 'Requested');
}

function isOrderResult(value: unknown): value is Transition['result'] {
    return typeof value === 'object' && value !== null && 'ok' in value && typeof value.ok === 'boolean';
}

function adapter(
    mutate?: (command: string, aggregate: Order) => Order,
    rejectAddItem = false,
    omitRefund = false,
    drift = false,
    override?: (command: string, before: Order | undefined, params: unknown) => unknown,
    hooks?: {
        readonly throwOn?: string;
        readonly reset?: () => void;
        readonly beforeExecute?: (
            command: string,
            params: unknown,
            id: Id | undefined,
            store: Map<Id, Order>,
            published: unknown[],
        ) => Transition['result'] | undefined;
    },
): Adapter {
    const store = new Map<Id, Order>();
    let published: unknown[] = [];
    let snapshots = 0;
    return {
        async reset() {
            store.clear();
            published = [];
            snapshots = 0;
            hooks?.reset?.();
        },
        async execute(command, params, id) {
            const before = id === undefined ? undefined : store.get(id);
            if (hooks?.throwOn === command) throw new Error(`adapter exploded in ${command}`);
            const hooked = hooks?.beforeExecute?.(command, params, id, store, published);
            if (hooked !== undefined) return hooked;
            if (command === 'addItem' && rejectAddItem && isAddItemParams(params)) return err({ type: 'Sales.DuplicateSku', sku: params.item.sku });
            const overridden = override?.(command, before, params);
            if (overridden !== undefined) {
                if (!isOrderResult(overridden)) throw new Error(`Invalid overridden Order result from ${command}`);
                if (overridden.ok) {
                    const aggregate = SalesTests.OrderModelSpec.aggregateOf(overridden);
                    store.set(SalesTests.OrderModelSpec.idOf(aggregate), aggregate);
                    published.push(...SalesTests.OrderModelSpec.eventsOf(overridden));
                }
                return overridden;
            }
            const modelCommand = SalesTests.OrderModelSpec.commands[command as keyof typeof SalesTests.OrderModelSpec.commands];
            if (modelCommand && !modelCommand.create && before !== undefined && !modelCommand.available(before)) {
                const unavailable = {
                    ok: false,
                    error: {
                        type: 'CommandUnavailable',
                        aggregate: 'Sales.Order',
                        command,
                        state: before.state,
                        expected: [],
                    },
                };
                if (!isOrderResult(unavailable)) throw new Error(`Invalid unavailable result for ${command}`);
                return unavailable;
            }
            const implementation = Reflect.get(orderCommands, command);
            if (typeof implementation !== 'function') throw new Error(`Unknown Order command ${command}`);
            const args = command === 'place' ? [params] : [before, params];
            const raw = override?.(command, before, params) ?? Reflect.apply(implementation, undefined, args);
            if (!isOrderResult(raw)) throw new Error(`Invalid Order result from ${command}`);
            const result = raw;
            if (result.ok) {
                const aggregate = SalesTests.OrderModelSpec.aggregateOf(result);
                const stored = mutate?.(command, aggregate) ?? aggregate;
                store.set(SalesTests.OrderModelSpec.idOf(stored), stored);
                const emitted = SalesTests.OrderModelSpec.eventsOf(result);
                published.push(
                    ...(omitRefund
                        ? emitted.filter((event) => !(typeof event === 'object' && event !== null && 'type' in event && event.type === 'Sales.RefundRequested'))
                        : emitted),
                );
            }
            return result;
        },
        async snapshot(id) {
            const aggregate = store.get(id);
            snapshots += 1;
            if (drift && snapshots === 3 && aggregate?.state === 'Draft') return { ...aggregate, note: 'drift' };
            return aggregate;
        },
        async drainEvents() {
            const drained = published;
            published = [];
            return drained;
        },
    };
}

async function expectMbtFailure(run: () => Promise<unknown>, kind: string): Promise<ModelBasedError> {
    let failure: unknown;
    try {
        await run();
    } catch (error) {
        failure = error;
    }
    expect(failure).toBeInstanceOf(ModelBasedError);
    const mbt = failure as ModelBasedError;
    const caught = mbt.mbt.violations.some(
        (violation) =>
            typeof violation === 'object' &&
            violation !== null &&
            'kind' in violation &&
            (violation.kind === kind ||
                (kind === 'rejection' && ['availability', 'requires', 'oracle', 'rejection-side-effect'].includes(String(violation.kind)))),
    );
    if (!caught) throw new Error(`Expected ${kind}, found ${JSON.stringify(mbt.mbt)}: ${mbt.message}`);
    return mbt;
}

describe('generated Order model against bound decisions', () => {
    test('replay paths require an explicit property', async () => {
        let failure: unknown;
        try {
            await modelBased(SalesTests.OrderModelSpec, adapter(), { path: '0:1', seed: 55 });
        } catch (error) {
            failure = error;
        }
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toContain('replay path requires a property');
    });

    test('reset failures use the active property seed and a fresh run trace', async () => {
        const resetFailure: Adapter = {
            ...adapter(),
            async reset() {
                throw new Error('reset failed in active property');
            },
        };
        let failure: unknown;
        try {
            await modelBased(SalesTests.OrderModelSpec, resetFailure, { property: 'rejections', seed: 911, runs: 1 });
        } catch (error) {
            failure = error;
        }
        expect(failure).toBeInstanceOf(ModelBasedError);
        expect((failure as ModelBasedError).mbt.seed).toBe(912);
        expect((failure as ModelBasedError).mbt.property).toBe('rejections');
        expect((failure as ModelBasedError).mbt.sequence).toEqual([]);
        expect((failure as Error).message).toContain('seed 912');
    });

    test('reset errors during shrinking do not reuse the previous run trace', async () => {
        let noteMutated = false;
        const base = adapter((command, aggregate) => {
            if (command !== 'changeNote') return aggregate;
            noteMutated = true;
            return { ...aggregate, note: undefined };
        });
        const failsAfterCounterexample: Adapter = {
            ...base,
            async reset() {
                if (noteMutated) throw new Error('reset after counterexample');
                await base.reset();
            },
        };
        let failure: unknown;
        try {
            await modelBased(SalesTests.OrderModelSpec, failsAfterCounterexample, { property: 'sequences', seed: 12, runs: 100 });
        } catch (error) {
            failure = error;
        }
        expect(failure).toBeInstanceOf(ModelBasedError);
        expect((failure as Error).message).toContain('reset after counterexample');
        expect((failure as ModelBasedError).mbt.sequence).toEqual([]);
        expect((failure as ModelBasedError).mbt.violations).toEqual([]);
    });

    test('pureAdapter calls the generated decisions and passes both model properties', async () => {
        const details: Parameters<NonNullable<ModelBasedOptions['onRunDetails']>>[0][] = [];
        await modelBased(SalesTests.OrderModelSpec, pureAdapter(orderCommands, SalesTests.OrderModelSpec), {
            seed: 81,
            runs: 50,
            maxCommands: 12,
            weights: { addItem: 3 },
            onRunDetails: (runDetails) => details.push(runDetails),
        });
        expect(details.map((detail) => detail.property)).toEqual(['sequences', 'rejections']);
        const rejectionDetails = details.find((detail) => detail.property === 'rejections')!;
        expect(details.every((detail) => detail.weights.addItem === 3 && detail.weights.place === 1)).toBe(true);
        expect(details.every((detail) => Number.isFinite(detail.createSuccessRatio) && Number.isFinite(detail.effectiveStepRatio))).toBe(true);
        expect(rejectionDetails.propertyB.attempts).toBeGreaterThan(0);
        expect(rejectionDetails.propertyB.pre).toBeGreaterThan(0);
        expect(rejectionDetails.propertyB.pre + rejectionDetails.propertyB.skipped).toBe(rejectionDetails.propertyB.attempts);
        expect(rejectionDetails.propertyB.preRatio).toBeGreaterThan(0);
    });

    test('stateless Customer specs use the actual aggregate result key for outcomes', async () => {
        const report = await modelBased(SalesTests.CustomerModelSpec, pureAdapter(customerCommands, SalesTests.CustomerModelSpec), { property: 'sequences' });
        expect(report.coverage.filter((item) => item.kind === 'transition')).not.toHaveLength(0);
        expect(report.coverage.filter((item) => item.kind === 'transition' && item.status !== 'verified')).toEqual([]);
        expect(report.coverage.some((item) => item.id === 'register:create->Customer:*' && item.status === 'verified')).toBe(true);
    });

    test('an in-memory store adapter passes end to end', async () => {
        await modelBased(SalesTests.OrderModelSpec, adapter(), { seed: 72, runs: 50, maxCommands: 12 });
    });

    test('supports multiple create commands and skips duplicate IDs for a unique-constraint adapter', async () => {
        const params = fc.sample(SalesTests.OrderModelSpec.commands.place.params, { seed: 88, numRuns: 1 })[0]!;
        const commands = {
            ...SalesTests.OrderModelSpec.commands,
            place: { ...SalesTests.OrderModelSpec.commands.place, params: fc.constant(params) },
            placeAgain: { ...SalesTests.OrderModelSpec.commands.place, params: fc.constant(params) },
        };
        const spec = {
            ...SalesTests.OrderModelSpec,
            commands,
            isTransition: (value: unknown): value is Transition =>
                typeof value === 'object' && value !== null && 'command' in value && 'params' in value && 'result' in value,
            validate: () => ({ ok: true, violations: [] }),
        } as unknown as typeof SalesTests.OrderModelSpec;
        const base = adapter();
        let duplicateFactoryCalls = 0;
        const inserted = new Set<Id>();
        const unique: Adapter = {
            ...base,
            async reset() {
                inserted.clear();
                await base.reset();
            },
            async execute(command, params, id) {
                const candidate = commands[command as keyof typeof commands]?.idFromParams?.(params as never) as Id | undefined;
                if (candidate !== undefined && inserted.has(candidate)) {
                    duplicateFactoryCalls++;
                    throw new Error(`duplicate create for ${candidate}`);
                }
                const result = await base.execute(command === 'placeAgain' ? 'place' : command, params, id);
                if (candidate !== undefined && result.ok) inserted.add(candidate);
                return result;
            },
        };
        await modelBased(spec, unique, { property: 'sequences', seed: 88, runs: 10, maxCommands: 8 });
        expect(duplicateFactoryCalls).toBe(0);
    });

    test('correct unique-constraint adapter passes the rejection property', async () => {
        const base = adapter();
        const inserted = new Set<Id>();
        const uniqueConstraint: Adapter = {
            ...base,
            async reset() {
                inserted.clear();
                await base.reset();
            },
            async execute(command, params, id) {
                if (SalesTests.OrderModelSpec.commands[command as keyof typeof SalesTests.OrderModelSpec.commands]?.create) {
                    const candidate = SalesTests.OrderModelSpec.commands[command as keyof typeof SalesTests.OrderModelSpec.commands]!.idFromParams?.(
                        params as never,
                    ) as Id | undefined;
                    if (candidate !== undefined && inserted.has(candidate)) throw new Error(`unique constraint rejected duplicate ${candidate}`);
                    const result = await base.execute(command, params, id);
                    if (candidate !== undefined && result.ok) inserted.add(candidate);
                    return result;
                }
                return base.execute(command, params, id);
            },
        };
        await modelBased(SalesTests.OrderModelSpec, uniqueConstraint, { property: 'rejections', seed: 77, runs: 30, maxCommands: 12 });
    });

    test('reordered Order commands catch addItem accepted when Confirmed on fixed rejection seeds', async () => {
        const source = SalesTests.OrderModelSpec.commands;
        const reorderedSpec = {
            ...SalesTests.OrderModelSpec,
            commands: {
                place: source.place,
                cancel: source.cancel,
                changeNote: source.changeNote,
                confirm: source.confirm,
                addItem: source.addItem,
            },
        } as typeof SalesTests.OrderModelSpec;
        const confirmedAddItemMutant = (command: string, before: Order | undefined, params: unknown): unknown =>
            command === 'addItem' && before?.state === 'Confirmed' && isAddItemParams(params)
                ? {
                      ok: true,
                      value: { Confirmed: { aggregate: { ...before, items: [...before.items, params.item] }, events: {} } },
                  }
                : undefined;
        for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
            let triggered = 0;
            const observed = (command: string, before: Order | undefined, params: unknown): unknown => {
                const result = confirmedAddItemMutant(command, before, params);
                if (result !== undefined) triggered++;
                return result;
            };
            let failure: ModelBasedError;
            try {
                failure = await expectMbtFailure(
                    () =>
                        modelBased(reorderedSpec, adapter(undefined, false, false, false, observed), {
                            property: 'rejections',
                            seed,
                            maxCommands: 20,
                            weights: { addItem: 8, confirm: 2 },
                        }),
                    'rejection',
                );
            } catch (error) {
                throw new Error(`Reordered addItem mutant survived fixed seed ${seed} (triggers ${triggered}): ${String(error)}`);
            }
            expect(triggered).toBeGreaterThan(0);
            expect(failure.mbt.property).toBe('rejections');
        }
        // The valid-sequence property skips unavailable commands by design; reordered commands still pass for the correct adapter.
        for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
            await modelBased(reorderedSpec, adapter(), { property: 'sequences', seed });
        }
    }, 30000);

    test('failure details identify and replay the shrunk counterexample', async () => {
        const broken = adapter((_command, aggregate) => ({ ...aggregate, note: undefined }));
        const first = await expectMbtFailure(() => modelBased(SalesTests.OrderModelSpec, broken, { seed: 12, runs: 50 }), 'persistence');
        expect(first.mbt.property).toBe('sequences');
        expect(first.mbt.path).toBeDefined();
        expect(first.mbt.sequence.length).toBeGreaterThan(0);
        const firstStep = first.mbt.sequence[0];
        expect(typeof firstStep).toBe('object');
        if (typeof firstStep === 'object' && firstStep !== null) {
            expect('command' in firstStep).toBe(true);
            expect('id' in firstStep).toBe(true);
        }
        expect(first.mbt.violations).toHaveLength(1);
        expect(first.message).toContain(`seed ${first.mbt.seed}`);
        expect(first.message).toContain(`path ${first.mbt.path?.slice(0, 200)}`);
        expect(first.message).toContain('Sequence:');
        expect(first.message).toContain('Violations:');
        const replay = await expectMbtFailure(
            () => modelBased(SalesTests.OrderModelSpec, broken, { property: first.mbt.property, seed: first.mbt.seed, path: first.mbt.path }),
            'persistence',
        );
        expect(replay.mbt.sequence).toEqual(first.mbt.sequence);
        expect(replay.mbt.violations).toEqual(first.mbt.violations);

        const duplicateSku = adapter(undefined, false, false, false, (command, before, params) =>
            command === 'addItem' && before?.state === 'Draft' && isAddItemParams(params) && before.items.some((item) => item.sku === params.item.sku)
                ? {
                      ok: true,
                      value: {
                          Draft: {
                              aggregate: { ...before, items: [...before.items, params.item] },
                              events: {},
                          },
                      },
                  }
                : undefined,
        );
        const rejectedFailure = await expectMbtFailure(
            () => modelBased(SalesTests.OrderModelSpec, duplicateSku, { property: 'rejections', seed: 5, runs: 100 }),
            'rejection',
        );
        const rejectedReplay = await expectMbtFailure(
            () =>
                modelBased(SalesTests.OrderModelSpec, duplicateSku, { property: 'rejections', seed: rejectedFailure.mbt.seed, path: rejectedFailure.mbt.path }),
            'rejection',
        );
        expect(rejectedReplay.mbt.sequence).toEqual(rejectedFailure.mbt.sequence);
        expect(rejectedReplay.mbt.violations).toEqual(rejectedFailure.mbt.violations);
    });

    test('shrinks real Order mutants to short counterexamples across fixed seeds', async () => {
        const mutants: readonly [string, 'sequences' | 'rejections', number, (command: string, before: Order | undefined, params: unknown) => unknown][] = [
            ['note drop', 'sequences', 2, () => undefined],
            [
                'addItem when Confirmed',
                'rejections',
                5,
                (command, before, params) =>
                    command === 'addItem' && before?.state === 'Confirmed' && isAddItemParams(params)
                        ? { ok: true, value: { Confirmed: { aggregate: { ...before, items: [...before.items, params.item] }, events: {} } } }
                        : undefined,
            ],
            [
                'duplicate SKU',
                'rejections',
                5,
                (command, before, params) =>
                    command === 'addItem' && before?.state === 'Draft' && isAddItemParams(params) && before.items.some((item) => item.sku === params.item.sku)
                        ? { ok: true, value: { Draft: { aggregate: { ...before, items: [...before.items, params.item] }, events: {} } } }
                        : undefined,
            ],
        ];
        for (const [name, property, maxSteps, mutant] of mutants) {
            for (let seed = 1; seed <= 10; seed++) {
                let triggered = 0;
                const noteDropAdapter = adapter((command, aggregate) => {
                    if (command === 'changeNote') triggered++;
                    return command === 'changeNote' ? { ...aggregate, note: undefined } : aggregate;
                });
                const failure = await expectMbtFailure(
                    () =>
                        modelBased(
                            SalesTests.OrderModelSpec,
                            name === 'note drop'
                                ? noteDropAdapter
                                : adapter(undefined, false, false, false, (command, before, params) => {
                                      const result = mutant(command, before, params);
                                      if (result !== undefined) triggered++;
                                      return result;
                                  }),
                            { property, seed },
                        ),
                    property === 'sequences' ? 'persistence' : 'rejection',
                );
                expect(triggered).toBeGreaterThan(0);
                expect(failure.mbt.sequence.length).toBeLessThanOrEqual(maxSteps);
                expect(failure.mbt.sequence.some((step) => typeof step === 'object' && step !== null && 'command' in step)).toBe(true);
                if (name === 'note drop')
                    expect(
                        failure.mbt.sequence.some((step) => typeof step === 'object' && step !== null && 'command' in step && step.command === 'changeNote'),
                    ).toBe(true);
            }
        }
    }, 30000);

    test('requires external checks before starting a run', async () => {
        let reset = false;
        const missingChecks = { ...SalesTests.OrderModelSpec, checksRequired: true, checks: undefined };
        let error: unknown;
        try {
            await modelBased(missingChecks, {
                ...adapter(),
                async reset() {
                    reset = true;
                },
            });
        } catch (caught) {
            error = caught;
        }
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain('requires external checks');
        expect(reset).toBe(false);
    });

    test('strict adapter exceptions retain the exact throwing run trace', async () => {
        let failure: unknown;
        try {
            await modelBased(SalesTests.OrderModelSpec, adapter(undefined, false, false, false, undefined, { throwOn: 'addItem' }), {
                property: 'sequences',
                seed: 911,
                runs: 100,
                maxCommands: 20,
            });
        } catch (error) {
            failure = error;
        }
        expect(failure).toBeInstanceOf(ModelBasedError);
        const mbt = (failure as ModelBasedError).mbt;
        expect(mbt.sequence.some((step) => typeof step === 'object' && step !== null && 'command' in step && step.command === 'addItem')).toBe(true);
        expect((failure as Error).message).toContain('adapter exploded in addItem');
    });

    test('rejected command mutations to another aggregate and rejected creates are detected', async () => {
        const rejectedTransitions = {
            ...SalesTests.OrderModelSpec.commands,
            addItem: {
                ...SalesTests.OrderModelSpec.commands.addItem,
                requires: (aggregate: Order | undefined, params: Sales.AddItemOrderParams) =>
                    aggregate?.state === 'Draft' && aggregate.items.some((item) => item.sku === params.item.sku) ? 'duplicate SKU' : undefined,
            },
        };
        const unavailableSpec = { ...SalesTests.OrderModelSpec, commands: rejectedTransitions } as typeof SalesTests.OrderModelSpec;
        const crossAggregate = adapter(undefined, false, false, false, undefined, {
            beforeExecute(command, _params, id, store) {
                if (command !== 'addItem' || !id || !isAddItemParams(_params)) return undefined;
                const current = store.get(id);
                if (!current?.items.some((item) => item.sku === _params.item.sku)) return undefined;
                const otherId = [...store.keys()].find((candidate) => candidate !== id);
                if (otherId) {
                    const other = store.get(otherId)!;
                    store.set(otherId, { ...other, note: 'mutated by rejected command' });
                }
                return err({ type: 'Sales.DuplicateSku', sku: _params.item.sku }) as unknown as Transition['result'];
            },
        });
        const otherFailure = await expectMbtFailure(
            () => modelBased(unavailableSpec, crossAggregate, { property: 'rejections', seed: 128, runs: 100, maxCommands: 20, weights: { place: 8 } }),
            'rejection',
        );
        expect(otherFailure.mbt.violations.some((violation) => typeof violation === 'object' && violation !== null && 'id' in violation)).toBe(true);
        expect(
            otherFailure.mbt.violations.some(
                (violation) => typeof violation === 'object' && violation !== null && 'kind' in violation && violation.kind === 'rejection-side-effect',
            ),
        ).toBe(true);

        const rejectedCreateSpec = {
            ...SalesTests.OrderModelSpec,
            commands: {
                place: SalesTests.OrderModelSpec.commands.place,
                rejectedCreate: { ...SalesTests.OrderModelSpec.commands.place, available: () => false },
            },
            isTransition: (value: unknown): value is Transition =>
                typeof value === 'object' && value !== null && 'command' in value && 'params' in value && 'result' in value,
            validate: () => ({ ok: true, violations: [] }),
        };
        const strayCreate = adapter(undefined, false, false, false, undefined, {
            beforeExecute(command, params, _id, store) {
                if (command !== 'rejectedCreate' || typeof params !== 'object' || params === null || !('id' in params) || !('customer' in params))
                    return undefined;
                const aggregate = { state: 'Draft', id: params.id, customer: params.customer, items: [] } as Order;
                store.set(aggregate.id, aggregate);
                return err({ type: 'Sales.DuplicateSku', sku: '' }) as unknown as Transition['result'];
            },
        });
        await expectMbtFailure(() => modelBased(rejectedCreateSpec, strayCreate, { property: 'rejections', seed: 23, runs: 1 }), 'stray-change');
    }, 15000);

    test('validates command weights, reports disabled commands, and handles very large weights', async () => {
        let unknownWeight: unknown;
        try {
            await modelBased(SalesTests.OrderModelSpec, adapter(), { weights: { typo: 1 } });
        } catch (error) {
            unknownWeight = error;
        }
        expect(unknownWeight).toBeInstanceOf(Error);
        expect((unknownWeight as Error).message).toContain('Valid command names: place, addItem, confirm, cancel, changeNote');

        let disabledError: unknown;
        try {
            await modelBased(SalesTests.OrderModelSpec, adapter(), { property: 'sequences', weights: { place: 0 }, runs: 2 });
        } catch (error) {
            disabledError = error;
        }
        expect(disabledError).toBeInstanceOf(ModelBasedError);
        expect((disabledError as Error).message).toContain('excluded by weights of 0');
        expect((disabledError as Error).message).toContain('place');

        const largeWeights = Object.fromEntries(Object.keys(SalesTests.OrderModelSpec.commands).map((name) => [name, Number.MAX_VALUE]));
        await modelBased(SalesTests.OrderModelSpec, pureAdapter(orderCommands, SalesTests.OrderModelSpec), {
            property: 'sequences',
            runs: 10,
            maxCommands: 8,
            weights: largeWeights,
        });
    });

    test('vacuous properties fail with a reason and a disable option', async () => {
        const noTransition = {
            ...SalesTests.OrderModelSpec,
            commands: { place: { ...SalesTests.OrderModelSpec.commands.place } },
        };
        let sequencesError: unknown;
        try {
            await modelBased(noTransition, adapter(), { property: 'sequences', seed: 2, runs: 10 });
        } catch (error) {
            sequencesError = error;
        }
        expect(sequencesError).toBeInstanceOf(ModelBasedError);
        expect((sequencesError as Error).message).toContain('zero effective cases');
        expect((sequencesError as Error).message).toContain('no transition commands were defined');
        expect((sequencesError as Error).message).toContain("property: 'rejections'");

        const noInvalid = {
            ...SalesTests.OrderModelSpec,
            commands: Object.fromEntries(
                Object.entries(SalesTests.OrderModelSpec.commands).map(([name, command]) => [name, { ...command, available: () => true, requires: undefined }]),
            ),
        } as unknown as typeof SalesTests.OrderModelSpec;
        let rejectionError: unknown;
        try {
            await modelBased(noInvalid, adapter(), { property: 'rejections', seed: 3, runs: 20 });
        } catch (error) {
            rejectionError = error;
        }
        expect(rejectionError).toBeInstanceOf(ModelBasedError);
        expect((rejectionError as Error).message).toContain('no invalid candidate was generated');
        expect((rejectionError as Error).message).toContain("property: 'sequences'");

        const noCreateSuccess = {
            ...SalesTests.OrderModelSpec,
            commands: {
                ...SalesTests.OrderModelSpec.commands,
                place: { ...SalesTests.OrderModelSpec.commands.place, available: () => false },
            },
        };
        let noCreateSuccessError: unknown;
        try {
            await modelBased(noCreateSuccess, adapter(), { property: 'sequences', seed: 4, runs: 10 });
        } catch (error) {
            noCreateSuccessError = error;
        }
        expect(noCreateSuccessError).toBeInstanceOf(ModelBasedError);
        expect((noCreateSuccessError as Error).message).toContain('no create command succeeded');

        const noFactories = { ...SalesTests.OrderModelSpec, commands: {} } as unknown as typeof SalesTests.OrderModelSpec;
        let noFactoriesError: unknown;
        try {
            await modelBased(noFactories, adapter(), { property: 'sequences', seed: 5, runs: 10 });
        } catch (error) {
            noFactoriesError = error;
        }
        expect(noFactoriesError).toBeInstanceOf(ModelBasedError);
        expect((noFactoriesError as Error).message).toContain('no create command was defined');
    });

    test('keeps and marks no-op steps in the reported trace', async () => {
        const commands = {
            place: SalesTests.OrderModelSpec.commands.place,
            changeNote: { ...SalesTests.OrderModelSpec.commands.changeNote, params: (await import('fast-check')).constant({ note: 'same' }) },
        };
        const spec = { ...SalesTests.OrderModelSpec, commands };
        let notes = 0;
        let failure: unknown;
        try {
            await modelBased(
                spec,
                adapter(undefined, false, false, false, undefined, {
                    beforeExecute(command) {
                        if (command === 'changeNote' && ++notes === 3) throw new Error('after no-op');
                        return undefined;
                    },
                    reset() {
                        notes = 0;
                    },
                }),
                { property: 'sequences', seed: 421, runs: 100, maxCommands: 20 },
            );
        } catch (error) {
            failure = error;
        }
        expect(failure).toBeInstanceOf(ModelBasedError);
        const sequence = (failure as ModelBasedError).mbt.sequence;
        expect(sequence.some((step) => typeof step === 'object' && step !== null && 'noOp' in step && step.noOp === true)).toBe(true);
    });

    test('kills persistence, rejected command, and missing publication mutants', async () => {
        await expectMbtFailure(
            () =>
                modelBased(
                    SalesTests.OrderModelSpec,
                    adapter((_command, aggregate) => ({ ...aggregate, note: undefined })),
                    { seed: 12, runs: 50 },
                ),
            'persistence',
        );
        await expectMbtFailure(
            () =>
                modelBased(
                    SalesTests.OrderModelSpec,
                    adapter((command, aggregate) => (command === 'confirm' ? { ...aggregate, items: [] } : aggregate)),
                    { seed: 12, runs: 50 },
                ),
            'persistence',
        );
        const oracleFailure = await expectMbtFailure(() => modelBased(SalesTests.OrderModelSpec, adapter(undefined, true), { seed: 42, runs: 50 }), 'oracle');
        expect(oracleFailure.mbt.violations.some((violation) => typeof violation === 'object' && violation !== null && 'site' in violation)).toBe(true);
        await expectMbtFailure(
            () => modelBased(SalesTests.OrderModelSpec, adapter(undefined, false, true), { seed: 91, runs: 100, maxCommands: 16 }),
            'events-published',
        );
        await expectMbtFailure(
            () => modelBased(SalesTests.OrderModelSpec, adapter(undefined, false, false, true), { seed: 33, runs: 100, maxCommands: 20 }),
            'drift',
        );

        const unavailableSpec = {
            ...SalesTests.OrderModelSpec,
            commands: {
                place: SalesTests.OrderModelSpec.commands.place,
                addItem: { ...SalesTests.OrderModelSpec.commands.addItem, available: () => false },
            },
        };
        await expectMbtFailure(() => modelBased(unavailableSpec, adapter(), { property: 'rejections', seed: 33, runs: 1 }), 'rejection');
    });

    test('rejects invalid commands across reachable states', async () => {
        const success = (state: string, aggregate: unknown, events: Record<string, unknown> = {}): unknown => ({
            ok: true,
            value: { [state]: { aggregate, events } },
        });
        const mutants: readonly [string, (command: string, before: Order | undefined, params: unknown) => unknown][] = [
            [
                'cancel Other without note',
                (command, before, params) =>
                    command === 'cancel' &&
                    before !== undefined &&
                    before.state !== 'Cancelled' &&
                    before.note === undefined &&
                    isCancelParams(params) &&
                    params.reason === 'Other'
                        ? success(
                              'Cancelled',
                              { ...before, state: 'Cancelled', reason: 'Other' },
                              { 'Sales.OrderCancelled': { type: 'Sales.OrderCancelled', orderId: before.id, reason: 'Other' } },
                          )
                        : undefined,
            ],
            [
                'accept duplicate SKU',
                (command, before, params) =>
                    command === 'addItem' && before?.state === 'Draft' && isAddItemParams(params) && before.items.some((item) => item.sku === params.item.sku)
                        ? success('Draft', { ...before, items: [...before.items, params.item] })
                        : undefined,
            ],
            [
                'add item when Confirmed',
                (command, before, params) =>
                    command === 'addItem' && before?.state === 'Confirmed' && isAddItemParams(params)
                        ? success('Confirmed', { ...before, items: [...before.items, params.item] })
                        : undefined,
            ],
            [
                'change note when Cancelled',
                (command, before, params) =>
                    command === 'changeNote' && before?.state === 'Cancelled' && typeof params === 'object' && params !== null && 'note' in params
                        ? success('Cancelled', { ...before, note: params.note })
                        : undefined,
            ],
        ];
        for (const [name, override] of mutants) {
            for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
                let details: Parameters<NonNullable<ModelBasedOptions['onRunDetails']>>[0] | undefined;
                let triggered = 0;
                const observedOverride = (command: string, before: Order | undefined, params: unknown): unknown => {
                    const result = override(command, before, params);
                    if (result !== undefined) triggered++;
                    return result;
                };
                const failure = await expectMbtFailure(
                    () =>
                        modelBased(SalesTests.OrderModelSpec, adapter(undefined, false, false, false, observedOverride), {
                            property: 'rejections',
                            seed,
                            onRunDetails: (runDetails) => {
                                details = runDetails;
                            },
                        }),
                    'rejection',
                ).catch((error: unknown) => {
                    throw new Error(`Mutant ${name} survived (${triggered} triggers): ${String(error)} DETAILS ${JSON.stringify(details)}`);
                });
                expect(triggered).toBeGreaterThan(0);
                expect(failure.mbt.property).toBe('rejections');
                const finalStep = failure.mbt.sequence.at(-1);
                expect(typeof finalStep).toBe('object');
                if (typeof finalStep === 'object' && finalStep !== null) expect('command' in finalStep).toBe(true);
            }
        }
    }, 30000);

    test('rejection generation reaches fresh, deep, and optional-field cases across fixed seeds', async () => {
        const success = (state: string, aggregate: unknown): unknown => ({ ok: true, value: { [state]: { aggregate, events: {} } } });
        const scenarios: readonly [
            string,
            typeof SalesTests.OrderModelSpec,
            number | undefined,
            (command: string, before: Order | undefined, params: unknown) => unknown,
        ][] = [
            [
                'empty confirm',
                SalesTests.OrderModelSpec,
                undefined,
                (command, before) =>
                    command === 'confirm' && before?.state === 'Draft' && before.items.length === 0
                        ? success('Confirmed', { ...before, state: 'Confirmed' })
                        : undefined,
            ],
            [
                'duplicate SKU at seven items',
                SalesTests.OrderModelSpec,
                200,
                (command, before, params) =>
                    command === 'addItem' &&
                    before?.state === 'Draft' &&
                    before.items.length >= 7 &&
                    isAddItemParams(params) &&
                    before.items.some((item) => item.sku === params.item.sku)
                        ? success('Draft', { ...before, items: [...before.items, params.item] })
                        : undefined,
            ],
            [
                'addItem when Confirmed with seven items',
                SalesTests.OrderModelSpec,
                200,
                (command, before, params) =>
                    command === 'addItem' && before?.state === 'Confirmed' && before.items.length >= 7 && isAddItemParams(params)
                        ? success('Confirmed', { ...before, items: [...before.items, params.item] })
                        : undefined,
            ],
            [
                'wrong error type for currency mismatch',
                SalesTests.OrderModelSpec,
                undefined,
                (command, before, params) => {
                    if (
                        command === 'addItem' &&
                        before?.state === 'Draft' &&
                        before.items.length > 0 &&
                        isAddItemParams(params) &&
                        before.items.every((item) => item.sku !== params.item.sku) &&
                        before.items.some((item) => item.unitPrice.currency !== params.item.unitPrice.currency)
                    )
                        return err({ type: 'Sales.DuplicateSku', sku: params.item.sku });
                    return undefined;
                },
            ],
        ];
        for (const [name, spec, runs, mutant] of scenarios) {
            const deepCase = name.includes('seven items');
            for (let seed = 1; seed <= 10; seed++) {
                let triggered = 0;
                let maxItems = 0;
                let addAtSeven = 0;
                let confirmAtSeven = 0;
                const failure = await expectMbtFailure(
                    () =>
                        modelBased(
                            spec,
                            adapter(
                                undefined,
                                false,
                                false,
                                false,
                                (command, before, params) => {
                                    const result = mutant(command, before, params);
                                    if (result !== undefined) triggered++;
                                    return result;
                                },
                                {
                                    beforeExecute(command, _params, _id, store) {
                                        const before = _id === undefined ? undefined : store.get(_id);
                                        if (command === 'addItem' && before !== undefined && before.items.length >= 7) addAtSeven++;
                                        if (command === 'confirm' && before?.state === 'Draft' && before.items.length >= 7) confirmAtSeven++;
                                        for (const value of store.values()) maxItems = Math.max(maxItems, value.items.length);
                                        return undefined;
                                    },
                                },
                            ),
                            {
                                property: 'rejections',
                                seed,
                                endOnFailure: true,
                                ...(deepCase
                                    ? { runs: name.startsWith('addItem when Confirmed') ? 100 : 20, maxCommands: 30 }
                                    : { runs: runs ?? 20, maxCommands: 12 }),
                                ...(deepCase
                                    ? {
                                          weights: name.startsWith('addItem when Confirmed')
                                              ? { place: 0.000001, addItem: 128, confirm: 8, cancel: 0, changeNote: 0 }
                                              : { place: 0.000001, addItem: 32 },
                                      }
                                    : {}),
                                ...(name === 'empty confirm' ? { weights: { confirm: 8 } } : {}),
                                ...(name === 'wrong error type for currency mismatch' ? { runs: 50, weights: { addItem: 8 } } : {}),
                            },
                        ),
                    'rejection',
                ).catch((error: unknown) => {
                    throw new Error(
                        `${name} mutant survived seed ${seed} (triggers ${triggered}, confirmsAtSeven ${confirmAtSeven}, maxItems ${maxItems}, addAtSeven ${addAtSeven}): ${String(error)}`,
                    );
                });
                if (triggered === 0) throw new Error(`${name} failure did not reach mutant for seed ${seed} (maxItems ${maxItems}, addAtSeven ${addAtSeven})`);
                expect(failure.mbt.property).toBe('rejections');
            }
        }
    }, 60000);

    test('explores useful Order sequences across aggregates', async () => {
        const base = adapter();
        const traces: { command: string; id: Id | undefined; before: Order | undefined; after: Order | undefined }[][] = [];
        let trace: { command: string; id: Id | undefined; before: Order | undefined; after: Order | undefined }[] = [];
        let captured = 0;
        const measured: Adapter = {
            async reset() {
                if (trace.length && captured < 100) {
                    traces.push(trace);
                    captured++;
                }
                trace = [];
                await base.reset();
            },
            async execute(command, params, id) {
                const before = id === undefined ? undefined : await base.snapshot(id);
                const result = await base.execute(command, params, id);
                const after = result.ok ? SalesTests.OrderModelSpec.aggregateOf(result) : before;
                trace.push({ command, id, before, after });
                return result;
            },
            snapshot: (id) => base.snapshot(id),
            drainEvents: () => base.drainEvents(),
        };
        await modelBased(SalesTests.OrderModelSpec, measured, { seed: 706, runs: 100, maxCommands: 30 });
        if (trace.length && captured < 100) traces.push(trace);
        const nonCreateSteps = traces.map((steps) => steps.filter((step) => step.command !== 'place').length);
        const meanSteps = nonCreateSteps.reduce((sum, steps) => sum + steps, 0) / nonCreateSteps.length;
        const confirmed = traces.filter((steps) => steps.some((step) => step.after?.state === 'Confirmed')).length;
        const cancelledFromConfirmed = traces.filter((steps) => steps.some((step) => step.command === 'cancel' && step.before?.state === 'Confirmed')).length;
        const multipleAggregates = traces.filter((steps) => new Set(steps.filter((step) => step.after).map((step) => step.after!.id)).size >= 2).length;
        expect(traces).toHaveLength(100);
        expect(meanSteps).toBeGreaterThanOrEqual(3);
        expect(confirmed).toBeGreaterThanOrEqual(20);
        expect(cancelledFromConfirmed).toBeGreaterThanOrEqual(20);
        expect(multipleAggregates).toBeGreaterThanOrEqual(50);
    });
});
