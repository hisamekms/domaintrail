import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { check, generateFromAnalysis } from '../test-helpers.js';

let dir: string;

beforeAll(async () => {
    const analysis = await check({
        'optional.dt': `context Tasks {
  id WorkId: UUID
  id EntryId: UUID
  error TooEarly { note: String? }
  event Finished { total: Int }
  enum Flag { On Off }
  value Detail { note: String? }
  union Content { Text { detail: Detail? } Empty }
  function due(d: Int?, now: Int): Bool { d == null || now >= d }
  function has(d: Int?): Bool { d != null }
  function zero(d: Int?): Bool { 0 == d }
  function sameInt(a: Int?, b: Int?): Bool { a == b }
  function differentDecimal(a: Decimal(2)?, b: Int?): Bool { a != b }
  function sameFlag(a: Flag?, b: Flag?): Bool { a == b }
  function sameContent(a: Content?, b: Content?): Bool { a == b }
  function label(detail: Detail?): String { detail?.note ?? "fallback" }
  function enabled(flag: Bool?): Bool { flag ?? true }
  value Window {
    deadline: Int?
    invariant empty { deadline == null }
  }
  aggregate Work {
    id: WorkId
    deadline: Int?
    note: String?
    initial Draft
    state Draft
    state Done { extra: String? }
    command finish(next: Int?, now: Int) {
      requires due { deadline == null || now >= deadline } else TooEarly
      outcome finished: Draft -> Done select { deadline == null }
        changes deadline = next
        emits Finished?
        ensures { after.deadline == null && (emitted.Finished == null || emitted.Finished.total > 0) }
      outcome waiting: Draft -> Draft select { deadline != null }
    }
  }
  aggregate Entry {
    id: EntryId
    references work: WorkId -> Work unique
    deadline: Int?
    initial Open
    state Open
  }
  rule NoMatchingDeadline "Deadlines must differ" {
    for w: Work, e: Entry? by work
    never (e != null && w.deadline == e.deadline)
  }
  rule KeepDeadlineWithOpenEntry "Keep the deadline while the entry is open" {
    for w: Work, e: Entry? by work
    never (e is Open && w.deadline changes)
  }
}`,
    });
    expect(analysis.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-optional-null-'));
    for (const file of generateFromAnalysis(analysis)) await writeFile(path.join(dir, file.path), file.content);
});

afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
});

test('generated functions distinguish absence from falsy values', async () => {
    const { due, has, zero, sameInt, differentDecimal, sameFlag, sameContent, label, enabled } = await import(path.join(dir, 'Tasks.ts'));
    for (const absent of [null, undefined]) {
        expect(due(absent, -5)).toBe(true);
        expect(due(absent, 5)).toBe(true);
        expect(has(absent)).toBe(false);
        expect(zero(absent)).toBe(false);
        expect(label(absent)).toBe('fallback');
        expect(label({ note: absent })).toBe('fallback');
        expect(enabled(absent)).toBe(true);
        for (const other of [null, undefined]) {
            expect(sameInt(absent, other)).toBe(true);
            expect(differentDecimal(absent, other)).toBe(false);
            expect(sameFlag(absent, other)).toBe(true);
            expect(sameContent(absent, other)).toBe(true);
            expect(sameContent({ kind: 'Text', detail: absent }, { kind: 'Text', detail: other })).toBe(true);
            expect(sameContent({ kind: 'Text', detail: { note: absent } }, { kind: 'Text', detail: { note: other } })).toBe(true);
        }
        expect(sameFlag(absent, 'On')).toBe(false);
        expect(sameContent(absent, { kind: 'Empty' })).toBe(false);
    }
    expect(due(0, -5)).toBe(false);
    expect(has(0)).toBe(true);
    expect(zero(0)).toBe(true);
    expect(differentDecimal('0.00', 0)).toBe(false);
    expect(sameFlag('On', 'Off')).toBe(false);
    expect(sameContent({ kind: 'Text', detail: { note: '' } }, { kind: 'Text', detail: {} })).toBe(false);
    expect(label({ note: '' })).toBe('');
    expect(enabled(false)).toBe(false);
});

test('generated constructors, command checks and rules read absent fields without rewriting records', async () => {
    const {
        checkWindow,
        decideFinishWork,
        checkFinishWorkRequires,
        checkFinishWorkChoice,
        checkFinishWorkEnsures,
        NoMatchingDeadlineRuleDescriptor,
        KeepDeadlineWithOpenEntryRuleDescriptor,
    } = await import(path.join(dir, 'Tasks.ts'));
    const { eventList } = await import(path.join(dir, '_runtime.ts'));
    const finish = decideFinishWork({ Draft: () => ({ ok: true, value: { finished: { set: { deadline: null }, events: {} } } }) });
    for (const [absent, other] of [
        [null, undefined],
        [undefined, null],
    ]) {
        const window = { deadline: absent };
        expect(checkWindow(window)).toEqual([]);
        expect(window.deadline).toBe(absent);
        const before = { id: 'work', state: 'Draft', deadline: absent, note: absent };
        const params = { next: absent, now: -5 };
        const aggregate = { ...before, state: 'Done', deadline: other, note: other, extra: absent };
        const result = { finished: { aggregate, events: { 'Tasks.Finished': absent } }, waiting: undefined };
        expect(checkFinishWorkRequires(before, params)).toBeUndefined();
        expect(checkFinishWorkChoice({})(before, params)).toEqual({ finished: true, waiting: false });
        expect(finish(before, params)).toMatchObject({ ok: true, value: { finished: { aggregate: { deadline: null } } } });
        expect(finish({ ...before, deadline: 0 }, params)).toEqual({ ok: false, error: { type: 'Tasks.TooEarly' } });
        expect(finish({ ...before, deadline: 0, note: '' }, params)).toEqual({ ok: false, error: { type: 'Tasks.TooEarly', note: '' } });
        expect(checkFinishWorkEnsures(before, params, result)).toBeUndefined();
        expect(eventList(result.finished.events)).toEqual([]);
        expect(checkFinishWorkEnsures(before, { ...params, next: 0 }, result)?.kind).toBe('changes');
        expect(checkFinishWorkEnsures(before, params, { finished: { ...result.finished, aggregate: { ...aggregate, extra: '' } } })?.kind).toBe('unchanged');
        expect(
            checkFinishWorkEnsures(before, { ...params, next: 0 }, { finished: { ...result.finished, aggregate: { ...aggregate, deadline: 0 } } })?.kind,
        ).toBe('ensures');
        expect(NoMatchingDeadlineRuleDescriptor.holds(before, absent)).toBe(true);
        const entry = { work: 'work', state: 'Open', deadline: other };
        expect(NoMatchingDeadlineRuleDescriptor.holds(before, entry)).toBe(false);
        expect(KeepDeadlineWithOpenEntryRuleDescriptor.holds(before, entry, aggregate)).toBe(true);
        expect(KeepDeadlineWithOpenEntryRuleDescriptor.holds(before, absent, { ...aggregate, deadline: 0 })).toBe(true);
        expect(KeepDeadlineWithOpenEntryRuleDescriptor.holds(before, entry, { ...aggregate, deadline: 0 })).toBe(false);
        expect(KeepDeadlineWithOpenEntryRuleDescriptor.holds(undefined, entry, { ...aggregate, deadline: 0 })).toBe(true);
    }
    expect(checkWindow({ deadline: 0 })).toEqual(['empty']);
    expect(checkWindow({ deadline: NaN })).toContain('integer.deadline');
});

test('exact event contracts ignore absent events and reject unexpected present events', async () => {
    const { eventContractViolations } = await import(path.join(dir, '_runtime.ts'));
    const contracts = [{ key: 'Tasks.Finished', lower: 0, upper: 1, from: ['Draft'], to: ['Done'] }];
    for (const absent of [null, undefined]) {
        const events = { 'Tasks.Finished': absent, 'Tasks.Unexpected': absent };
        expect(eventContractViolations(events, contracts, 'Draft', 'Done', true)).toEqual([]);
    }
    const events = { 'Tasks.Unexpected': { type: 'Tasks.Unexpected' } };
    expect(eventContractViolations(events, contracts, 'Draft', 'Done', true)).toMatchObject([{ id: 'Tasks.Unexpected', kind: 'events' }]);
});

test('generated TypeScript continues to reject null arguments and fields', async () => {
    const probe = path.join(dir, 'typecheck.ts');
    await writeFile(
        probe,
        `import { due, checkWindow } from './Tasks.js';
due(undefined, -5);
checkWindow({ deadline: undefined });
// @ts-expect-error -- absence is represented by undefined in the function's type.
due(null, -5);
// @ts-expect-error -- absence is represented by undefined in the field's type.
checkWindow({ deadline: null });`,
    );
    const tsc = path.resolve(import.meta.dir, '../../../../node_modules/.bin/tsc');
    const result = Bun.spawnSync([process.execPath, tsc, '--noEmit', '--strict', '--target', 'ES2023', '--module', 'preserve', probe], { cwd: dir });
    expect(result.stdout.toString() + result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
});
