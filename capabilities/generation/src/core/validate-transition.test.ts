// The generated relational oracle: one observed transition is checked without running the command implementation.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { check, generateFromAnalysis } from '../test-helpers.js';

const TSC = path.join(import.meta.dir, '..', '..', '..', '..', 'node_modules', '.bin', 'tsc');
const MODEL = `context Shop {
  id OrderId: UUID
  id GuardedId: UUID
  error NotReady { total: Int }
  error Conflict
  error Other
  event Saved { orderId: OrderId total: Int }
  event SingleSaved { orderId: OrderId total: Int }
  event OptionalSaved { orderId: OrderId total: Int }
  event BatchSaved { orderId: OrderId total: Int }
  event Extra { orderId: OrderId total: Int }
  event StorePaused { siteId: SiteId }
  event CenterPaused { siteId: SiteId }
  event Refunded { orderId: OrderId }
  aggregate Order {
    id: OrderId
    total: Int
    initial Draft
    state Draft
    state Placed {
      placedTotal: Int
      invariant placedTotalPositive { placedTotal > 1 }
    }
    state Cancelled
    create command open(id: OrderId) {
      outcome opened: -> Draft changes id = id, total = 1
    }
    command save(note: String) {
      requires positive { total > 0 } else NotReady
      outcome saved: Draft -> Placed select { note != "" }
        changes total = before.total + 1, placedTotal = before.total + 1
        emits Saved[1..2], SingleSaved, OptionalSaved?, BatchSaved[0..*]
        ensures { after.total > before.total && emitted.SingleSaved.total == after.total }
      errors Conflict
    }
    command cancel() Draft | Placed -> Cancelled
      emits Saved, Refunded when Placed -> Cancelled
  }
  aggregate Guarded {
    id: GuardedId
    n: Int
    initial S1
    state S1
    state S2
    invariant nonNegative { n >= 0 }
    invariant approved "approved" @externalCheck("verify")
    create command makeGuarded(id: GuardedId) { outcome made: -> S1 changes id = id, n = 0 }
    command go(x: Int) {
      /// external go check
      requires ok "ok" @externalCheck("external") else NotReady
      outcome went: S1 -> S2 changes n = x ensures { after.n >= before.n }
    }
    command back(y: String) {
      /// external back check
      requires ok "ok" @externalCheck("external") else NotReady
      outcome backed: S2 -> S1 changes n ensures { after.n <= before.n || y != "" }
    }
  }
  aggregate Site {
    id: SiteId
    state Active
    state Paused { reason: String }
    command pause(reason: String)
    kind Store {
      marker: Int
      create command openStore(id: SiteId) { outcome opened: -> Active changes id = id, marker = 0 }
      on pause {
      outcome pausedA: Active -> Paused select { reason == "test" } changes reason = reason, marker emits StorePaused
      outcome pausedB: Active -> Paused select { reason != "test" } changes reason = reason, marker
      }
    }
    kind Center { docks: Int
      create command openCenter(id: SiteId) { outcome opened: -> Active changes id = id, docks = 0 }
      on pause { outcome pausedA: Active -> Paused changes reason = reason, docks emits CenterPaused }
    }
  }
  id SiteId: UUID
}
`;

function tscIn(cwd: string, ...files: string[]): { code: number; output: string } {
    const r = Bun.spawnSync(
        [
            process.execPath,
            TSC,
            '--noEmit',
            '--strict',
            '--target',
            'ES2023',
            '--module',
            'preserve',
            '--moduleResolution',
            'bundler',
            '--lib',
            'ES2023,DOM',
            ...files,
        ],
        { cwd },
    );
    return { code: r.exitCode, output: r.stdout.toString() + r.stderr.toString() };
}

describe('validate<Aggregate>Transition', () => {
    let dir: string;
    type Violation = {
        readonly kind: string;
        readonly id: string;
        readonly source: string;
        readonly site?: { readonly file: string; readonly line: number };
        readonly expected?: string;
        readonly actual?: unknown;
    };
    type Validation = { readonly ok: true } | { readonly ok: false; readonly violations: readonly Violation[] };
    let Shop: {
        GuardedAvailability: { commands: Record<'go' | 'back', { '*': string[] }> };
        validateOrderTransition: (transition: unknown, checks?: unknown) => Validation;
        validateGuardedTransition: (transition: unknown, checks: unknown) => Validation;
        validateSiteTransition: (transition: unknown, checks?: unknown) => Validation;
    };
    let runtime: { ok: (value: unknown) => unknown; err: (error: unknown) => unknown };
    const at = (text: string, fragment: string): number => text.split('\n').findIndex((line) => line.includes(fragment)) + 1;

    beforeAll(async () => {
        dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-transition-'));
        const analysis = await check({ 'orders.dt': MODEL });
        expect(analysis.diagnostics).toEqual([
            expect.objectContaining({ code: 'M069', severity: 'warning', elementId: 'Shop.Order:save', message: expect.stringContaining('note = ""') }),
            expect.objectContaining({ code: 'M052', severity: 'warning', elementId: 'Shop.Guarded#S1' }),
            expect.objectContaining({ code: 'M052', severity: 'warning', elementId: 'Shop.Guarded#S2' }),
        ]);
        await mkdir(path.join(dir, 'generated'));
        for (const file of generateFromAnalysis(analysis)) await writeFile(path.join(dir, 'generated', file.path), file.content);
        Shop = await import(pathToFileURL(path.join(dir, 'generated', 'Shop.ts')).href);
        runtime = await import(pathToFileURL(path.join(dir, 'generated', '_runtime.ts')).href);
        const source = `import { Shop, ok, err } from '../generated/index.js';
declare const id: Shop.OrderId;
const valid: Shop.OrderTransition = { command: 'save', before: { state: 'Draft', id, total: 2 }, params: { note: 'x' }, result: ok({ saved: { aggregate: { state: 'Placed', id, total: 3, placedTotal: 3 }, events: { 'Shop.Saved': [{ type: 'Shop.Saved', orderId: id, total: 3 }], 'Shop.SingleSaved': { type: 'Shop.SingleSaved', orderId: id, total: 3 }, 'Shop.BatchSaved': [] } } }) };
// @ts-expect-error every non-create transition carries before
const missingBefore: Shop.OrderTransition = { command: 'save', params: { note: 'x' }, result: err({ type: 'Shop.NotReady' }) };
const guardedChecks: Parameters<typeof Shop.validateGuardedTransition>[1] = {
  requires: { go: { ok: (_a, p) => p.x > 0 }, back: { ok: (_a, p) => p.y !== '' } },
  invariants: { approved: () => true },
};
// @ts-expect-error a validator with external checks requires its checks argument
Shop.validateGuardedTransition({ command: 'back', before: { state: 'S2', id, n: 1 }, params: { y: 'x' }, result: err({ type: 'Shop.NotReady' }) });
void guardedChecks;
void valid; void missingBefore; void ok; void err;
`;
        await mkdir(path.join(dir, 'src'));
        await writeFile(path.join(dir, 'src', 'types.ts'), source);
        const tsc = tscIn(dir, 'src/types.ts');
        expect({ code: tsc.code, output: tsc.output }).toEqual({ code: 0, output: '' });
    });

    afterAll(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    const order = (state: 'Draft' | 'Placed', total: number, placedTotal = 2) => ({ state, id: 'id', total, ...(state === 'Placed' ? { placedTotal } : {}) });
    const params = { note: 'ready' };
    const okSaved = (
        total: number,
        events: Record<string, unknown> = {
            'Shop.Saved': [{ type: 'Shop.Saved', orderId: 'id', total }],
            'Shop.SingleSaved': { type: 'Shop.SingleSaved', orderId: 'id', total },
        },
    ) => runtime.ok({ saved: { aggregate: order('Placed', total, total), events } });
    const errResult = (type: string, fields: Record<string, unknown> = {}) => runtime.err({ type, ...fields });
    const validate = (before: ReturnType<typeof order>, result: unknown, note = 'ready') =>
        Shop.validateOrderTransition({ command: 'save', before, params: { note }, result });
    const violations = (result: ReturnType<typeof validate>) => (result.ok ? [] : result.violations);
    const sourceLine = at(MODEL, 'command save(');
    const savedLine = at(MODEL, 'outcome saved:');

    test('accepts a correct transition and reports availability and requires errors relationally', () => {
        expect(validate(order('Draft', 2), okSaved(3))).toEqual({ ok: true });
        expect(violations(validate(order('Placed', 2), errResult('Shop.Conflict'))).map((v) => v.kind)).toEqual(['availability']);
        expect(
            validate(
                order('Placed', 2),
                runtime.err({ type: 'CommandUnavailable', aggregate: 'Shop.Order', command: 'save', state: 'Placed', expected: ['Draft'] }),
            ),
        ).toEqual({ ok: true });
        const missingBefore = violations(Shop.validateOrderTransition({ command: 'save', params, result: errResult('Shop.NotReady', { total: 0 }) }))[0]!;
        expect(missingBefore).toMatchObject({
            kind: 'availability',
            id: 'save',
            source: 'save',
            expected: 'before aggregate is present',
            actual: undefined,
            site: { file: 'orders.dt', line: sourceLine },
        });
        expect(
            violations(
                validate(
                    order('Draft', 2),
                    runtime.err({ type: 'CommandUnavailable', aggregate: 'Shop.Order', command: 'save', state: 'Draft', expected: ['Draft'] }),
                ),
            ).map((v) => v.kind),
        ).toContain('error');
        expect(violations(validate(order('Draft', 0), okSaved(1))).map((v) => v.kind)).toEqual(['requires', 'invariant']);
        expect(violations(validate(order('Draft', 0), errResult('Shop.Conflict'))).map((v) => v.kind)).toEqual(['requires']);
        expect(validate(order('Draft', 0), errResult('Shop.NotReady', { total: 0 }))).toEqual({ ok: true });
        expect(validate(order('Draft', 2), errResult('Shop.Conflict'))).toEqual({ ok: true });
        expect(violations(validate(order('Draft', 2), errResult('Shop.NotReady', { total: 2 }))).map((v) => v.kind)).toEqual(['error']);
        const badPayload = violations(validate(order('Draft', 0), errResult('Shop.NotReady', { total: 999 })))[0]!;
        expect(badPayload).toMatchObject({
            kind: 'requires',
            id: 'Shop.Order:save:requires:positive',
            source: 'total > 0',
            expected: 'Shop.NotReady with matching payload {"total":0}',
            actual: { type: 'Shop.NotReady', total: 999 },
            site: { file: 'orders.dt', line: sourceLine },
        });
        expect(violations(validate(order('Draft', 2), errResult('Shop.Other'))).map((v) => v.kind)).toEqual(['error']);
        const wrongState = violations(validate(order('Placed', 2), errResult('Shop.Conflict')))[0]!;
        expect(wrongState).toMatchObject({
            kind: 'availability',
            id: 'save',
            source: 'save',
            expected: 'before is a source for Order.save',
            actual: order('Placed', 2),
            site: { file: 'orders.dt', line: sourceLine },
        });
        const failedReq = violations(validate(order('Draft', 0), okSaved(1)))[0]!;
        expect(failedReq).toMatchObject({
            kind: 'requires',
            id: 'Shop.Order:save:requires:positive',
            source: 'total > 0',
            site: { file: 'orders.dt', line: sourceLine },
            expected: 'Shop.NotReady',
            actual: 'ok',
        });
        const wrongError = violations(validate(order('Draft', 0), errResult('Shop.Conflict')))[0]!;
        expect(wrongError).toMatchObject({
            kind: 'requires',
            id: 'Shop.Order:save:requires:positive',
            source: 'total > 0',
            site: { file: 'orders.dt', line: sourceLine },
            expected: 'Shop.NotReady',
            actual: 'Shop.Conflict',
        });
        const undeclared = violations(validate(order('Draft', 2), errResult('Shop.Other')))[0]!;
        expect(undeclared).toMatchObject({
            kind: 'error',
            id: 'save',
            source: 'save',
            site: { file: 'orders.dt', line: sourceLine },
            expected: 'a declared command error other than a requirement error',
            actual: 'Shop.Other',
        });
    });

    test('accumulates postcondition, invariant and event violations, with source sites and observed values', () => {
        const bad = runtime.ok({
            saved: {
                aggregate: order('Placed', -1, -1),
                events: {
                    'Shop.Extra': { type: 'Shop.Extra', orderId: 'id', total: 9 },
                    'Shop.OptionalSaved': [
                        { type: 'Shop.OptionalSaved', orderId: 'id', total: -1 },
                        { type: 'Shop.OptionalSaved', orderId: 'id', total: -1 },
                    ],
                },
            },
        });
        const found = violations(validate(order('Draft', 2), bad));
        expect(found.map((v) => v.kind)).toEqual(['changes', 'invariant', 'events', 'events', 'events', 'events']);
        for (const v of found.slice(0, 2)) expect(v.site).toMatchObject({ file: 'orders.dt', line: sourceLine });
        for (const v of found.slice(2)) expect(v.site).toMatchObject({ file: 'orders.dt', line: savedLine });
        expect(found[0]).toMatchObject({
            id: 'Shop.Order:save->saved.changes.total',
            source: 'total = before.total + 1',
            expected: 'postcondition holds',
            actual: { field: 'total' },
            site: { file: 'orders.dt', line: sourceLine },
        });
        expect(found[1]).toMatchObject({
            id: 'Shop.Order:invariant:placedTotalPositive',
            kind: 'invariant',
            source: 'placedTotal > 1',
            site: { file: 'orders.dt', line: sourceLine },
        });
        expect(found[2]).toMatchObject({
            id: 'Shop.Order:save:emits:Shop.Saved',
            source: 'Shop.Saved [1..2]',
            expected: 'Shop.Saved occurs 1..2 times',
            actual: 0,
            site: { file: 'orders.dt', line: savedLine },
        });
        expect(found[3]).toMatchObject({
            id: 'Shop.Order:save:emits:Shop.SingleSaved',
            source: 'Shop.SingleSaved',
            expected: 'Shop.SingleSaved occurs 1..1 times',
            actual: 0,
            site: { file: 'orders.dt', line: savedLine },
        });
        expect(found[4]).toMatchObject({
            id: 'Shop.Order:save:emits:Shop.OptionalSaved',
            source: 'Shop.OptionalSaved ?',
            expected: 'Shop.OptionalSaved occurs 0..1 times',
            actual: 2,
            site: { file: 'orders.dt', line: savedLine },
        });
        expect(found[5]).toMatchObject({
            id: 'Shop.Extra',
            source: 'unexpected event Shop.Extra',
            expected: 'event is declared for this transition',
            actual: 'Shop.Extra',
            site: { file: 'orders.dt', line: savedLine },
        });
        const frame = violations(
            validate(
                order('Draft', 2),
                runtime.ok({
                    saved: {
                        aggregate: { ...order('Placed', 3, 3), id: 'wrong' },
                        events: {
                            'Shop.Saved': [{ type: 'Shop.Saved', orderId: 'id', total: 3 }],
                            'Shop.SingleSaved': { type: 'Shop.SingleSaved', orderId: 'id', total: 3 },
                            'Shop.BatchSaved': [],
                        },
                    },
                }),
            ),
        );
        expect(frame).toContainEqual(
            expect.objectContaining({
                kind: 'unchanged',
                id: 'Shop.Order:save->saved.unchanged.id',
                source: 'after.id == before.id',
                site: { file: 'orders.dt', line: sourceLine },
            }),
        );
        const ensures = violations(
            validate(
                order('Draft', 2),
                okSaved(3, {
                    'Shop.Saved': [{ type: 'Shop.Saved', orderId: 'id', total: 3 }],
                    'Shop.SingleSaved': { type: 'Shop.SingleSaved', orderId: 'id', total: -1 },
                    'Shop.BatchSaved': [],
                }),
            ),
        );
        expect(ensures).toContainEqual(
            expect.objectContaining({
                kind: 'ensures',
                id: 'Shop.Order:save->saved.ensures',
                source: 'emitted.SingleSaved.total == after.total',
                site: { file: 'orders.dt', line: sourceLine },
            }),
        );
        expect(
            validate(
                order('Draft', 2),
                okSaved(3, {
                    'Shop.Saved': [{ type: 'Shop.Saved', orderId: 'id', total: 3 }],
                    'Shop.SingleSaved': { type: 'Shop.SingleSaved', orderId: 'id', total: 3 },
                    'Shop.BatchSaved': [],
                }),
            ),
        ).toEqual({ ok: true });
        expect(
            violations(
                validate(
                    order('Draft', 2),
                    okSaved(3, {
                        'Shop.Saved': [
                            { type: 'Shop.Saved', orderId: 'id', total: 3 },
                            { type: 'Shop.Saved', orderId: 'id', total: 3 },
                            { type: 'Shop.Saved', orderId: 'id', total: 3 },
                        ],
                        'Shop.SingleSaved': { type: 'Shop.SingleSaved', orderId: 'id', total: 3 },
                    }),
                ),
            ).map((v) => v.kind),
        ).toContain('events');
    });

    test('checks named choices and kind on cases, and accepts creates without before', () => {
        expect(violations(validate(order('Draft', 2), okSaved(3), '')).map((v) => v.kind)).toContain('choice');
        const create = Shop.validateOrderTransition({
            command: 'open',
            params: { id: 'id' },
            result: runtime.ok({ opened: { aggregate: order('Draft', 1), events: {} } }),
        });
        expect(create).toEqual({ ok: true });
        const storeId = 'site';
        const storeGood = Shop.validateSiteTransition({
            command: 'pause',
            before: { state: 'Active', id: storeId, kind: 'Store', marker: 1 },
            params: { reason: 'test' },
            result: runtime.ok({
                pausedA: {
                    aggregate: { state: 'Paused', id: storeId, kind: 'Store', marker: 1, reason: 'test' },
                    events: { 'Shop.StorePaused': { type: 'Shop.StorePaused', siteId: storeId } },
                },
            }),
        });
        expect(storeGood).toEqual({ ok: true });
        const wrongStoreChoice = violations(
            Shop.validateSiteTransition({
                command: 'pause',
                before: { state: 'Active', id: storeId, kind: 'Store', marker: 1 },
                params: { reason: 'test' },
                result: runtime.ok({
                    pausedB: { aggregate: { state: 'Paused', id: storeId, kind: 'Store', marker: 1, reason: 'test' }, events: {} },
                }),
            }),
        );
        expect(wrongStoreChoice.map((v) => v.kind)).toEqual(['choice']);
        expect(wrongStoreChoice[0]).toMatchObject({ id: 'pause', source: 'pause', site: { file: 'orders.dt', line: at(MODEL, 'command pause(') } });
        const extraEvent = violations(
            Shop.validateSiteTransition({
                command: 'pause',
                before: { state: 'Active', id: storeId, kind: 'Store', marker: 1 },
                params: { reason: 'other' },
                result: runtime.ok({
                    pausedB: {
                        aggregate: { state: 'Paused', id: storeId, kind: 'Store', marker: 1, reason: 'other' },
                        events: { 'Shop.Extra': { type: 'Shop.Extra', orderId: 'id', total: 1 } },
                    },
                }),
            }),
        )[0]!;
        expect(extraEvent).toMatchObject({
            kind: 'events',
            id: 'Shop.Extra',
            source: 'unexpected event Shop.Extra',
            site: { file: 'orders.dt', line: at(MODEL, 'outcome pausedB:') },
        });
        const centerRightName = Shop.validateSiteTransition({
            command: 'pause',
            before: { state: 'Active', id: storeId, kind: 'Center', docks: 2 },
            params: { reason: 'test' },
            result: runtime.ok({
                pausedA: {
                    aggregate: { state: 'Paused', id: storeId, kind: 'Center', docks: 2, reason: 'test' },
                    events: { 'Shop.CenterPaused': { type: 'Shop.CenterPaused', siteId: storeId } },
                },
            }),
        });
        expect(centerRightName).toEqual({ ok: true });
    });

    test('checks legacy event contracts for each source state sharing an outcome key', () => {
        const cancelled = (beforeState: 'Draft' | 'Placed', events: Record<string, unknown>) =>
            Shop.validateOrderTransition({
                command: 'cancel',
                before: order(beforeState, 2),
                params: {},
                result: runtime.ok({
                    Cancelled: { aggregate: { state: 'Cancelled', id: 'id', total: 2 }, events },
                }),
            });
        expect(cancelled('Draft', { 'Shop.Saved': { type: 'Shop.Saved', orderId: 'id', total: 2 } })).toEqual({ ok: true });
        expect(
            cancelled('Placed', {
                'Shop.Saved': { type: 'Shop.Saved', orderId: 'id', total: 2 },
                'Shop.Refunded': { type: 'Shop.Refunded', orderId: 'id' },
            }),
        ).toEqual({ ok: true });
        const missing = violations(cancelled('Placed', { 'Shop.Saved': { type: 'Shop.Saved', orderId: 'id', total: 2 } }));
        expect(missing.map((v) => v.kind)).toEqual(['events']);
        expect(missing[0]).toMatchObject({
            id: 'Shop.Order:cancel:emits:Shop.Refunded',
            source: 'Shop.Refunded',
            site: { file: 'orders.dt', line: at(MODEL, 'command cancel()') },
        });
    });

    test('never invokes or requires the command decision', () => {
        const transition = { command: 'save', before: order('Draft', 2), params, result: okSaved(3) };
        expect(Shop.validateOrderTransition(transition)).toEqual({ ok: true });
        expect(Object.keys(transition)).toEqual(['command', 'before', 'params', 'result']);
    });

    test('registers transition types and functions as generated names', async () => {
        const analysis = await check({
            'collision.dt': `context Collision {
  id OId: UUID
  value OTransition { x: Int }
  value validateOTransition { x: Int }
  aggregate O {
    id: OId
    v: OTransition
    create command make(id: OId, v: OTransition)
      changes id = id, v = v
  }
}`,
        });
        expect(analysis.diagnostics.filter((d) => d.code === 'M011').map((d) => d.message)).toEqual([
            "Generated TypeScript name 'OTransition' for observed transitions of 'O' collides with value object 'OTransition'.",
            "Generated TypeScript name 'validateOTransition' for transition validator of 'O' collides with value object 'validateOTransition'.",
        ]);
    });

    test('accumulates applicable contract violations after availability with or without Int parameters', () => {
        const checks = {
            requires: {
                go: { ok: (_before: unknown, p: { x: number }) => p.x > 0 },
                back: { ok: (_before: unknown, p: { y: string }) => p.y !== '' },
            },
            invariants: { approved: () => true },
        };
        const run = (command: 'go' | 'back', x = 0) => {
            const go = command === 'go';
            const before = { state: go ? 'S1' : 'S2', id: 'id', n: 1 };
            const aggregate = { ...before, state: go ? 'S2' : 'S1', n: go ? x : 2 };
            return Shop.validateGuardedTransition(
                {
                    command,
                    before,
                    params: go ? { x } : { y: '' },
                    result: runtime.ok({ [go ? 'went' : 'backed']: { aggregate, events: {} } }),
                },
                checks,
            );
        };
        // Force an availability failure while keeping the source state eligible for requires and ensures.
        const { go, back } = Shop.GuardedAvailability.commands;
        const goSources = go['*'];
        const backSources = back['*'];
        try {
            go['*'] = [];
            back['*'] = [];
            for (const command of ['go', 'back'] as const) {
                expect(violations(run(command)).map((v) => v.kind)).toEqual(['availability', 'requires', 'ensures']);
            }
            expect(violations(run('go', 0.5))).toMatchObject([{ kind: 'availability' }, { kind: 'requires', id: 'Shop.Guarded:go:params:integer.x' }]);
        } finally {
            go['*'] = goSources;
            back['*'] = backSources;
        }
    });

    test('requires checks per command and invariant, and always runs expression checks', () => {
        const checks = {
            requires: {
                go: { ok: (_before: unknown, p: { x: number }) => p.x > 0 },
                back: { ok: (_before: unknown, p: { y: string }) => p.y !== '' },
            },
            invariants: { approved: () => true },
        };
        const good = Shop.validateGuardedTransition(
            {
                command: 'back',
                before: { state: 'S2', id: 'id', n: 1 },
                params: { y: 'q' },
                result: runtime.ok({ backed: { aggregate: { state: 'S1', id: 'id', n: 1 }, events: {} } }),
            },
            checks,
        );
        expect(good).toEqual({ ok: true });
        const negative = Shop.validateGuardedTransition(
            {
                command: 'back',
                before: { state: 'S2', id: 'id', n: 1 },
                params: { y: 'q' },
                result: runtime.ok({ backed: { aggregate: { state: 'S1', id: 'id', n: -1 }, events: {} } }),
            },
            checks,
        );
        expect(violations(negative).map((v) => v.kind)).toEqual(['invariant']);
        expect(violations(negative)[0]).toMatchObject({
            id: 'Shop.Guarded:invariant:nonNegative',
            source: 'n >= 0',
            site: { file: 'orders.dt', line: at(MODEL, 'command back(') },
        });
    });
});
