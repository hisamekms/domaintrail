// oxlint-disable typescript/no-unsafe-type-assertion -- adapters receive params from generated command arbitraries.
import { describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as fc from 'fast-check';
import { ModelBasedError, formatCoverage, modelBased, type ModelAdapter, type ModelBasedSpec } from 'domaintrail/testing';

type Aggregate = { readonly id: string; readonly state: 'A' | 'B' | 'C' | 'Ghost' | 'Lost' };
type Params = {
    start: { id: string };
    move: Record<string, never>;
    finish: Record<string, never>;
    branch: Record<string, never>;
    gate: Record<string, never>;
    offline: Record<string, never>;
    impossible: Record<string, never>;
};
type Result =
    | { readonly ok: true; readonly value: Record<string, { readonly aggregate: Aggregate }> }
    | { readonly ok: false; readonly error: { readonly type: string } };
type Transition = { readonly command: keyof Params; readonly before?: Aggregate; readonly params: unknown; readonly result: Result };
type Validation = { readonly ok: true } | { readonly ok: false; readonly violations: readonly { readonly id: string; readonly kind: string }[] };

function spec(failFinish = false): ModelBasedSpec<Aggregate, string, Validation, Params, unknown, Transition> {
    const metadata = { requires: [], choice: [], ensures: [], invariant: ['Check:shared-invariant'] } as const;
    const stateCheck = { requires: ['Check:shared:requires:gate'], choice: [], ensures: ['Check:finish'], invariant: [] } as const;
    const branchChecks = {
        requires: [],
        choice: [],
        ensures: ['Check:branchB', 'Check:branchC'],
        invariant: ['Check:branchInvariantB', 'Check:branchInvariantC'],
    } as const;
    return {
        aggregate: 'Coverage.Aggregate',
        states: ['A', 'B', 'C', 'Ghost', 'Lost'],
        commands: {
            start: {
                create: true,
                kind: 'create',
                sourceStates: [],
                outcomes: [{ name: 'A', targetState: 'A' }],
                checkIds: metadata,
                params: fc.constant({ id: 'aggregate-id' }),
                available: (a) => a === undefined,
                idFromParams: (params: { readonly id: string }) => params.id,
            },
            move: {
                create: false,
                kind: 'transition',
                sourceStates: ['A'],
                outcomes: [{ name: 'C', targetState: 'C' }],
                checkIds: metadata,
                params: fc.constant({}),
                available: (a) => a?.state === 'A',
            },
            finish: {
                create: false,
                kind: 'transition',
                sourceStates: ['A'],
                outcomes: [{ name: 'B', targetState: 'B', sourceStates: ['A'], checkIds: { ensures: ['Check:finish'] } }],
                checkIds: stateCheck,
                params: fc.constant({}),
                available: (a) => a?.state === 'A',
                requires: () => undefined,
            },
            branch: {
                create: false,
                kind: 'transition',
                sourceStates: ['A'],
                outcomes: [
                    { name: 'B', targetState: 'B', sourceStates: ['A'], checkIds: { ensures: ['Check:branchB'], invariant: ['Check:branchInvariantB'] } },
                    { name: 'C', targetState: 'C', sourceStates: ['A'], checkIds: { ensures: ['Check:branchC'], invariant: ['Check:branchInvariantC'] } },
                ],
                checkIds: branchChecks,
                params: fc.constant({}),
                available: (a) => a?.state === 'A',
            },
            gate: {
                create: false,
                kind: 'transition',
                sourceStates: ['A'],
                outcomes: [{ name: 'B', targetState: 'B', sourceStates: ['A'] }],
                checkIds: { requires: ['Check:shared:requires:gate'], choice: ['gate'], ensures: [], invariant: [] },
                params: fc.constant({}),
                available: (a) => a?.state === 'A',
                requires: () => 'gate',
            },
            offline: {
                create: false,
                kind: 'transition',
                sourceStates: ['A'],
                outcomes: [{ name: 'A', targetState: 'A', sourceStates: ['A'] }],
                checkIds: { requires: ['Check:offline:requires:gate'], choice: ['offline'], ensures: [], invariant: [] },
                params: fc.constant({}),
                available: () => false,
                requires: () => undefined,
            },
            impossible: {
                create: false,
                kind: 'transition',
                sourceStates: ['Ghost'],
                outcomes: [{ name: 'Lost', targetState: 'Lost', checkIds: { ensures: [], invariant: ['Check:unreachable-source'] } }],
                checkIds: { ...metadata, invariant: ['Check:unreachable-source'] },
                params: fc.constant({}),
                available: (a) => a?.state === 'Ghost',
            },
        },
        idOf: (aggregate) => aggregate.id,
        validate: (transition) =>
            failFinish && transition.command === 'finish' && transition.result.ok
                ? { ok: false, violations: [{ id: 'Check:finish', kind: 'ensures' }] }
                : { ok: true },
        isTransition: (value): value is Transition => typeof value === 'object' && value !== null && 'command' in value && 'result' in value,
        isResult: (value): value is Result => typeof value === 'object' && value !== null && 'ok' in value,
        aggregateOf: (result) => {
            if (!result.ok) throw new Error('aggregate missing');
            return Object.values(result.value)[0]!.aggregate;
        },
        eventsOf: () => [],
        equal: (a, b) => a.id === b.id && a.state === b.state,
    };
}

function adapter(options: { readonly acceptOffline?: boolean } = {}): ModelAdapter<Aggregate, string, Transition> {
    const store = new Map<string, Aggregate>();
    return {
        async reset() {
            store.clear();
        },
        async execute(command, params, id) {
            if (command === 'offline' && options.acceptOffline) {
                const before = store.get(id!);
                return { ok: true, value: { A: { aggregate: before! } } };
            }
            if (command === 'offline' || command === 'impossible') return { ok: false, error: { type: 'CommandUnavailable' } };
            if (command === 'gate') return { ok: false, error: { type: 'gate' } };
            const before = id === undefined ? undefined : store.get(id);
            if (command === 'finish' && before?.state !== 'A') return { ok: false, error: { type: 'CommandUnavailable' } };
            const target =
                command === 'start'
                    ? 'A'
                    : command === 'move'
                      ? 'C'
                      : command === 'finish' || command === 'branch'
                        ? 'B'
                        : command === 'offline'
                          ? 'A'
                          : 'Lost';
            const aggregate = { id: command === 'start' ? (params as { id: string }).id : before!.id, state: target } as Aggregate;
            store.set(aggregate.id, aggregate);
            return { ok: true, value: { [target]: { aggregate } } };
        },
        async snapshot(id) {
            return store.get(id);
        },
        async drainEvents() {
            return [];
        },
    };
}

describe('model-based coverage', () => {
    test('keeps unexecuted kind branches and their evidence unverified', async () => {
        type KindAggregate = { readonly id: string; readonly state: 'A' | 'B' | 'C'; readonly kind: 'X' | 'Y' };
        type KindParams = { make: { id: string }; act: { fail?: boolean }; stay: Record<string, never> };
        type KindResult =
            | { readonly ok: true; readonly value: Record<string, { readonly aggregate: KindAggregate }> }
            | { readonly ok: false; readonly error: { readonly type: string } };
        type KindTransition = { readonly command: keyof KindParams; readonly before?: KindAggregate; readonly params: unknown; readonly result: KindResult };
        type KindViolation = { readonly ok: boolean; readonly violations?: readonly { readonly id: string; readonly kind: string }[] };
        const none = { requires: [], choice: [], ensures: [], invariant: [] } as const;
        const kindSpec: ModelBasedSpec<KindAggregate, string, KindViolation, KindParams, unknown, KindTransition> = {
            aggregate: 'Coverage.Kind',
            states: ['A', 'B', 'C'],
            kindOf: (a) => a.kind,
            commands: {
                make: {
                    create: true,
                    kind: 'create',
                    sourceStates: [],
                    params: fc.constant({ id: 'kind-id' }),
                    available: (a) => a === undefined,
                    idFromParams: (p: { readonly id: string }) => p.id,
                    outcomes: [
                        { name: 'A', kind: 'X', targetState: 'A', sourceStates: [], checkIds: { ensures: ['E:make:X'] } },
                        { name: 'A', kind: 'Y', targetState: 'A', sourceStates: [], checkIds: { ensures: ['E:make:Y'] } },
                    ],
                    checkIds: { ...none, ensures: ['E:make:X', 'E:make:Y'] },
                },
                act: {
                    create: false,
                    kind: 'transition',
                    sourceStates: ['A'],
                    params: fc.constantFrom({ fail: true }, {}),
                    available: (a) => a?.state === 'A',
                    requires: (a, p) => (a && p.fail ? `${a.kind}_r` : undefined),
                    outcomes: [
                        {
                            name: 'B',
                            kind: 'X',
                            targetState: 'B',
                            sourceStates: ['A'],
                            checkIds: { requires: ['K:act:requires:X_r'], ensures: ['E:act:X'], invariant: ['I:B'] },
                        },
                        {
                            name: 'B',
                            kind: 'Y',
                            targetState: 'B',
                            sourceStates: ['A'],
                            checkIds: { requires: ['K:act:requires:Y_r'], ensures: ['E:act:Y'], invariant: ['I:B'] },
                        },
                        { name: 'C', kind: 'X', targetState: 'C', sourceStates: ['A'], checkIds: { requires: ['K:act:requires:X_r'], ensures: ['E:act:XC'] } },
                    ],
                    checkIds: {
                        requires: ['K:act:requires:X_r', 'K:act:requires:Y_r'],
                        choice: ['act'],
                        ensures: ['E:act:X', 'E:act:Y', 'E:act:XC'],
                        invariant: ['I:B'],
                    },
                },
                stay: {
                    create: false,
                    kind: 'transition',
                    sourceStates: ['A'],
                    params: fc.constant({}),
                    available: (a) => a?.state === 'A',
                    outcomes: [{ name: 'A', kind: 'X', targetState: 'A', sourceStates: ['A'], checkIds: { ensures: [], invariant: [] } }],
                    checkIds: { ...none, invariant: ['I:B'] },
                },
            },
            idOf: (a) => a.id,
            validate: () => ({ ok: true }),
            isTransition: (v): v is KindTransition => typeof v === 'object' && v !== null && 'command' in v && 'result' in v,
            isResult: (v): v is KindResult => typeof v === 'object' && v !== null && 'ok' in v,
            aggregateOf: (r) => {
                if (!r.ok) throw new Error('missing aggregate');
                return Object.values(r.value)[0]!.aggregate;
            },
            eventsOf: () => [],
            equal: (a, b) => a.id === b.id && a.state === b.state && a.kind === b.kind,
        };
        const store = new Map<string, KindAggregate>();
        const makeAdapter = (noStore = false, unexpectedOutcome = false): ModelAdapter<KindAggregate, string, KindTransition> => ({
            async reset() {
                store.clear();
            },
            async execute(command, params, id) {
                const before = id === undefined ? undefined : store.get(id);
                if (command === 'make') {
                    const aggregate: KindAggregate = { id: (params as { readonly id: string }).id, state: 'A', kind: 'X' };
                    store.set(aggregate.id, aggregate);
                    return { ok: true, value: { A: { aggregate } } };
                }
                if (before?.state !== 'A') return { ok: false, error: { type: 'CommandUnavailable' } };
                if (command === 'act' && (params as { readonly fail?: boolean }).fail) return { ok: false, error: { type: 'X_r' } };
                const aggregate: KindAggregate = { ...before, state: command === 'act' ? 'B' : 'A' };
                if (!noStore) store.set(aggregate.id, aggregate);
                return { ok: true, value: { [command === 'act' && unexpectedOutcome ? 'Unexpected' : aggregate.state]: { aggregate } } };
            },
            async snapshot(id) {
                return store.get(id);
            },
            async drainEvents() {
                return [];
            },
        });
        const report = await modelBased(kindSpec, makeAdapter(), { maxCommands: 6, runs: 50 });
        const item = (id: string) => report.coverage.find((entry) => entry.id === id);
        expect(item('act[X]:A->B:B')?.status).toBe('verified');
        expect(item('act[Y]:A->B:B')?.status).toBe('unverified');
        expect(item('act[Y]->B')?.status).toBe('unverified');
        expect(item('make[Y]->A')?.status).toBe('unverified');
        expect(item('act[X]->C')?.status).toBe('unverified');
        expect(item('E:act:Y')).toMatchObject({ status: 'unverified', evidence: { evaluated: 0 } });
        expect(item('E:act:XC')).toMatchObject({ status: 'unverified', evidence: { evaluated: 0 } });
        expect(item('K:act:requires:Y_r')).toMatchObject({ status: 'unverified', evidence: { held: 0, enforced: 0 } });

        const unexpected = await modelBased(kindSpec, makeAdapter(false, true), {
            property: 'sequences',
            weights: { make: 1, act: 1, stay: 0 },
            maxCommands: 4,
            runs: 10,
        });
        expect(unexpected.coverage.find((entry) => entry.id === 'act')).toMatchObject({ status: 'unverified', evidence: { evaluated: 0 } });

        // N4: the `stay` command declares I:B globally, but no outcome of stay evaluates it.
        expect(item('I:B')?.source).not.toContain('stay');

        // N6: a successful branch that is not persisted fails before its check evidence is credited.
        let failure: unknown;
        try {
            await modelBased(kindSpec, makeAdapter(true), { property: 'sequences', weights: { stay: 0 }, maxCommands: 4, runs: 20 });
        } catch (caught) {
            failure = caught;
        }
        expect(failure).toBeInstanceOf(ModelBasedError);
        const failedCoverage = (failure as ModelBasedError).mbt.coverage?.coverage.find((entry) => entry.id === 'E:act:X');
        expect(failedCoverage?.evidence?.evaluated).toBe(0);
        expect(failedCoverage?.status).not.toBe('verified');
    });

    test('marks source states outside the create reachability graph unreachable', async () => {
        const report = await modelBased(spec(), adapter(), {
            property: 'sequences',
            weights: { move: 0, finish: 1, branch: 0, gate: 0, offline: 0 },
            maxCommands: 8,
        });
        expect(report.coverage.find((item) => item.id === 'impossible:Ghost->Lost:Lost')).toMatchObject({ status: 'unreachable', kind: 'transition' });
        expect(report.coverage.find((item) => item.id === 'finish->B')).toMatchObject({ status: 'verified', kind: 'outcome' });
        expect(report.coverage.find((item) => item.id === 'Check:finish')).toMatchObject({ status: 'verified', kind: 'check' });
        expect(report.properties.sequences?.details.property).toBe('sequences');
    });

    test('keeps a reachable command excluded by zero weight unverified', async () => {
        const report = await modelBased(spec(), adapter(), { property: 'sequences', weights: { move: 0, finish: 1, branch: 0, offline: 0 }, maxCommands: 8 });
        expect(report.coverage.find((item) => item.id === 'move:A->C:C')).toMatchObject({ status: 'unverified' });
    });

    test('reachability respects the source kind recorded for each outcome branch', async () => {
        const base = spec();
        const kindSpec: typeof base = {
            ...base,
            commands: {
                ...base.commands,
                impossible: {
                    ...base.commands.impossible,
                    sourceStates: ['A'],
                    outcomes: [{ name: 'Lost', kind: 'GhostKind', targetState: 'Lost', sourceStates: ['A'] }],
                    available: (aggregate) => aggregate?.state === 'A',
                },
            },
        };
        const report = await modelBased(kindSpec, adapter(), {
            property: 'sequences',
            weights: { move: 0, finish: 1, branch: 0, gate: 0, offline: 0, impossible: 0 },
            maxCommands: 8,
        });
        expect(report.coverage.find((item) => item.id === 'impossible[GhostKind]:A->Lost:Lost')).toMatchObject({ status: 'unreachable', kind: 'transition' });
    });

    test('attaches failed check coverage to ModelBasedError', async () => {
        let error: unknown;
        try {
            await modelBased(spec(true), adapter(), { property: 'sequences', weights: { move: 0, finish: 1, branch: 0, gate: 0, offline: 0 }, maxCommands: 8 });
        } catch (caught) {
            error = caught;
        }
        expect(error).toBeInstanceOf(ModelBasedError);
        expect((error as ModelBasedError).mbt.violations).toMatchObject([{ kind: 'oracle', source: 'generated transition oracle rejected observed result' }]);
        expect((error as ModelBasedError).mbt.coverage?.coverage.find((item) => item.id === 'Check:finish')).toMatchObject({ status: 'failed', kind: 'check' });
    });

    test('formats coverage as a stable text table', () => {
        expect(
            formatCoverage({
                properties: {},
                coverage: [
                    { status: 'verified', kind: 'transition', id: 'finish:A->B:B', source: 'finish from A -> B (B)' },
                    {
                        status: 'unverified',
                        kind: 'check',
                        id: 'Check:finish:requires:allowed',
                        source: 'finish requires allowed',
                        checkGroup: 'requires',
                        evidence: { held: 2, enforced: 0, evaluated: 0 },
                    },
                    {
                        status: 'unverified',
                        kind: 'check',
                        id: 'Check:finish:ensures:allowed',
                        source: 'finish ensures allowed',
                        checkGroup: 'ensures',
                        evidence: { held: 1, enforced: 0, evaluated: 1 },
                    },
                    { status: 'unreachable', kind: 'check', id: 'Check:ghost', source: 'impossible ensures' },
                ],
            }),
        ).toMatchSnapshot();
    });

    test('writes the report as JSON when a coverage file is requested', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'domaintrail-coverage-'));
        const file = join(directory, 'coverage.json');
        try {
            const report = await modelBased(spec(), adapter(), { property: 'sequences', weights: { move: 0, finish: 1 }, maxCommands: 8, coverage: { file } });
            expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(report);
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    test('success coverage write errors are plain errors that name the file', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'domaintrail-coverage-success-error-'));
        const file = join(directory, 'missing', 'coverage.json');
        try {
            let error: unknown;
            try {
                await modelBased(spec(), adapter(), { property: 'sequences', weights: { move: 0, finish: 1 }, maxCommands: 8, coverage: { file } });
            } catch (caught) {
                error = caught;
            }
            expect(error).toBeInstanceOf(Error);
            expect(error).not.toBeInstanceOf(ModelBasedError);
            expect((error as Error).message).toContain(file);
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    test('only verifies checks for the executed outcome', async () => {
        const report = await modelBased(spec(), adapter(), { property: 'sequences', weights: { move: 0, finish: 0, branch: 1, offline: 0 }, maxCommands: 8 });
        expect(report.coverage.find((item) => item.id === 'Check:branchB')).toMatchObject({
            status: 'verified',
            evidence: { evaluated: expect.any(Number), held: expect.any(Number) },
        });
        expect(report.coverage.find((item) => item.id === 'Check:branchC')).toMatchObject({ status: 'unverified', evidence: { evaluated: 0, held: 0 } });
        expect(report.coverage.find((item) => item.id === 'Check:branchInvariantB')).toMatchObject({ status: 'verified' });
        expect(report.coverage.find((item) => item.id === 'Check:branchInvariantC')).toMatchObject({ status: 'unverified', evidence: { evaluated: 0 } });
        expect(report.coverage.find((item) => item.id === 'Check:unreachable-source')).toMatchObject({ status: 'unreachable' });
    });

    test('availability-only rejection does not count as a requires check', async () => {
        const report = await modelBased(spec(), adapter(), { property: 'rejections', weights: { move: 0, finish: 0, branch: 0, offline: 1 }, maxCommands: 8 });
        expect(report.coverage.find((item) => item.id === 'Check:offline:requires:gate')).toMatchObject({
            status: 'unverified',
            evidence: { held: 0, enforced: 0 },
        });
        expect(report.coverage.find((item) => item.id === 'offline')).toMatchObject({ status: 'unverified', evidence: { evaluated: 0 } });
    });

    test('a command rejected by its requirement does not evaluate its choice', async () => {
        const report = await modelBased(spec(), adapter(), {
            property: 'rejections',
            weights: { move: 0, finish: 0, branch: 0, gate: 1, offline: 0 },
            maxCommands: 8,
        });
        expect(report.coverage.find((item) => item.id === 'gate')).toMatchObject({ status: 'unverified', evidence: { evaluated: 0 } });
    });

    test('only credits the requirement that was actually enforced', async () => {
        const base = spec();
        const twoRequirements = {
            ...base,
            commands: {
                ...base.commands,
                gate: {
                    ...base.commands.gate,
                    params: fc.constantFrom({ failFirst: true }, {}),
                    checkIds: {
                        requires: ['Coverage.Aggregate:gate:requires:first', 'Coverage.Aggregate:gate:requires:second'],
                        choice: [],
                        ensures: [],
                        invariant: [],
                    },
                    outcomes: [
                        {
                            name: 'A',
                            targetState: 'A',
                            sourceStates: ['A'],
                            checkIds: { requires: ['Coverage.Aggregate:gate:requires:first', 'Coverage.Aggregate:gate:requires:second'], ensures: [] },
                        },
                    ],
                    requires: (_aggregate: Aggregate | undefined, params: { readonly failFirst?: boolean }) => (params.failFirst ? 'first' : undefined),
                },
            },
        };
        const store = new Map<string, Aggregate>();
        const twoRequirementAdapter: ModelAdapter<Aggregate, string, Transition> = {
            async reset() {
                store.clear();
            },
            async execute(command, params, id) {
                const before = id === undefined ? undefined : store.get(id);
                if (command === 'start') {
                    const aggregate = { id: (params as { id: string }).id, state: 'A' } as Aggregate;
                    store.set(aggregate.id, aggregate);
                    return { ok: true, value: { A: { aggregate } } };
                }
                if (command === 'gate' && (params as { failFirst?: boolean }).failFirst) return { ok: false, error: { type: 'first' } };
                if (command === 'offline' || command === 'impossible') return { ok: false, error: { type: 'CommandUnavailable' } };
                if (command === 'gate' || command === 'finish') {
                    const aggregate = { ...before!, state: command === 'gate' ? 'A' : 'B' } as Aggregate;
                    store.set(aggregate.id, aggregate);
                    return { ok: true, value: { [aggregate.state]: { aggregate } } };
                }
                return adapter().execute(command, params, id);
            },
            async snapshot(id) {
                return store.get(id);
            },
            async drainEvents() {
                return [];
            },
        };
        const report = await modelBased(twoRequirements, twoRequirementAdapter, {
            weights: { move: 0, finish: 0, branch: 0, gate: 1, offline: 0, impossible: 0 },
            maxCommands: 8,
            runs: 100,
        });
        expect(report.coverage.find((item) => item.id === 'Coverage.Aggregate:gate:requires:first')).toMatchObject({ status: 'verified' });
        expect(report.coverage.find((item) => item.id === 'Coverage.Aggregate:gate:requires:second')).toMatchObject({
            status: 'unverified',
            evidence: { held: expect.any(Number), enforced: 0 },
        });
    });

    test('requires held only in sequences stays unverified, while merged evidence combines properties', async () => {
        const report = await modelBased(spec(), adapter(), { property: 'sequences', weights: { move: 0, finish: 1, branch: 0, offline: 0 }, maxCommands: 8 });
        const sequenceReport = report.properties.sequences;
        if (!sequenceReport) throw new Error('sequences property report missing');
        const check = sequenceReport.coverage.find((item) => item.id === 'Check:shared:requires:gate');
        if (!check?.evidence) throw new Error('requires coverage evidence missing');
        expect(check.status).toBe('unverified');
        expect(check.evidence.enforced).toBe(0);
        expect(check.evidence.held).toBeGreaterThan(0);
        expect(sequenceReport.coverage.find((item) => item.id === check.id)).toMatchObject({ status: 'unverified' });
    });

    test('reports rejection evidence per property and combines held and enforced evidence in the merged view', async () => {
        const report = await modelBased(spec(), adapter(), {
            weights: { move: 0, finish: 1, branch: 0, gate: 1, offline: 0 },
            maxCommands: 8,
        });
        const id = 'Check:shared:requires:gate';
        const sequenceReport = report.properties.sequences;
        const rejectionReport = report.properties.rejections;
        if (!sequenceReport || !rejectionReport) throw new Error('both property reports are required');
        const sequences = sequenceReport.coverage.find((item) => item.id === id);
        const rejections = rejectionReport.coverage.find((item) => item.id === id);
        const merged = report.coverage.find((item) => item.id === id);
        if (!sequences?.evidence || !rejections?.evidence || !merged?.evidence) throw new Error('requires coverage evidence missing');
        expect(sequences.status).toBe('unverified');
        expect(sequences.evidence.enforced).toBe(0);
        expect(rejections.evidence.enforced).toBeGreaterThan(0);
        expect(merged.status).toBe('verified');
        const invariantSource = report.coverage.find((item) => item.id === 'Check:shared-invariant')?.source;
        expect(invariantSource).toContain('start invariant');
        expect(invariantSource).toContain('move invariant');
        expect(invariantSource).not.toContain('impossible invariant');
        expect(report.coverage.find((item) => item.id === 'Check:unreachable-source')).toMatchObject({ status: 'unreachable' });
        expect(merged.source).toContain('finish requires gate');
        expect(merged.source).toContain('gate requires gate');
        expect(merged.evidence).toEqual({
            held: sequences.evidence.held + rejections.evidence.held,
            enforced: sequences.evidence.enforced + rejections.evidence.enforced,
            evaluated: sequences.evidence.evaluated + rejections.evidence.evaluated,
        });
    });

    test('availability violation does not fail a same-ID choice check', async () => {
        let error: unknown;
        try {
            await modelBased(spec(), adapter({ acceptOffline: true }), {
                property: 'rejections',
                weights: { move: 0, finish: 0, branch: 0, gate: 0, offline: 1 },
                maxCommands: 8,
            });
        } catch (caught) {
            error = caught;
        }
        expect(error).toBeInstanceOf(ModelBasedError);
        expect((error as ModelBasedError).mbt.violations).toContainEqual(expect.objectContaining({ id: 'offline', kind: 'availability' }));
        const choice = (error as ModelBasedError).mbt.coverage?.coverage.find((item) => item.id === 'offline');
        expect(choice?.kind).toBe('check');
        expect(choice?.status).not.toBe('failed');
    });

    test('a coverage write failure is noted without replacing ModelBasedError', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'domaintrail-coverage-error-'));
        try {
            let error: unknown;
            try {
                await modelBased(spec(true), adapter(), {
                    property: 'sequences',
                    weights: { move: 0, finish: 1, branch: 0, offline: 0 },
                    maxCommands: 8,
                    coverage: { file: join(directory, 'missing', 'coverage.json') },
                });
            } catch (caught) {
                error = caught;
            }
            expect(error).toBeInstanceOf(ModelBasedError);
            expect((error as Error).message).toContain('Coverage report write failed:');
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    test('tracks stateless outcomes by the actual result value key', async () => {
        type PlainAggregate = { readonly id: string; readonly count: number; readonly kind: 'customer' };
        type PlainResult = {
            readonly ok: true;
            readonly value: { readonly Plain: { readonly aggregate: PlainAggregate; readonly events: Record<string, never> } };
        };
        type PlainTransition = {
            readonly command: 'start' | 'increment';
            readonly before?: PlainAggregate;
            readonly params: { readonly id?: string };
            readonly result: PlainResult;
        };
        type PlainParams = { start: { readonly id: string }; increment: Record<string, never> };
        const emptyChecks = { requires: [], choice: [], ensures: [], invariant: [] } as const;
        const plainSpec: ModelBasedSpec<PlainAggregate, string, { readonly ok: true }, PlainParams, unknown, PlainTransition> = {
            aggregate: 'Coverage.Plain',
            states: [],
            commands: {
                start: {
                    create: true,
                    kind: 'create',
                    sourceStates: [],
                    outcomes: [{ name: 'Plain', sourceStates: [] }],
                    checkIds: emptyChecks,
                    params: fc.constant({ id: 'plain-id' }),
                    available: (value) => value === undefined,
                    idFromParams: (params: { readonly id: string }) => params.id,
                },
                increment: {
                    create: false,
                    kind: 'transition',
                    sourceStates: [],
                    outcomes: [{ name: 'Plain', sourceStates: [] }],
                    checkIds: emptyChecks,
                    params: fc.constant({}),
                    available: (value) => value !== undefined,
                },
            },
            idOf: (value) => value.id,
            validate: () => ({ ok: true }),
            isTransition: (value): value is PlainTransition => typeof value === 'object' && value !== null && 'command' in value && 'result' in value,
            isResult: (value): value is PlainResult => typeof value === 'object' && value !== null && 'ok' in value && value.ok === true,
            aggregateOf: (result) => result.value.Plain.aggregate,
            eventsOf: () => [],
            equal: (a, b) => a.id === b.id && a.count === b.count && a.kind === b.kind,
        };
        const stored = new Map<string, PlainAggregate>();
        const plainAdapter: ModelAdapter<PlainAggregate, string, PlainTransition> = {
            async reset() {
                stored.clear();
            },
            async execute(command, params, id) {
                const before = id === undefined ? undefined : stored.get(id);
                const aggregate =
                    command === 'start'
                        ? { id: (params as { id: string }).id, count: 0, kind: 'customer' as const }
                        : { id: before!.id, count: before!.count + 1, kind: 'customer' as const };
                stored.set(aggregate.id, aggregate);
                return { ok: true, value: { Plain: { aggregate, events: {} } } };
            },
            async snapshot(id) {
                return stored.get(id);
            },
            async drainEvents() {
                return [];
            },
        };
        const report = await modelBased(plainSpec, plainAdapter, { property: 'sequences' });
        expect(report.coverage.find((item) => item.id === 'start:create->Plain:*')).toMatchObject({ status: 'verified', kind: 'transition' });
        expect(report.coverage.find((item) => item.id === 'increment:*->Plain:*')).toMatchObject({ status: 'verified', kind: 'transition' });
    });
});
