import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  enum SlotEvent { Reacquired Released StageRecorded Unknown }
  value Detail { note: String? }
  union Content { Text { detail: Detail? } Empty }
  union Reading { Found { position: Int? } Missed Skipped }
  value Slot { released: Int }
  function ternary(released: Bool, current: Slot?): Int? {
    released && current != null ? current.released : (null)
  }
  function firstPosition(found: Bool, skipped: Bool, position: Int): Int? {
    first { found => position, skipped => (null), else => null }
  }
  function releasePosition(event: SlotEvent, current: Slot?, position: Int): Int? {
    match (event) { Reacquired | Unknown => null, Released => position, StageRecorded => current?.released }
  }
  function readPosition(reading: Reading, include: Bool): Int? {
    match (reading) { Missed | Skipped => (include ? null : null), Found { position } => position }
  }
  function byState(work: Work): String? {
    match (work) { Draft | Pending => null, Done { extra } => extra }
  }
  function byKind(work: Channel): Int? {
    match (work) { Online { position } => position, Mail | Phone => (null) }
  }
  function caller(event: SlotEvent, current: Slot?, position: Int): Int {
    checked(releasePosition(event, current, position))
  }
  function checked(value: Int?): Int { value == null ? -1 : value + 1 }
  function fallbackTernary(found: Bool, skipped: Bool): Int {
    (found ? 0 : (skipped ? null : null)) ?? 1
  }
  function missingTernary(found: Bool): Bool { (found ? 0 : null) == null }
  function fallbackFirst(found: Bool, skipped: Bool): Int {
    (first { found => 0, skipped => null, else => null }) ?? 1
  }
  function missingFirst(found: Bool): Bool { (first { found => 0, else => null }) != null }
  function fallbackMatch(flag: Flag): Int { (match (flag) { On => 0, Off => null }) ?? 1 }
  function missingMatch(flag: Flag): Bool { (match (flag) { On => 0, Off => null }) == null }
  function shadow(found: Bool, undefined: Int): Int? { found ? undefined : null }
  function fallbackShadow(found: Bool, undefined: Int): Int { (found ? 0 : null) ?? undefined }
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
    distinctNames: Bool?
    distinctSlots: Bool?
    sameNames: Bool?
    initial Draft
    state Draft
    state Pending
    state Done { extra: String? }
    command record(keep: Bool, text: String) {
      outcome recorded: Draft -> Draft
        changes note = keep ? text : null
    }
    command label(fallback: String) Draft -> Draft, Done -> Done
      changes note = match (before) { Draft => null, Done => "done" } ?? fallback
    command labelNested(found: Bool, fallback: String) Draft -> Draft, Done -> Done
      changes note = match (before) { Draft => (found ? null : null), Done { extra } => extra } ?? fallback
    command classify(names: String[0..*], slots: Slot[0..*]) Draft -> Draft, Done -> Done
      changes distinctNames = match (before) { Draft => names.unique(), Done => null } ?? false,
        distinctSlots = match (before) { Draft => slots.unique(s => s.released), Done => null } ?? false,
        sameNames = match (before) { Draft => names.every(a => names.every(b => a == b)), Done => null } ?? false
    command finish(next: Int?, now: Int) {
      requires due { deadline == null || now >= deadline } else TooEarly
      outcome finished: Draft -> Done select { deadline == null }
        changes deadline = next
        emits Finished?
        ensures { after.deadline == null && (emitted.Finished == null || emitted.Finished.total > 0) }
      outcome waiting: Draft -> Draft select { deadline != null }
    }
  }
  id ChannelId: UUID
  aggregate Channel {
    id: ChannelId
    kind Online { position: Int }
    kind Mail {}
    kind Phone {}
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

test('generated ternary, first and enum, union, state and kind matches give undefined for null branches', async () => {
    const { ternary, firstPosition, releasePosition, readPosition, byState, byKind, checked, caller } = await import(path.join(dir, 'Tasks.ts'));
    const cases = [
        [ternary(false, { released: 0 }), undefined],
        [ternary(true, undefined), undefined],
        [ternary(true, { released: 0 }), 0],
        [firstPosition(true, true, 0), 0],
        [firstPosition(false, true, 0), undefined],
        [firstPosition(false, false, 0), undefined],
        [releasePosition('Released', undefined, 0), 0],
        [releasePosition('Reacquired', { released: 0 }, 3), undefined],
        [releasePosition('Unknown', { released: 0 }, 3), undefined],
        [releasePosition('StageRecorded', { released: 0 }, 3), 0],
        [releasePosition('StageRecorded', undefined, 3), undefined],
        [readPosition({ kind: 'Found', position: 0 }, false), 0],
        [readPosition({ kind: 'Missed' }, true), undefined],
        [readPosition({ kind: 'Skipped' }, false), undefined],
        [byState({ state: 'Done', extra: '' }), ''],
        [byState({ state: 'Draft' }), undefined],
        [byState({ state: 'Pending' }), undefined],
        [byKind({ kind: 'Online', position: 0 }), 0],
        [byKind({ kind: 'Mail' }), undefined],
        [byKind({ kind: 'Phone' }), undefined],
    ];
    for (const [result, expected] of cases) {
        expect(result).toBe(expected);
        if (typeof expected !== 'string') expect(checked(result)).toBe(expected === undefined ? -1 : 1);
    }
    expect(caller('Reacquired', { released: 0 }, 3)).toBe(-1);
    expect(caller('Released', { released: 0 }, 3)).toBe(4);
});

test('generated branch results use plain undefined where it is in scope', async () => {
    const ts = await readFile(path.join(dir, 'Tasks.ts'), 'utf8');
    expect(ts).toContain('return ((released && (current != null)) ? current.released : undefined);');
    expect(ts).toContain('return (found ? position : (skipped ? undefined : undefined));');
    expect(ts).toContain("case 'Reacquired': case 'Unknown': return undefined;");
    expect(ts).toContain('return (found ? undefined : void 0);');
    expect(ts).toContain('((() => undefined)() ?? params.fallback)');
    expect(ts).toContain("((() => 'done')() ?? params.fallback)");
    expect(ts).toContain('((() => (params.found ? undefined : undefined))() ?? params.fallback)');
    expect(ts).toContain('(work.extra ?? params.fallback)');
});

test('coalescing and null comparisons preserve value and absent branches', async () => {
    const { fallbackTernary, missingTernary, fallbackFirst, missingFirst, fallbackMatch, missingMatch, shadow, fallbackShadow } = await import(
        path.join(dir, 'Tasks.ts')
    );
    for (const found of [false, true]) {
        expect(fallbackTernary(found, false)).toBe(found ? 0 : 1);
        expect(missingTernary(found)).toBe(!found);
        expect(fallbackFirst(found, true)).toBe(found ? 0 : 1);
        expect(missingFirst(found)).toBe(found);
        expect(fallbackMatch(found ? 'On' : 'Off')).toBe(found ? 0 : 1);
        expect(missingMatch(found ? 'On' : 'Off')).toBe(!found);
        expect(shadow(found, 0)).toBe(found ? 0 : undefined);
        expect(fallbackShadow(found, 1)).toBe(found ? 0 : 1);
    }
});

test('the generated changes contract accepts an omitted optional field for an absent branch', async () => {
    const { checkRecordWorkEnsures, decideRecordWork } = await import(path.join(dir, 'Tasks.ts'));
    const before = { id: 'work', state: 'Draft', note: 'old note' };
    for (const [keep, note] of [
        [true, ''],
        [false, undefined],
    ] as const) {
        const params = { keep, text: '' };
        const set = note === undefined ? {} : { note };
        const decide = decideRecordWork({ Draft: () => ({ ok: true, value: { recorded: { set: { note }, events: {} } } }) });
        const aggregate = { id: 'work', state: 'Draft', ...set };
        expect(decide(before, params)).toEqual({ ok: true, value: { recorded: { aggregate, events: {} } } });
        expect(checkRecordWorkEnsures(before, params, { recorded: { aggregate, events: {} } })).toBeUndefined();
        expect(checkRecordWorkEnsures(before, params, { recorded: { aggregate: before, events: {} } })).toMatchObject({ kind: 'changes', field: 'note' });
    }
});

test('a specialized match can still use a fallback', async () => {
    const { checkLabelWorkEnsures, checkLabelNestedWorkEnsures } = await import(path.join(dir, 'Tasks.ts'));
    for (const [state, note] of [
        ['Draft', 'fallback'],
        ['Done', 'done'],
    ]) {
        const before = { id: 'work', state };
        const value = { [state]: { aggregate: { ...before, note }, events: {} } };
        expect(checkLabelWorkEnsures(before, { fallback: 'fallback' }, value)).toBeUndefined();
    }
    for (const before of [
        { id: 'work', state: 'Draft' },
        { id: 'work', state: 'Done', extra: '' },
    ]) {
        const note = before.extra ?? 'fallback';
        const value = { [before.state]: { aggregate: { ...before, note }, events: {} } };
        expect(checkLabelNestedWorkEnsures(before, { found: true, fallback: 'fallback' }, value)).toBeUndefined();
    }
});

test('specialized matches preserve Set comparisons and their fallbacks', async () => {
    const { checkClassifyWorkEnsures } = await import(path.join(dir, 'Tasks.ts'));
    const cases = [
        { state: 'Draft', names: ['a', 'b'], released: [0, 1], distinctNames: true, distinctSlots: true, sameNames: false },
        { state: 'Draft', names: ['a', 'a'], released: [0, 0], distinctNames: false, distinctSlots: false, sameNames: true },
        { state: 'Done', names: ['a'], released: [0], distinctNames: false, distinctSlots: false, sameNames: false },
    ];
    for (const { state, names, released, ...flags } of cases) {
        const before = { id: 'work', state };
        const params = { names, slots: released.map((value) => ({ released: value })) };
        const value = { [state]: { aggregate: { ...before, ...flags }, events: {} } };
        expect(checkClassifyWorkEnsures(before, params, value)).toBeUndefined();
    }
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
        `import { due, checkWindow, firstPosition, releasePosition } from './Tasks.js';
due(undefined, -5);
checkWindow({ deadline: undefined });
const optional: number | undefined = releasePosition('Reacquired', undefined, 0);
// @ts-expect-error -- the function can return undefined.
const required: number = firstPosition(false, false, 0);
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
