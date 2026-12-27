// `match` (Phase 2, A0 form): one case per variant of a union, fields bound by name, checked and generated.
import { afterAll, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { check, generateFromAnalysis } from '../test-helpers.js';

const dirs: string[] = [];
afterAll(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
});

const MODEL = (cases: string) => `context M {
  union Shift {
    Staffed { hours: Int  staff: Int }
    Open { hours: Int }
    Closed
  }
  value Day {
    shift: Shift
    limit: Int
    invariant withinLimit { match (shift) { ${cases} } <= limit }
  }
}`;

test('a match checks every discriminator and evaluates', async () => {
    const a = await check({ 'm.dt': MODEL('Staffed { hours, staff } => hours * staff, Open { hours } => hours, Closed => 0') });
    expect(a.diagnostics).toEqual([]);
    const files = generateFromAnalysis(a);
    const ts = files.find((f) => f.path === 'M.ts')!.content;
    expect(ts).toContain("$0?.kind === 'Closed' ? 0 : $unexpectedMatch('M.Shift',");
    expect(ts).toContain('<= day.limit');
    const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-match-'));
    dirs.push(dir);
    for (const f of files) await writeFile(path.join(dir, f.path), f.content);
    const { M } = await import(path.join(dir, 'index.ts'));
    expect(M.checkDay({ shift: { kind: 'Staffed', hours: 8, staff: 2 }, limit: 16 })).toEqual([]);
    expect(M.checkDay({ shift: { kind: 'Staffed', hours: 8, staff: 3 }, limit: 16 })).toEqual(['withinLimit']);
    expect(M.checkDay({ shift: { kind: 'Open', hours: 20 }, limit: 16 })).toEqual(['withinLimit']);
    expect(M.checkDay({ shift: { kind: 'Closed' }, limit: 0 })).toEqual([]);
    expect(() => M.checkDay({ shift: { kind: 'Unknown' }, limit: 0 })).toThrow('M.Shift.kind received "Unknown"');
});

test('match errors: a missing variant, an unknown one, a duplicate, an unknown field, mixed types', async () => {
    const errors = async (cases: string) => (await check({ 'm.dt': MODEL(cases) })).diagnostics.filter((d) => d.severity === 'error').map((d) => d.message);
    expect(await errors('Staffed { hours } => hours, Open { hours } => hours')).toEqual(["'match' over 'Shift' has no case for 'Closed'."]);
    expect(await errors('Staffed { hours } => hours, Open { hours } => hours, Closed => 0, Gone => 0')).toEqual(["Union 'Shift' has no variant 'Gone'."]);
    expect(await errors('Staffed { hours } => hours, Open { hours } => hours, Open => 1, Closed => 0')).toEqual(["Variant 'Open' has two cases."]);
    expect(await errors('Staffed { minutes } => 1, Open { hours } => hours, Closed => 0')).toEqual(["Variant 'Staffed' has no field 'minutes'."]);
    expect(await errors('Staffed { hours } => hours, Open { hours } => "x", Closed => 0')).toEqual([
        "The cases of 'match' give 'Int' and 'String': every case must have the same type.",
    ]);
});

test('strict TypeScript evaluates enum and grouped matches in functions and command checks', async () => {
    const a = await check({
        'common.dt': 'shared context Common { enum Action { Approve Revise Withdraw Resume } }',
        'review.dt': `context Review {
          union Hold { None Invalid Held { code: String } }
          union Request by action: Action { Approve Revise Withdraw Resume }
          enum Only { One }
          union Single { One { code: String } }
          function singleEnum(unexpectedMatch: Only): Bool { match (unexpectedMatch) { One => true } }
          function singleUnion(s: Single): String { match (s) { One { code } => code } }
          function shortCircuit(a: Action, bypass: Bool): Bool {
            bypass || match (a) { Approve | Revise => true, Withdraw | Resume => false }
          }
          function delay(a: Action): Int {
            match (a) { Approve => 1, Revise => 2, Withdraw => 3, Resume => 4 }
          }
          function blocked(a: Action): Bool {
            match (a) { Approve | Revise => true, Withdraw | Resume => false }
          }
          function blockedIfPresent(a: Action?): Bool {
            a != null && match (a) { Approve | Revise => true, Withdraw | Resume => false }
          }
          function narrowed(a: Action): Int {
            a == Action.Approve ? match (a) { Withdraw | Resume => 2, Approve | Revise => 1 } : 0
          }
          function constant(): Int {
            match (Action.Resume) { Approve | Revise => 1, Withdraw => 2, Resume => match (Action.Approve) { Approve => 3, Revise | Withdraw | Resume => 4 } }
          }
          function holdCode(h: Hold): String { match (h) { None | Invalid => "", Held { code } => code } }
          function requestBlocked(r: Request): Bool { match (r.action) { Approve | Revise => true, Withdraw | Resume => false } }
          function requestVariant(r: Request): Bool { match (r) { Approve | Revise => true, Withdraw | Resume => false } }
          id TicketId: UUID
          aggregate Ticket {
            id: TicketId
            action: Action
            score: Int
            initial Open
            state Open
            state Pending
            state Closed
            invariant acceptable { match (action) { Withdraw | Resume => score >= 0, Approve | Revise => score > 0 } }
            command screened(a: Action, r: Request) Open -> Open
              requires validEnum { a == Action.Approve || a == Action.Revise } else Unavailable
              requires validUnion { r.action == Action.Approve || r.action == Action.Revise } else Unavailable
              requires allowed { blocked(a) && requestVariant(r) } else Unavailable
            command review(a: Action) {
              requires allowed { match (a) { Withdraw => false, Approve | Revise | Resume => true } } else Unavailable
              outcome kept: Open | Pending -> Pending select { match (a) { Approve | Revise => true, Withdraw | Resume => false } }
                changes score = match (a) { Revise => 2, Approve | Withdraw | Resume => 1 }
                ensures { match (after.action) { Revise => after.score > before.score, Approve | Withdraw | Resume => after.score > 0 } }
              outcome closed: Open | Pending -> Closed select { match (a) { Resume => true, Approve | Revise | Withdraw => false } }
            }
          }
          function grouped(t: Ticket): Int {
            match (t) { Open | Pending | Closed => t.score }
          }
          function openScore(t: Ticket): Int {
            match (t) { Open | Pending => match (t) { Open => t.score, Pending => t.score + 1 }, Closed => 0 }
          }
          id SiteId: UUID
          aggregate Site {
            id: SiteId
            state Open
            state Closed
            kind WalkIn { initial Open capacity: Int }
            kind Pickup { initial Closed capacity: Int }
            kind Delivery { initial Open }
          }
          function capacity(s: Site): Int {
            match (s) { WalkIn | Pickup => match (s) { Open => s.capacity, Closed => s.capacity + 1 }, Delivery => 0 }
          }
          error Unavailable
        }`,
    });
    expect(a.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const files = generateFromAnalysis(a);
    const ts = files.find((f) => f.path === 'Review.ts')!.content;
    expect(ts).toContain('= a as Common.Action; switch (');
    expect(ts).toContain('= r.action as Common.Action; switch (');
    expect(ts).toContain("default: return $unexpectedMatch('Common.Action',");
    expect(ts).toMatch(/\$\d+\?\.kind === 'None' \|\| \$\d+\?\.kind === 'Invalid'/);
    expect(ts).toContain("t.state === 'Open' || t.state === 'Pending'");
    const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-match-'));
    dirs.push(dir);
    for (const f of files) await writeFile(path.join(dir, f.path), f.content);
    const tsc = path.join(import.meta.dir, '..', '..', '..', '..', 'node_modules', '.bin', 'tsc');
    const checked = Bun.spawnSync(
        [
            process.execPath,
            tsc,
            '--noEmit',
            '--strict',
            '--noUnusedLocals',
            '--target',
            'ES2023',
            '--module',
            'preserve',
            '--moduleResolution',
            'bundler',
            'index.ts',
        ],
        { cwd: dir },
    );
    expect(checked.stdout.toString() + checked.stderr.toString()).toBe('');
    expect(checked.exitCode).toBe(0);

    const generated = await import(path.join(dir, 'index.ts'));
    const { Review } = generated;
    expect(generated).not.toHaveProperty('unexpectedMatch');
    expect(['Approve', 'Revise', 'Withdraw', 'Resume'].map(Review.delay)).toEqual([1, 2, 3, 4]);
    expect(['Approve', 'Revise', 'Withdraw', 'Resume', undefined].map(Review.blockedIfPresent)).toEqual([true, true, false, false, false]);
    for (const a of ['X', null, undefined]) {
        expect(() => Review.blocked(a)).toThrow(
            new Error(`DomainTrail match over Common.Action received ${typeof a === 'string' ? JSON.stringify(a) : String(a)}`),
        );
    }

    expect(Review.shortCircuit('X', true)).toBe(true);
    expect(() => Review.shortCircuit('X', false)).toThrow('Common.Action received "X"');
    expect(Review.narrowed('Approve')).toBe(1);
    expect(Review.narrowed('X')).toBe(0);
    expect(Review.singleEnum('One')).toBe(true);
    expect(() => Review.singleEnum('X')).toThrow('Review.Only received "X"');
    expect(Review.singleUnion({ kind: 'One', code: 'one' })).toBe('one');
    expect(() => Review.singleUnion({ kind: 'X', code: 'one' })).toThrow('Review.Single.kind received "X"');
    expect(Review.constant()).toBe(3);
    expect(Review.holdCode({ kind: 'None' })).toBe('');
    expect(Review.holdCode({ kind: 'Invalid' })).toBe('');
    expect(Review.holdCode({ kind: 'Held', code: 'held' })).toBe('held');
    expect(() => Review.holdCode({ kind: 'X'.repeat(1_000), code: 'private' })).toThrow(
        new Error(`DomainTrail match over Review.Hold.kind received "${'X'.repeat(80)}…"`),
    );
    expect(() => Review.holdCode({ kind: { code: 'private' } })).toThrow('Review.Hold.kind received <object>');
    expect(() => Review.holdCode(null)).toThrow('Review.Hold.kind received undefined');
    expect(Review.requestBlocked({ action: 'Resume' })).toBe(false);
    expect(() => Review.requestBlocked({ action: 'X' })).toThrow('Common.Action received "X"');
    expect(Review.requestVariant({ action: 'Revise' })).toBe(true);
    expect(Review.requestVariant({ action: 'Resume' })).toBe(false);
    expect(() => Review.requestVariant({ action: 'X' })).toThrow('Review.Request.action received "X"');
    expect(['Open', 'Pending', 'Closed'].map((state) => Review.openScore({ state, score: 3 }))).toEqual([3, 4, 0]);
    expect(Review.capacity({ kind: 'WalkIn', state: 'Open', capacity: 5 })).toBe(5);
    expect(Review.capacity({ kind: 'Pickup', state: 'Closed', capacity: 5 })).toBe(6);
    expect(Review.capacity({ kind: 'Delivery', state: 'Open' })).toBe(0);
    expect(() => Review.openScore({ state: 'X', score: 3 })).toThrow('Review.Ticket.state received "X"');
    expect(Review.grouped({ state: 'Closed', score: 3 })).toBe(3);
    expect(() => Review.grouped({ state: 'X', score: 3 })).toThrow('Review.Ticket.state received "X"');
    expect(() => Review.capacity({ kind: 'X', state: 'Open' })).toThrow('Review.Site.kind received "X"');
    expect(() => Review.capacity({ kind: 'WalkIn', state: 'X', capacity: 5 })).toThrow('Review.Site.state received "X"');

    const ticket = { state: 'Open', id: '6f1c2f4e-8a3b-4c5d-9e7f-0a1b2c3d4e5f', action: 'Revise', score: 1 };
    expect(Review.checkTicket({ ...ticket, score: 0 })).toEqual(['acceptable']);
    expect(() => Review.checkTicket({ ...ticket, action: 'X' })).toThrow('Common.Action received "X"');
    expect(Review.checkReviewTicketRequires(ticket, { a: 'Withdraw' })).toBe('allowed');
    expect(() => Review.checkReviewTicketRequires(ticket, { a: 'X' })).toThrow('Common.Action received "X"');
    const decision = Review.decideScreenedTicket({
        Open: () => {
            throw new Error('The input guard must reject before the decision runs');
        },
    });
    const invalidEnum = { a: 'X', r: { action: 'Approve' } };
    const invalidUnion = { a: 'Approve', r: { action: 'X' } };
    expect(Review.checkScreenedTicketRequires(ticket, invalidEnum)).toBe('validEnum');
    expect(Review.checkScreenedTicketRequires(ticket, invalidUnion)).toBe('validUnion');
    for (const params of [invalidEnum, invalidUnion]) {
        expect(decision(ticket, params)).toEqual({ ok: false, error: { type: 'Review.Unavailable' } });
    }
    expect(Review.checkReviewTicketChoice({})(ticket, { a: 'Revise' })).toEqual({ kept: true, closed: false });
    expect(() => Review.checkReviewTicketChoice({})(ticket, { a: 'X' })).toThrow('Common.Action received "X"');
    const after = { ...ticket, state: 'Pending', score: 2 };
    const result = (aggregate: typeof after) => ({ kept: { aggregate, events: {} } });
    expect(Review.checkReviewTicketEnsures(ticket, { a: 'Revise' }, result(after))).toBeUndefined();
    expect(() => Review.checkReviewTicketEnsures(ticket, { a: 'X' }, result(after))).toThrow('Common.Action received "X"');
    const malformedAfter = result({ ...after, action: 'X' });
    expect(Review.checkReviewTicketEnsures(ticket, { a: 'Revise' }, malformedAfter)).toMatchObject({ kind: 'unchanged' });
    expect(() => Review.checkReviewTicketEnsures({ ...ticket, action: 'X' }, { a: 'Revise' }, malformedAfter)).toThrow('Common.Action received "X"');
    expect(Review.checkReviewTicketEnsures(ticket, { a: 'Revise' }, result({ ...after, score: 3 }))).toMatchObject({ kind: 'changes' });
    expect(Review.checkReviewTicketEnsures({ ...ticket, score: 2 }, { a: 'Revise' }, result(after))).toMatchObject({ kind: 'ensures' });
});

test('a union group is exhaustive, rejects repeats and cannot bind fields', async () => {
    const errors = async (cases: string) => (await check({ 'm.dt': MODEL(cases) })).diagnostics.map((d) => [d.code, d.message, d.hint]);
    expect(await errors('Staffed | Open => 1')).toEqual([['M009', "'match' over 'Shift' has no case for 'Closed'.", undefined]]);
    expect(await errors('Staffed | Open | Open => 1, Closed | Staffed => 0')).toEqual([
        ['M009', "Variant 'Open' has two cases.", undefined],
        ['M009', "Variant 'Staffed' has two cases.", undefined],
    ]);
    expect(await errors('Staffed | Open { hours } => hours, Closed => 0')).toEqual([
        ['M009', 'A grouped case cannot bind fields.', 'write separate cases to read fields'],
    ]);
});
