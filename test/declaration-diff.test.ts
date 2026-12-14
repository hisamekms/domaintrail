import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Ajv from 'ajv';
import { cliDeps, runCli } from '@domaintrail/dt';
import type { JsonDiagnostic } from '@domaintrail/kernel';
import type { DeclarationDiff } from '@domaintrail/modeling';

type Entry = DeclarationDiff['entries'][number];
type Report = {
    diagnostics: JsonDiagnostic[];
    decisions?: { review?: { declarations?: DeclarationDiff; changes?: unknown[] } };
    error?: string;
};

const roots: string[] = [];
afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function prepare(before: string, after: string) {
    const root = await mkdtemp(join(tmpdir(), 'domaintrail-declarations-'));
    roots.push(root);
    const file = join(root, 'model.dt');
    const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=DomainTrail Test', '-c', 'user.email=dt@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
    git('init', '-q');
    await writeFile(file, before);
    git('add', '.');
    git('commit', '-qm', 'base');
    await writeFile(file, after);
    return root;
}

async function run(root: string, ...args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(['-r', root, 'check', ...args], { out: (l) => out.push(l), err: (l) => err.push(l) }, cliDeps());
    return { code, out, err };
}

async function check(root: string, ...args: string[]) {
    const result = await run(root, '--base', 'HEAD', '--json', ...args);
    const report = JSON.parse(result.out[0]!) as Report;
    expect(report.diagnostics.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(result.code).toBe(0);
    return report;
}

const review = (report: Report) => report.decisions?.review?.declarations;

function find(entries: Entry[], id: string, kind: Entry['kind'], declarationKind?: Entry['declarationKind']) {
    const found = entries.filter(
        (entry) => (entry.afterId ?? entry.beforeId) === id && entry.kind === kind && (!declarationKind || entry.declarationKind === declarationKind),
    );
    expect(found.length).toBe(1);
    return found[0]!;
}

const model = (version: 'Old' | 'New', label: string) => `
context ${version} {}
context Sales "${label}" {
    id ${version}Id "${label}": UUID
    id ItemId "${label}": UUID
    id GroupId: UUID
    id RecordId: UUID
    id ${version}RecordId "${label}": UUID
    aggregate ${version}Group "${label}" { id: ${version}Id }
    aggregate Group "${label}" {
        id: GroupId
        state Open "${label}"
        state Closed
        state ${version}State "${label}"
        initial Open
        create command start(id: GroupId) -> Open changes id = id
        command ${version === 'Old' ? 'old' : 'new'}() Open -> ${version}State
        command run() "${label}" {
            requires allowed "${label}" { true } else Rejected
            requires ${version === 'Old' ? 'old' : 'new'}Check { true } else Rejected
            outcome accepted: Open -> ${version === 'Old' ? 'Closed' : 'Open'} select { true } ensures { ${version === 'Old' ? 'true' : 'false'} }
            outcome ${version === 'Old' ? 'old' : 'new'}Branch: ${version}State -> Closed ensures { true }
        }
    }
    entity ${version}Record "${label}" { id: ${version}RecordId }
    entity Record "${label}" { id: RecordId }
    value ${version}Box {}
    value Box "${label}" {
        ${version === 'Old' ? 'old' : 'new'}Field: Int
        field: Int "${label}"
        invariant good "${label}" { true }
        invariant ${version === 'Old' ? 'old' : 'new'}Rule { true }
    }
    event ${version}Event
    event Happened "${label}"
    error Rejected
}`;

test('reports each target kind, keeps the other review fields, and validates the full and open reports', async () => {
    const root = await prepare(model('Old', 'Earlier'), model('New', 'Later'));
    const report = await check(root);
    const diff = review(report)!;
    expect(diff.schemaVersion).toBe(1);
    const open = await check(root, '--only-open');
    expect(review(open)).toEqual(diff);
    const ajv = new Ajv({ strict: false }).addSchema(await Bun.file(join(import.meta.dir, '../schema/decisions.schema.json')).json());
    const validate = ajv.compile(await Bun.file(join(import.meta.dir, '../schema/diagnostics.schema.json')).json());
    for (const data of [report, open]) {
        const valid = validate(data);
        expect({ valid, errors: validate.errors }).toEqual({ valid: true, errors: null });
    }
    const targets: [Entry['declarationKind'], string, string, string][] = [
        ['context', 'Old', 'New', 'Sales'],
        ['aggregate', 'Sales.OldGroup', 'Sales.NewGroup', 'Sales.Group'],
        ['entity', 'Sales.OldRecord', 'Sales.NewRecord', 'Sales.Record'],
        ['valueObject', 'Sales.OldBox', 'Sales.NewBox', 'Sales.Box'],
        ['idType', 'Sales.OldId', 'Sales.NewId', 'Sales.ItemId'],
        ['field', 'Sales.Box.oldField', 'Sales.Box.newField', 'Sales.Box.field'],
        ['state', 'Sales.Group#OldState', 'Sales.Group#NewState', 'Sales.Group#Open'],
        ['command', 'Sales.Group:old', 'Sales.Group:new', 'Sales.Group:run'],
        ['transition', 'Sales.Group:run->oldBranch', 'Sales.Group:run->newBranch', 'Sales.Group:run->accepted'],
        ['event', 'Sales.OldEvent', 'Sales.NewEvent', 'Sales.Happened'],
        ['invariant', 'Sales.Box.invariant.oldRule', 'Sales.Box.invariant.newRule', 'Sales.Box.invariant.good'],
        ['requires', 'Sales.Group:run.requires.oldCheck', 'Sales.Group:run.requires.newCheck', 'Sales.Group:run.requires.allowed'],
        ['ensures', 'Sales.Group:run->oldBranch.ensures', 'Sales.Group:run->newBranch.ensures', 'Sales.Group:run->accepted.ensures'],
    ];
    for (const [declarationKind, old, next, changed] of targets) {
        expect(find(diff.entries, old, 'removed', declarationKind)).toMatchObject({ beforeId: old, before: expect.any(Object), changes: [] });
        expect(find(diff.entries, next, 'added', declarationKind)).toMatchObject({ afterId: next, after: expect.any(Object), changes: [] });
        expect(find(diff.entries, changed, 'changed', declarationKind)).toMatchObject({ beforeId: changed, afterId: changed, changes: expect.any(Array) });
    }
    expect(find(diff.entries, 'Sales.Group:run->accepted', 'changed').changes).toEqual([
        { item: 'to', before: ['Sales.Group#Closed'], after: ['Sales.Group#Open'] },
    ]);
    expect(find(diff.entries, 'Sales.Group:run->accepted.ensures', 'changed')).toMatchObject({
        compatibility: 'unknown',
        basis: 'expression-implication-undecided',
    });
    expect(find(diff.entries, 'Sales.Group#OldState', 'removed')).toMatchObject({ compatibility: 'breaking', basis: 'state-removed' });
    expect(report.decisions?.review?.changes).toEqual(expect.any(Array));
    expect((await run(root, '--base', 'HEAD')).out.join('\n')).not.toContain('Declaration changes');
    expect(review(JSON.parse((await run(root, '--json')).out[0]!) as Report)).toBeUndefined();
});

test('uses one ADR 0050 entry for a move with a payload edit and compares paired references by identity', async () => {
    const root = await prepare(
        `context Sales { persistent event Sent { id: Int } }
         context Dispatch { id OldId: UUID value Record { id: OldId } event Dispatched }`,
        `context Sales {}
         context Dispatch { id NewId renamed from OldId: UUID value Record { id: Dispatch.NewId }
            persistent event Dispatched moved from Sales.Sent { id: String } }`,
    );
    const entries = review(await check(root))!.entries;
    expect(find(entries, 'Dispatch.Dispatched', 'renamed')).toEqual({
        kind: 'renamed',
        declarationKind: 'event',
        beforeId: 'Sales.Sent',
        afterId: 'Dispatch.Dispatched',
        compatibility: 'breaking',
        basis: 'persistent-event-payload-incompatible',
        changes: [
            {
                item: 'payload',
                before: { id: { type: 'Int', multiplicity: { form: 'single', lower: 1, upper: 1 } } },
                after: { id: { type: 'String', multiplicity: { form: 'single', lower: 1, upper: 1 } } },
            },
        ],
    });
    expect(find(entries, 'Dispatch.Dispatched', 'removed')).toMatchObject({ beforeId: 'Dispatch.Dispatched' });
    expect(find(entries, 'Dispatch.Dispatched.id', 'changed')).toMatchObject({ beforeId: 'Sales.Sent.id', basis: 'field-type-changed' });
    expect(find(entries, 'Dispatch.NewId', 'renamed')).toMatchObject({ beforeId: 'Dispatch.OldId', changes: [], basis: 'no-decisive-rule' });
    expect(entries.some(({ beforeId, afterId }) => beforeId === 'Dispatch.Record.id' || afterId === 'Dispatch.Record.id')).toBe(false);
    expect(entries.some(({ kind, beforeId }) => kind === 'removed' && beforeId === 'Sales.Sent')).toBe(false);
});

test('reports inferred moves and ignores paired reference spellings and fragment layout', async () => {
    const moved = await prepare(
        'context Old { value Self { original: Self? } }',
        'context New renamed from Old {} context New { value Self { original: New.Self? } }',
    );
    const entries = review(await check(moved))!.entries;
    expect(entries.map(({ kind, beforeId, afterId, changes }) => ({ kind, beforeId, afterId, changes }))).toEqual([
        { kind: 'renamed', beforeId: 'Old', afterId: 'New', changes: [] },
        { kind: 'renamed', beforeId: 'Old.Self', afterId: 'New.Self', changes: [] },
    ]);
    const layout = await prepare(
        'context Sales "Sales" { value Name { name: String } event Sent }',
        'context Sales { event Sent }\ncontext Sales "Sales" {\n// a comment\nvalue Name { name: String }\n}',
    );
    expect(review(await check(layout))).toEqual({ schemaVersion: 1, entries: [] });
});

test('tracks inherited fields and keeps compatible-looking persistent payload edits unknown', async () => {
    const root = await prepare(
        'context Sales { fields Payload { count: Int? } persistent event Sent with Payload persistent event Viewed { count: Int } }',
        'context Sales { fields Payload { count: Int } persistent event Sent with Payload persistent event Viewed { count: Int note: String? } }',
    );
    const entries = review(await check(root))!.entries;
    expect(find(entries, 'Sales.Sent', 'changed')).toMatchObject({ compatibility: 'breaking', basis: 'persistent-event-payload-incompatible' });
    expect(find(entries, 'Sales.Sent.count', 'changed')).toMatchObject({ compatibility: 'breaking', basis: 'field-made-required' });
    expect(find(entries, 'Sales.Viewed', 'changed')).toMatchObject({ compatibility: 'unknown', basis: 'no-decisive-rule' });
});

test('classifies shape changes and splits opposite constraint changes by declaration', async () => {
    const root = await prepare(
        `context Sales {
            id Key: Int
            value Record { removed: Int type: Int shape: Int optional: Int? invariant dropped "Dropped constraint" }
            persistent event Retired
            persistent event Changed { optional: Int? }
            persistent event Former
            event Transient
            aggregate Worker { id: Key command retired() command current() requires oldRule { true } else Rejected }
            error Rejected
        }`,
        `context Sales {
            id Key: UUID
            value Record { type: String shape: Int[0..*] optional: Int invariant added { true } }
            persistent event Changed { optional: Int? required: Int }
            event Former
            aggregate Worker { id: Key command started() command current() requires newRule "New precondition" else Rejected }
            error Rejected
        }`,
    );
    const entries = review(await check(root))!.entries;
    const outcomes: [string, Entry['kind'], Entry['compatibility'], string][] = [
        ['Sales.Key', 'changed', 'breaking', 'id-type-changed'],
        ['Sales.Record.removed', 'removed', 'breaking', 'field-removed'],
        ['Sales.Record.type', 'changed', 'breaking', 'field-type-changed'],
        ['Sales.Record.shape', 'changed', 'breaking', 'field-multiplicity-form-changed'],
        ['Sales.Record.optional', 'changed', 'breaking', 'field-made-required'],
        ['Sales.Record.invariant.dropped', 'removed', 'relaxed', 'constraint-removed'],
        ['Sales.Record.invariant.added', 'added', 'strengthened', 'constraint-added'],
        ['Sales.Retired', 'removed', 'breaking', 'persistent-event-removed'],
        ['Sales.Transient', 'removed', 'unknown', 'no-decisive-rule'],
        ['Sales.Changed', 'changed', 'breaking', 'persistent-event-payload-incompatible'],
        ['Sales.Former', 'changed', 'breaking', 'event-persistence-removed'],
        ['Sales.Worker:retired', 'removed', 'breaking', 'command-removed'],
        ['Sales.Worker:started', 'added', 'relaxed', 'command-added'],
        ['Sales.Worker:current.requires.oldRule', 'removed', 'relaxed', 'constraint-removed'],
        ['Sales.Worker:current.requires.newRule', 'added', 'strengthened', 'constraint-added'],
    ];
    for (const [id, kind, compatibility, basis] of outcomes) expect(find(entries, id, kind)).toMatchObject({ compatibility, basis });
});

test('classifies transition source sets and reports mixed source replacements as unknown', async () => {
    const model = (sources: string[]) => `context Sales { id GroupId: UUID aggregate Group {
        id: GroupId
        state A state B state C state D state E
        initial A
        create command start(id: GroupId) -> A changes id = id
        command open() A -> B | C
        command contract() ${sources[0]} -> D
        command expand() ${sources[1]} -> D
        command replace() ${sources[2]} -> E
        command close() D | E -> A
    } }`;
    const root = await prepare(model(['A | B', 'A', 'A | B']), model(['A', 'A | C', 'A | C']));
    const entries = review(await check(root))!.entries;
    expect(find(entries, 'Sales.Group:contract->D', 'changed')).toMatchObject({ compatibility: 'breaking', basis: 'transition-source-removed' });
    expect(find(entries, 'Sales.Group:expand->D', 'changed')).toMatchObject({ compatibility: 'relaxed', basis: 'transition-source-added' });
    expect(find(entries, 'Sales.Group:replace->E', 'changed')).toMatchObject({ compatibility: 'unknown', basis: 'mixed-source-changes' });
});

test('compares closed numeric intervals and leaves other expression implication undecided', async () => {
    const root = await prepare(
        `context Sales {
            id Key: Int { value in -10..10 }
            primitive Amount: Int { invariant range { value in 0..3 } }
            primitive Shift: Int { value in 0..3 }
            primitive Price: Decimal { value in 0.10000000000000000001..2.0 }
            value Box { amount: Int invariant positive { amount > 0 } }
        }`,
        `context Sales {
            id Key: Int { value in -5..10 }
            primitive Amount: Int { invariant range { value in -1..4 } }
            primitive Shift: Int { value in 1..4 }
            primitive Price: Decimal { value in 0.10000000000000000002..2.00 }
            value Box { amount: Int invariant positive { amount > 1 } }
        }`,
    );
    const entries = review(await check(root))!.entries;
    expect(find(entries, 'Sales.Key.invariant.valid', 'changed')).toMatchObject({ compatibility: 'strengthened', basis: 'range-narrowed' });
    expect(find(entries, 'Sales.Amount.invariant.range', 'changed')).toMatchObject({ compatibility: 'relaxed', basis: 'range-widened' });
    expect(find(entries, 'Sales.Shift.invariant.valid', 'changed')).toMatchObject({ compatibility: 'unknown', basis: 'mixed-range-changes' });
    expect(find(entries, 'Sales.Price.invariant.valid', 'changed')).toMatchObject({ compatibility: 'strengthened', basis: 'range-narrowed' });
    expect(find(entries, 'Sales.Box.invariant.positive', 'changed')).toMatchObject({
        compatibility: 'unknown',
        basis: 'expression-implication-undecided',
        changes: [{ item: 'expression', before: 'amount > 0', after: 'amount > 1' }],
    });
});

test('fails closed on invalid snapshots and omits the report when a snapshot cannot be parsed', async () => {
    const before = 'context Sales { value Box { count: Int } }';
    const invalid = await prepare(before, 'context Sales { value Box { count: Missing } }');
    const invalidResult = await run(invalid, '--base', 'HEAD', '--json');
    expect(invalidResult.code).toBe(2);
    const entries = review(JSON.parse(invalidResult.out[0]!) as Report)!.entries;
    expect(find(entries, 'Sales.Box.count', 'changed')).toMatchObject({ compatibility: 'unknown', basis: 'invalid-snapshot' });
    const unparsed = await prepare(before, 'context Sales {');
    const unparsedResult = await run(unparsed, '--base', 'HEAD', '--json');
    expect(unparsedResult.code).toBe(2);
    expect(review(JSON.parse(unparsedResult.out[0]!) as Report)).toBeUndefined();
});

test('reports the removals when the candidate has deleted all sources', async () => {
    const root = await prepare('context Sales { persistent event Recorded }', '');
    await rm(join(root, 'model.dt'));
    const result = await run(root, '--base', 'HEAD', '--json');
    expect(result.code).toBe(3);
    const report = JSON.parse(result.out[0]!) as Report;
    expect(report.error).toContain('No .dt or .dtes files found');
    const entries = review(report)!.entries;
    expect(entries.map(({ kind, beforeId, basis }) => ({ kind, beforeId, basis }))).toEqual([
        { kind: 'removed', beforeId: 'Sales', basis: 'no-decisive-rule' },
        { kind: 'removed', beforeId: 'Sales.Recorded', basis: 'persistent-event-removed' },
    ]);
});
