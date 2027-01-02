import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Ajv from 'ajv';
import fc from 'fast-check';
import { cliDeps, decisions, resolveConfig, runCli } from '@domaintrail/dt';
import type { JsonDiagnostic } from '@domaintrail/kernel';
import { analyzeDomain, compareRenames, type DeclarationDiff } from '@domaintrail/modeling';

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
    const lines: string[] = [];
    const record = (stream: string[]) => (line: string) => {
        stream.push(line);
        lines.push(line);
    };
    const code = await runCli(['-r', root, 'check', ...args], { out: record(out), err: record(err) }, cliDeps());
    return { code, out, err, lines };
}

async function check(root: string, ...args: string[]) {
    const result = await run(root, '--base', 'HEAD', '--json', ...args);
    const report = JSON.parse(result.out[0]!) as Report;
    expect(report.diagnostics.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(result.code).toBe(0);
    return report;
}

async function reportValidator() {
    const ajv = new Ajv({ strict: false }).addSchema(await Bun.file(join(import.meta.dir, '../schema/decisions.schema.json')).json());
    return ajv.compile(await Bun.file(join(import.meta.dir, '../schema/diagnostics.schema.json')).json());
}

const review = (report: Report) => report.decisions?.review?.declarations;

test.each([true, false])(
    'reports changes to command promises in both directions (weaker: %s)',
    async (weaker) => {
        const account = (relaxed: boolean) => `
context Banking {
  id AccountId: UUID
  event Raised {}
  event Logged {}
  aggregate Account {
    id: AccountId
    balance: Int
    command withdraw(amount: Int)
      changes balance${relaxed ? '' : ' = before.balance - amount'}
      emits Raised${relaxed ? '?' : ''}, Logged[1..${relaxed ? '*' : '2'}]
      ${relaxed ? '' : 'ensures { after.balance >= 0 }'}
  }
}`;
        const root = await prepare(account(!weaker), account(weaker));
        const result = await run(root, '--base', 'HEAD');
        expect(result.code).toBe(0);
        const output = result.out.join('\n');
        expect(output).toContain('Changed rules:');
        expect(output).not.toContain('other declaration change');
        expect(output).toContain(`    - emits Banking.Raised${weaker ? '' : '?'}\n    + emits Banking.Raised${weaker ? '?' : ''}`);
        expect(output).toContain(`    - emits Banking.Logged[1..${weaker ? '2' : '*'}]\n    + emits Banking.Logged[1..${weaker ? '*' : '2'}]`);
        expect(output.match(/promises less/g) ?? []).toHaveLength(weaker ? 4 : 0);
        const report = await check(root);
        expect((await reportValidator())(report)).toBe(true);
        expect(report.diagnostics.filter(({ severity }) => severity === 'error')).toEqual([]);
        const weakened = review(report)!
            .entries.flatMap(({ weakenedRules }) => weakenedRules ?? [])
            .sort();
        expect(weakened).toEqual(
            weaker ? ['changes.balance', 'emits.Banking.Logged', 'emits.Banking.Raised', 'ensures'].map((part) => `Banking.Account:withdraw.${part}`) : [],
        );
        if (weaker) expect((await run(root, '--base', 'HEAD', '--lang', 'ja')).out.join('\n').match(/保証が弱い/g)).toHaveLength(4);
    },
    20_000,
);

test.each([
    [' = "old"', 'changed'],
    ['', 'added'],
])('reports adding a null assignment after %j as %s without weakening the contract', async (previous, kind) => {
    const model = (value: string) => `context Tasks {
  id WorkId: UUID
  aggregate Work {
    id: WorkId
    note: String?
    command clear() changes note${value}
  }
}`;
    const root = await prepare(model(previous), model(' = null'));
    const result = await run(root, '--base', 'HEAD');
    expect(result.code).toBe(0);
    const output = result.out.join('\n');
    expect(output).toContain(`Tasks.Work:clear.changes.note (${kind}`);
    expect(output).toContain('    + null');
    expect(output).not.toContain('promises less');
});

test('lists a multiplicity change even when it is the only rule edit', async () => {
    const model = (multiplicity: string) => `
context Banking {
  id AccountId: UUID
  event Raised { accountId: AccountId }
  aggregate Account {
    id: AccountId
    command raise() emits Raised${multiplicity}
  }
}`;
    const root = await prepare(model('[2..4]'), model('[1..3]'));
    const result = await run(root, '--base', 'HEAD');
    expect(result.code).toBe(0);
    const output = result.out.join('\n');
    expect(output).toContain('Changed rules:');
    expect(output).toContain('Banking.Account:raise.emits.Banking.Raised (changed, promises less)');
    expect(output).toContain('    - emits Banking.Raised[2..4]\n    + emits Banking.Raised[1..3]');
    expect(output).not.toContain('other declaration change');
    expect((await check(root)).diagnostics).toEqual([]);
});

const emissionModel = (emits: string, event = 'Raised', alias = '') => `
context Banking {
  id AccountId: UUID
  event ${event} ${alias} { accountId: AccountId }
  event Logged { accountId: AccountId }
  aggregate Account {
    id: AccountId
    command raise() ${emits}
  }
}`;

test.each([
    ['', true],
    ['[1..*]', true],
    ['?', false],
    ['[0..*]', false],
] as const)('lists a lone emits addition and removal for Raised%s', async (multiplicity, removalWeakens) => {
    const empty = emissionModel('');
    const emitting = emissionModel(`emits Raised${multiplicity}`);
    const id = 'Banking.Account:raise.emits.Banking.Raised';
    for (const removing of [true, false]) {
        const root = await prepare(removing ? emitting : empty, removing ? empty : emitting);
        const result = await run(root, '--base', 'HEAD');
        const weakens = removing && removalWeakens;
        const status = [removing ? 'removed' : 'added', ...(weakens ? ['promises less'] : []), ...(removing ? ['base HEAD'] : [])].join(', ');
        const section = result.out.indexOf('Changed rules:');
        expect(result.code).toBe(0);
        expect(result.err).toEqual([]);
        expect(section).toBeGreaterThanOrEqual(0);
        expect(result.out[section + 1]).toEndWith(`${id} (${status})`);
        expect(result.out[section + 2]).toBe(`    ${removing ? '-' : '+'} emits Banking.Raised${multiplicity}`);
        expect(result.out[section + 3]).toBe('  Use --json for the full declaration diff.');

        const report = await check(root);
        expect(report.diagnostics).toEqual([]);
        const entry = find(review(report)!.entries, 'Banking.Account:raise', 'changed', 'command');
        expect(entry.changes.map(({ item }) => item)).toEqual(['emits']);
        expect(entry.weakenedRules).toEqual(weakens ? [id] : undefined);
    }
});

test('lists both sides of an event replacement on a named outcome', async () => {
    const logged = 'TransactionAudit'.repeat(10);
    const model = (event: string) => `
context Banking {
  id AccountId: UUID
  event Raised {}
  event ${logged} {}
  aggregate Account {
    id: AccountId
    state Open
    state Closed
    initial Open
    command close() {
      outcome closed: Open -> Closed emits ${event}
    }
  }
}`;
    const root = await prepare(model('Raised'), model(`${logged}[0..*]`));
    const result = await run(root, '--base', 'HEAD');
    const output = result.out.join('\n');
    expect(result.code).toBe(0);
    expect(output).toContain('Banking.Account:close->closed.emits.Banking.Raised (removed, promises less, base HEAD)\n    - emits Banking.Raised');
    expect(output).toContain(`Banking.Account:close->closed.emits.Banking.${logged} (added)\n    + emits Banking.${logged}[0..*]`);
    expect(output).not.toContain('other declaration change');
    const report = await check(root);
    expect((await reportValidator())(report)).toBe(true);
    expect(find(review(report)!.entries, 'Banking.Account:close->closed', 'changed', 'transition').weakenedRules).toEqual([
        'Banking.Account:close->closed.emits.Banking.Raised',
    ]);
});

test('identifies the kind, source, and target of changed emits entries', async () => {
    const model = (edited: boolean) => `
context Banking {
  id AccountId: UUID
  event Raised {}
  event Logged {}
  aggregate Account {
    id: AccountId
    state Open
    state Closed
    command settle() {}
    kind Personal {
      initial Open
      on settle { outcome settled: Open -> Closed ${edited ? 'emits Logged?' : 'emits Raised'} }
    }
    kind Business {
      initial Open
      on settle { outcome settled: Open -> Closed emits Raised }
    }
  }
  id TransferId: UUID
  aggregate Transfer {
    id: TransferId
    initial Open
    state Open
    state Sent
    state Returned
    command send() Open | Sent -> Sent | Returned
      emits Raised[1..*] when ${edited ? 'Sent -> Returned' : 'Open -> Sent'}
  }
}`;
    const root = await prepare(model(false), model(true));
    const result = await run(root, '--base', 'HEAD');
    const output = result.out.join('\n');
    expect(result.code).toBe(0);
    expect(output).toContain('Banking.Account/Personal:on:settle->settled.emits.Banking.Raised (removed, promises less, base HEAD)');
    expect(output).toContain('Banking.Account/Personal:on:settle->settled.emits.Banking.Logged (added)\n    + emits Banking.Logged?');
    expect(output).not.toContain('Business:on:settle');
    expect(output).toContain('Banking.Transfer:send.emits.Banking.Raised[Open;Sent] (removed, promises less, base HEAD)');
    expect(output).toContain('    - emits Banking.Raised[1..*] when Open -> Sent');
    expect(output).toContain('Banking.Transfer:send.emits.Banking.Raised[Sent;Returned] (added)');
    expect(output).toContain('    + emits Banking.Raised[1..*] when Sent -> Returned');
    expect(output).not.toContain('other declaration change');
});

test.each([true, false])('omits separate emits entries for whole command and outcome changes (removed: %s)', async (removing) => {
    const model = (present: boolean) => `
context Banking {
  id AccountId: UUID
  event Raised {}
  aggregate Account {
    id: AccountId
    state Open
    state Closed
    initial Open
    ${present ? 'command reopen() Closed -> Open emits Raised ensures { true }' : ''}
    command close() {
      outcome closed: Open -> Closed
      ${present ? 'outcome stay: Closed -> Closed emits Raised ensures { true }' : ''}
    }
  }
}`;
    const root = await prepare(model(removing), model(!removing));
    const result = await run(root, '--base', 'HEAD');
    const output = result.out.join('\n');
    expect(result.code).toBe(0);
    expect(output).toContain(`Banking.Account:reopen (${removing ? 'removed command, base HEAD' : 'new command'})`);
    expect(output).toContain(`Banking.Account:close->stay.ensures (${removing ? 'removed, base HEAD' : 'added'})`);
    expect(output).not.toContain('.emits.');
    expect(review(await check(root))!.entries.every(({ weakenedRules }) => weakenedRules === undefined)).toBe(true);
});

test('omits emits entries when the events are only reordered or renamed', async () => {
    const before = emissionModel('emits Raised?, Logged');
    const reordered = await prepare(before, emissionModel('emits Logged, Raised?'));
    const renamed = await prepare(before, emissionModel('emits Renamed?, Logged', 'Renamed', 'renamed from Raised'));
    for (const root of [reordered, renamed]) {
        const result = await run(root, '--base', 'HEAD');
        expect(result.code).toBe(0);
        expect(result.out).not.toContain('Changed rules:');
    }
    expect(review(await check(reordered))!.entries).toEqual([]);
    const entries = review(await check(renamed))!.entries;
    expect(entries).toHaveLength(1);
    expect(find(entries, 'Banking.Renamed', 'renamed', 'event')).toMatchObject({ beforeId: 'Banking.Raised', changes: [] });
});

test('marks guarantees lost in a retained kind case outcome and a command with several targets', async () => {
    const model = (edited: boolean) => `
context Banking {
  id AccountId: UUID
  event Raised {}
  aggregate Account {
    id: AccountId
    balance: Int
    state Open
    state Closed
    command settle() {}
    kind Personal {
      initial Open
      on settle {
        outcome settled: Open -> Closed
          changes balance${edited ? '' : ' = 0'}
          emits Raised${edited ? '?' : ''}
          ${edited ? '' : 'ensures { after.balance >= 0 }'}
      }
    }
    kind Business {
      initial Open
      on settle { outcome settled: Open -> Closed }
    }
  }
  id TransferId: UUID
  aggregate Transfer {
    id: TransferId
    balance: Int
    initial Open
    state Open
    state Sent
    state Returned
    command send(amount: Int) Open -> Sent | Returned
      changes balance${edited ? '' : ' = before.balance - amount'}
      emits Raised${edited ? '?' : ''} when -> Sent
      ${edited ? '' : 'ensures { match (after) { Sent => after.balance >= 0, Returned => true } }'}
  }
}`;
    const root = await prepare(model(false), model(true));
    const result = await run(root, '--base', 'HEAD');
    expect(result.code).toBe(0);
    const output = result.out.join('\n');
    expect(output.match(/promises less/g)).toHaveLength(6);
    expect(output).toMatch(/Personal:on:settle->settled\.ensures \(removed, promises less/);
    expect(output).toContain('Banking.Transfer:send.ensures (removed, promises less');
    expect(output).toContain('    + emits Banking.Raised? when -> Sent');
    const entries = review(await check(root))!.entries;
    expect(find(entries, 'Banking.Transfer:send', 'changed').weakenedRules).toContain('Banking.Transfer:send.emits.Banking.Raised[;Sent]');
});

test.each([true, false])('leaves promise direction open for preserved and moved guarantees (forward: %s)', async (forward) => {
    const model = (edited: boolean) => `
context Banking {
  id AccountId: UUID
  event Raised {}
  error Rejected {}
  aggregate Account {
    id: AccountId
    balance: Int
    initial Open
    state Open
    state Closed
    command duplicate(amount: Int) Open -> Open
      requires positive { amount > 0 } else Rejected
      ${edited ? '' : 'ensures { amount > 0 && amount > 0 }'}
    command express() Open -> Closed
      ${edited ? 'changes balance = 0' : 'changes balance ensures { match (after) { Closed => after.balance == 0 } }'}
    command expressWithBinding() Open -> Closed
      ${edited ? 'changes balance = 0' : 'changes balance ensures { match (after) { Closed { balance } => balance == 0 } }'}
    command redundantWithBinding() Open -> Closed
      changes balance${edited ? '' : ' = 0'}
      ensures { match (after) { Closed { balance } => balance == 0 } }
    command carry() Open -> Open ${edited ? '' : 'changes balance = before.balance + 1'}
    command rewrite(n: Int) Open -> Open changes balance = ${edited ? 'first { n > 0 => n, else => 0 }' : 'n > 0 ? n : 0'}
    command move(amount: Int)
      ${edited ? '{ outcome stayed: Open -> Open changes balance ensures { after.balance > amount } }' : 'Open -> Open changes balance ensures { after.balance > amount }'}
    ${edited ? '' : 'command lost() Open -> Open changes balance = 0 emits Raised ensures { after.balance >= 0 }'}
    command branches() {
      outcome kept: Open -> Open
      ${edited ? '' : 'outcome gone: Closed -> Open changes balance = 0 emits Raised ensures { after.balance >= 0 }'}
    }
  }
}`;
    const root = await prepare(model(!forward), model(forward));
    const result = await run(root, '--base', 'HEAD');
    expect(result.code).toBe(0);
    const output = result.out.join('\n');
    expect(output).toContain('Banking.Account:express.ensures');
    expect(output).toContain('Banking.Account:expressWithBinding.ensures');
    expect(output).toContain('Banking.Account:redundantWithBinding.changes.balance');
    expect(output).toContain('Banking.Account:carry.changes.balance');
    expect(output).toMatch(/rewrite\.changes\.balance .*same result for every input/);
    expect(output).toContain('Banking.Account:branches->gone.ensures');
    expect(output).not.toContain('promises less');
    expect(review(await check(root))!.entries.every(({ weakenedRules }) => weakenedRules === undefined)).toBe(true);
});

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
        command run(ready: Bool) "${label}" {
            requires allowed "${label}" { true } else Rejected
            requires ${version === 'Old' ? 'old' : 'new'}Check { true } else Rejected
            outcome accepted: Open -> ${version === 'Old' ? 'Closed' : 'Open'} select { true } ensures { ${version === 'Old' ? 'true' : 'ready'} }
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
    function ${version}Check(): Bool { ${version === 'Old' ? 'false' : 'true'} }
    function judge(score: ${version === 'Old' ? 'Int' : 'Decimal'}): Bool { true }
    event ${version}Event
    event Happened "${label}"
    error Rejected
}`;

test('reports each target kind, keeps the other review fields, and validates the full and open reports', async () => {
    const root = await prepare(model('Old', 'Earlier'), model('New', 'Later'));
    const report = await check(root);
    const diff = review(report)!;
    expect(diff.schemaVersion).toBe(5);
    const open = await check(root, '--only-open');
    expect(review(open)).toEqual(diff);
    const validate = await reportValidator();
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
        ['function', 'Sales.OldCheck', 'Sales.NewCheck', 'Sales.judge'],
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
        compatibility: 'strengthened',
        basis: 'condition-implication-proven',
    });
    expect(find(diff.entries, 'Sales.Group#OldState', 'removed')).toMatchObject({ compatibility: 'breaking', basis: 'state-removed' });
    expect(report.decisions?.review?.changes).toEqual(expect.any(Array));
    expect(review(JSON.parse((await run(root, '--json')).out[0]!) as Report)).toBeUndefined();
});

const ruleModel = (edited: boolean) => `
context Loans {
    id LoanId: Int { value in ${edited ? 1 : 0}..50 }
    primitive Score: Int { value in 0..${edited ? 120 : 100} }
    /// Decide if the score qualifies.
    function judge "Score cutoff"(score: Int): Bool { score ${edited ? '>' : '>='} 80 }
    function convert(score: ${edited ? 'Decimal' : 'Int'}): ${edited ? 'Bool?' : 'Bool'} { true }
    ${edited ? '/// Keep the scores.\n    function introduced "Score list"(note: String?, scores: Int[1..*]): Int[1..*] { scores }' : 'function retired(): Bool { false }'}
    event Recorded "${edited ? 'Reviewed' : 'Recorded'}"
    aggregate Loan {
        id: LoanId
        score: Int
        state Draft
        state Approved
        initial Draft
        create command start(id: LoanId, score: Int) -> Draft changes id = id, score = score
        command assess(newScore: Int) Draft -> Approved
            requires enough { newScore > ${edited ? 2 : 1} } else Denied
            changes score = newScore + ${edited ? 3 : 1}
            ensures { after.score > ${edited ? 3 : 0} }
        command audit(score: Int) {
            outcome accepted: Draft -> Approved select { score > ${edited ? 4 : 2} }
                changes score = score + ${edited ? 4 : 2}
                ensures { after.score > ${edited ? 4 : 2} }
        }
        invariant nonnegative { score >= ${edited ? 1 : 0} }
    }
    error Denied
}`;

test('shows every changed rule kind in text and retains its declaration in JSON', async () => {
    const root = await prepare(ruleModel(false), ruleModel(true));
    const result = await run(root, '--base', 'HEAD');
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    const section = result.out.indexOf('Changed rules:');
    expect(section).toBeGreaterThanOrEqual(0);
    expect(
        result.out.slice(
            section + 1,
            result.out.findIndex((line) => line.startsWith('decisions:')),
        ),
    ).toEqual([
        '  model.dt:27:9 - Loans.Loan.invariant.nonnegative (changed, accepts less)',
        '    - score >= 0',
        '    + score >= 1',
        '    one example: score = 0: accepted → refused',
        '  model.dt:20:21 - Loans.Loan:assess.changes.score (changed)',
        '    - newScore + 1',
        '    + newScore + 3',
        '    one example: newScore = 1: 2 → 4',
        '  model.dt:21:23 - Loans.Loan:assess.ensures (changed)',
        '    - after.score > 0',
        '    + after.score > 3',
        '    one example (among inputs valid in both revisions): after.score = 1: accepted → refused',
        '  model.dt:19:13 - Loans.Loan:assess.requires.enough (changed, accepts less)',
        '    - newScore > 1',
        '    + newScore > 2',
        '    one example: newScore = 2: accepted → refused',
        '  model.dt:23:58 - Loans.Loan:audit->accepted (select, changed)',
        '    - score > 2',
        '    + score > 4',
        '    one example: score = 3: accepted → refused',
        '  model.dt:24:25 - Loans.Loan:audit->accepted.changes.score (changed)',
        '    - score + 2',
        '    + score + 4',
        '    one example: score = 2: 4 → 6',
        '  model.dt:25:27 - Loans.Loan:audit->accepted.ensures (changed)',
        '    - after.score > 2',
        '    + after.score > 4',
        '    one example (among inputs valid in both revisions): after.score = 3: accepted → refused',
        '  model.dt:3:22 - Loans.LoanId.invariant.valid (changed, accepts less)',
        '    - value in 0..50',
        '    + value in 1..50',
        '    one example: value = 0: accepted → refused',
        '  model.dt:4:28 - Loans.Score.invariant.valid (changed, accepts more)',
        '    - value in 0..100',
        '    + value in 0..120',
        '    one example: value = 101: refused → accepted',
        '  model.dt:7:5 - Loans.convert (changed)',
        '    - (score: Int): Bool { true }',
        '    + (score: Decimal): Bool? { true }',
        '    result not compared (input or result types changed)',
        '  model.dt:6:5 - Loans.judge (changed)',
        '    - score >= 80',
        '    + score > 80',
        '    one example: score = 80: true → false',
        '  model.dt:8:5 - Loans.retired (removed function, breaking, base HEAD)',
        '    - (): Bool { false }',
        '  model.dt:9:5 - Loans.introduced (new function)',
        '    + (note: String?, scores: Int[1..*]): Int[1..*] { scores }',
        '  1 other declaration change. Use --json for the full declaration diff.',
    ]);
    const report = await check(root);
    const entries = review(report)!.entries;
    const single = { form: 'single', lower: 1, upper: 1 };
    const optional = { form: 'single', lower: 0, upper: 1 };
    const list = { form: 'list', lower: 1, upper: null };
    expect(find(entries, 'Loans.introduced', 'added', 'function')).toMatchObject({
        compatibility: 'unknown',
        basis: 'function-added',
        after: {
            label: 'Score list',
            description: 'Keep the scores.',
            parameters: [
                { name: 'note', type: 'String', multiplicity: optional },
                { name: 'scores', type: 'Int', multiplicity: list },
            ],
            result: { type: 'Int', multiplicity: list },
            expression: 'scores',
        },
    });
    expect(find(entries, 'Loans.retired', 'removed', 'function')).toMatchObject({
        compatibility: 'breaking',
        basis: 'function-removed',
        before: { parameters: [], result: { type: 'Bool', multiplicity: single }, expression: 'false' },
    });
    expect(find(entries, 'Loans.convert', 'changed', 'function')).toMatchObject({
        compatibility: 'unknown',
        basis: 'function-signature-changed',
        changes: [
            {
                item: 'parameters',
                before: [{ name: 'score', type: 'Int', multiplicity: single }],
                after: [{ name: 'score', type: 'Decimal', multiplicity: single }],
            },
            { item: 'result', before: { type: 'Bool', multiplicity: single }, after: { type: 'Bool', multiplicity: optional } },
        ],
    });
    expect(find(entries, 'Loans.judge', 'changed', 'function')).toMatchObject({
        compatibility: 'unknown',
        basis: 'expression-implication-undecided',
        changes: [{ item: 'expression', before: 'score >= 80', after: 'score > 80' }],
    });
    for (const [id, kind, before, after] of [
        ['Loans.Loan.invariant.nonnegative', 'invariant', 'score >= 0', 'score >= 1'],
        ['Loans.Loan:assess.requires.enough', 'requires', 'newScore > 1', 'newScore > 2'],
        ['Loans.Loan:assess.ensures', 'ensures', 'after.score > 0', 'after.score > 3'],
        ['Loans.Loan:audit->accepted.ensures', 'ensures', 'after.score > 2', 'after.score > 4'],
        ['Loans.LoanId.invariant.valid', 'invariant', 'value in 0..50', 'value in 1..50'],
        ['Loans.Score.invariant.valid', 'invariant', 'value in 0..100', 'value in 0..120'],
    ] as const) {
        expect(find(entries, id, 'changed', kind).changes).toEqual([{ item: 'expression', before, after }]);
    }
    expect(find(entries, 'Loans.Loan:assess', 'changed', 'command').changes).toEqual([
        { item: 'writes', before: [{ field: 'score', expression: 'newScore + 1' }], after: [{ field: 'score', expression: 'newScore + 3' }] },
    ]);
    expect(find(entries, 'Loans.Loan:audit->accepted', 'changed', 'transition').changes).toEqual([
        { item: 'selection', before: 'score > 2', after: 'score > 4' },
        { item: 'writes', before: [{ field: 'score', expression: 'score + 2' }], after: [{ field: 'score', expression: 'score + 4' }] },
    ]);
    const open = await run(root, '--base', 'HEAD', '--only-open');
    expect(open.code).toBe(result.code);
    expect(open.out.join('\n')).not.toContain('Changed rules:');
    const japanese = (await run(root, '--base', 'HEAD', '--lang', 'ja')).out;
    const localized = japanese.indexOf('  model.dt:3:22 - Loans.LoanId.invariant.valid (変更、受け入れる範囲が狭い)');
    expect(localized).toBeGreaterThanOrEqual(0);
    expect(japanese.slice(localized + 1, localized + 3)).toEqual(['    - value in 0..50', '    + value in 1..50']);
    expect(japanese.join('\n').match(/--json/g)).toHaveLength(1);
    expect((await run(root)).out.join('\n')).not.toContain('Changed rules:');
}, 20_000);

test.each([
    ['label', 'score: Int "点数"', 'score: Int "スコア"', '点数', 'スコア'],
    ['description', '\n/// Original score\nscore: Int', '\n/// Adjusted score\nscore: Int', 'Original score', 'Adjusted score'],
])('keeps a function parameter %s edit visible when the result is the same', async (item, before, after, oldText, newText) => {
    const model = (parameter: string) => `context Loans { function judge(${parameter}): Bool { score >= 80 } }`;
    const root = await prepare(model(before), model(after));
    const result = await run(root, '--base', 'HEAD');
    expect(result.code).toBe(0);
    const entry = result.out.indexOf('  model.dt:1:17 - Loans.judge (changed)');
    expect(entry).toBeGreaterThanOrEqual(0);
    expect(result.out[entry + 1]).toContain(oldText);
    expect(result.out[entry + 2]).toContain(newText);
    expect(result.out[entry + 3]).toBe('    same result for every input');
    expect(result.out).not.toContain('  Changes with the same result:');
    const entries = review(await check(root))!.entries;
    expect(find(entries, 'Loans.judge', 'changed', 'function')).toMatchObject({
        compatibility: 'equivalent',
        basis: 'result-equivalence-proven',
        changes: [{ item: 'parameters', before: [{ name: 'score', [item]: oldText }], after: [{ name: 'score', [item]: newText }] }],
    });
});

test('shows changed errors, external checks, and signatures alongside the result comparison', async () => {
    const source = (edited: boolean) => `context Sales {
        id ItemId: Int
        error TooSmall
        error TooLow
        aggregate Item {
            id: ItemId
            state Draft
            state Approved
            initial Draft
            create command open(id: ItemId) -> Draft changes id = id
            command assess(amount: Int) {
                requires enough { amount > 0 } else ${edited ? 'TooLow' : 'TooSmall'}
                requires cleared "Confirm approval" @externalCheck("${edited ? 'new policy' : 'old policy'}") else TooSmall
                outcome approved: Draft -> Approved select "Approve externally" @externalCheck("${edited ? 'new service' : 'old service'}")
            }
        }
        function judge(flag: Bool): Bool${edited ? '?' : ''} { flag }
        function preview(flag: Bool${edited ? ', unused: Int' : ''}): Bool { flag }
    }`;
    const root = await prepare(source(false), source(true));
    const { code, out } = await run(root, '--base', 'HEAD');
    expect(code).toBe(0);
    const details = (id: string) => {
        const heading = out.findIndex((line) => line.includes(` - ${id} (`));
        expect(heading).toBeGreaterThanOrEqual(0);
        return out.slice(heading + 1, heading + 4).filter((line) => line.startsWith('    '));
    };
    expect(details('Sales.Item:assess.requires.enough')).toEqual([
        '    - amount > 0 else Sales.TooSmall',
        '    + amount > 0 else Sales.TooLow',
        '    same result for every input',
    ]);
    expect(details('Sales.Item:assess.requires.cleared')).toEqual([
        '    - "Confirm approval" @externalCheck("old policy") else Sales.TooSmall',
        '    + "Confirm approval" @externalCheck("new policy") else Sales.TooSmall',
    ]);
    expect(details('Sales.Item:assess->approved')).toEqual([
        '    - "Approve externally" @externalCheck("old service")',
        '    + "Approve externally" @externalCheck("new service")',
    ]);
    expect(details('Sales.judge')).toEqual(['    - (flag: Bool): Bool { flag }', '    + (flag: Bool): Bool? { flag }', '    same result for every input']);
    expect(details('Sales.preview')).toEqual([
        '    - (flag: Bool): Bool { flag }',
        '    + (flag: Bool, unused: Int): Bool { flag }',
        '    same result for every input',
    ]);
    expect(out).not.toContain('  Changes with the same result:');
});

test('names non-expression edits when a proven equal rule is too long to show excerpts', async () => {
    const old = 'context Sales { function preview(flag: Bool): Bool { flag } }';
    const next = `context Sales { function preview(flag: Bool, ${'unused'.repeat(25)}: Int): Bool { flag } }`;
    const root = await prepare(old, next);
    const { code, out } = await run(root, '--base', 'HEAD');
    expect(code).toBe(0);
    const heading = out.findIndex((line) => line.includes('Sales.preview (changed)'));
    expect(out[heading]).toContain('rewritten');
    expect(out.slice(heading + 1, heading + 3)).toEqual(['    changed details: parameters', '    same result for every input']);
});

test('keeps function names paired through a rename and lists unchanged direct and transitive callers', async () => {
    const model = (name: string, rename: string, op: string) => `
        shared context Loans {
            /// Decide if the score qualifies.
            function ${name} ${rename} "Score cutoff"(score: Int): Bool { score ${op} 80 }
            function passesCutoff(score: Int): Bool { ${name}(score) }
            function otherScore(score: Int): Bool { ${name}(score) && score > ${op === '>=' ? 0 : 1} }
            value Score { score: Int invariant direct { ${name}(score) } }
        }
        context Review {
            id LoanId: Int
            id LogId: Int
            aggregate Loan { id: LoanId score: Int }
            aggregate AuditLog { id: LogId references loan: LoanId -> Loan score: Int }
            rule Both "Scores across a loan and its log" {
                for l: Loan, a: AuditLog by loan
                never (passesCutoff(l.score) && a.score > 0)
            }
            value Audit {
                score: Int
                invariant indirect { passesCutoff(score) }
                invariant throughEdited { otherScore(score) }
            }
        }
    `;
    const root = await prepare(model('judge', '', '>='), model('qualifies', 'renamed from judge', '>'));
    const entries = review(await check(root))!.entries;
    expect(entries).toHaveLength(2);
    expect(find(entries, 'Loans.qualifies', 'renamed', 'function')).toMatchObject({
        beforeId: 'Loans.judge',
        changes: [{ item: 'expression', before: 'score >= 80', after: 'score > 80' }],
    });
    await rm(join(root, 'model.dt'));
    await writeFile(join(root, 'review.dt'), model('qualifies', 'renamed from judge', '>').replaceAll('\n', '\r\n'));
    const { out } = await run(root, '--base', 'HEAD');
    const renamed = out.indexOf('  review.dt:4:13 - Loans.judge → Loans.qualifies (renamed)');
    expect(renamed).toBeGreaterThanOrEqual(0);
    expect(out.slice(renamed + 1, renamed + 3)).toEqual(['    - score >= 80', '    + score > 80']);
    expect(out[renamed + 3]).toBe('    one example: score = 80: true → false');
    expect(out).toContain('    Loans.Score.invariant.direct — one example: score = 80: accepted → refused');
    expect(out).toContain('    Loans.passesCutoff — one example: score = 80: true → false');
    expect(out).toContain('    Review.Audit.invariant.indirect — one example: score = 80: accepted → refused');
    expect(out).toContain('    Review.Audit.invariant.throughEdited — one example: score = 80: accepted → refused');
    expect(out).toContain('    Unchanged callers: Review.Both#never');
});

test('lists an unchanged caller when a new local function replaces its shared callee', async () => {
    const model = (local: string) => `
        shared context Rules { function judge(score: Int): Bool { score >= 80 } }
        context Review { ${local} value Audit { score: Int invariant cutoff { judge(score) } } }
    `;
    const root = await prepare(model(''), model('function judge(score: Int): Bool { score > 80 }'));
    const entries = review(await check(root))!.entries;
    expect(find(entries, 'Review.Audit.invariant.cutoff', 'changed', 'invariant').changes).toEqual([
        { item: 'expression', before: 'judge(score)', after: 'judge(score)' },
    ]);
    const result = await run(root, '--base', 'HEAD');
    expect(result.code).toBe(0);
    const added = result.out.indexOf('  model.dt:3:26 - Review.judge (new function)');
    expect(added).toBeGreaterThanOrEqual(0);
    expect(result.out.slice(added + 1, added + 3)).toEqual([
        '    + (score: Int): Bool { score > 80 }',
        '    Review.Audit.invariant.cutoff — one example: score = 80: accepted → refused',
    ]);
});

test('omits the rule review in text when only structural declarations change', async () => {
    const root = await prepare('context Loans { value Limit { amount: Int } }', 'context Loans { value Limit { amount: String } }');
    const result = await run(root, '--base', 'HEAD');
    expect(result.code).toBe(0);
    expect(result.out).not.toContain('Changed rules:');
    expect(result.out.join('\n')).not.toContain('other declaration change');
    expect(find(review(await check(root))!.entries, 'Loans.Limit.amount', 'changed', 'field').basis).toBe('field-type-changed');
    const help = await run(root, '--help');
    expect(help.code).toBe(0);
    expect(help.out.join('\n')).toContain('example of a different result');
});

const structuralModel = (expanded: boolean, threshold = 80) => `context Loans {
    id LoanId: Int
    id ReportId: Int
    function judge(score: Int): Bool { score >= ${threshold} }
    aggregate Loan { id: LoanId ${expanded ? 'command ping()' : ''} }
    ${expanded ? 'aggregate Report { id: ReportId score: Int }' : ''}
}`;

test.each([true, false])('omits the rule review for structural aggregate and command changes (adding: %s)', async (adding) => {
    const root = await prepare(structuralModel(!adding), structuralModel(adding));
    for (const [lang, heading] of [
        ['en', 'Changed rules:'],
        ['ja', 'ルールの変更:'],
    ] as const) {
        const { code, out, err } = await run(root, '--base', 'HEAD', '--lang', lang);
        expect(code).toBe(0);
        expect(err).toEqual([]);
        expect(out).not.toContain(heading);
    }
});

test('counts rule-free aggregates and commands as other declarations alongside a rule edit', async () => {
    const root = await prepare(structuralModel(false), structuralModel(true, 90));
    const { code, err, out } = await run(root, '--base', 'HEAD');
    expect(code).toBe(0);
    expect(err).toEqual([]);
    const start = out.indexOf('Changed rules:');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(
        out.slice(
            start + 1,
            out.findIndex((line) => line.startsWith('decisions:')),
        ),
    ).toEqual([
        '  model.dt:4:5 - Loans.judge (changed)',
        '    - score >= 80',
        '    + score >= 90',
        '    one example: score = 80: true → false',
        '  2 other declaration changes. Use --json for the full declaration diff.',
    ]);
});

test('ignores a function moved between files and reformatted without a content edit', async () => {
    const root = await prepare('context Loans { function judge(score: Int[1..1]): Bool { score >= 80 } }', 'context Loans {}');
    await writeFile(join(root, 'cutoff.dt'), 'context Loans {\n  function judge( score : Int ): Bool {\n    // comment\n    score>=80\n  }\n}');
    expect(review(await check(root))).toEqual({ schemaVersion: 5, entries: [] });
    const { code, out } = await run(root, '--base', 'HEAD');
    expect(code).toBe(0);
    expect(out).toContain('Rename tracking: 0 correspondence(s), 0 ambiguous declaration(s).');
    expect(out).not.toContain('Changed rules:');
});

test('omits the section when the snapshots are identical', async () => {
    const model = 'context Loans { function judge(score: Int): Bool { score >= 80 } }';
    const root = await prepare(model, model);
    expect(review(await check(root))).toEqual({ schemaVersion: 5, entries: [] });
    const { code, out } = await run(root, '--base', 'HEAD');
    expect(code).toBe(0);
    expect(out).not.toContain('Changed rules:');
});

const writtenRuleQuestions = `context Work {
  id TaskId: UUID
  error Forbidden
  aggregate Task {
    id: TaskId
    initial Dropped
    state Dropped
    state Open
    create command start(id: TaskId) -> Dropped changes id = id
    command reopen() Dropped -> Open
  }
  function allowed(worker: Bool): Bool { worker }
  undecided Reopening "Who may reopen a task" {
    about command Task.reopen
    said "We have not decided." on 2027-01-02
  }
  undecided Admission "May workers act" {
    about function allowed
    said "We have not decided." on 2027-01-02
  }
  undecided Retention "What does a dropped task retain" {
    about state Task.Dropped
    said "We have not decided." on 2027-01-02
  }
}`;

test('validates added and removed questions as version 5 declaration changes', async () => {
    const original = 'context Work { function allowed(worker: Bool): Bool { worker } }';
    const question = `context Work {
  undecided Admission "May workers act" { about function allowed said "Still open." on 2027-01-02 }
}`;
    const [before, after] = await Promise.all([original, original + question].map((text) => analyzeDomain([{ path: 'model.dt', text }])));
    const schema = await Bun.file(join(import.meta.dir, '../schema/decisions.schema.json')).json();
    const validate = new Ajv({ strict: false })
        .addSchema(schema)
        .compile({ $ref: 'https://domaintrail.dev/schema/decisions.schema.json#/definitions/declarationDiff' });
    for (const [base, candidate, kind, side] of [
        [before, after, 'added', 'after'],
        [after, before, 'removed', 'before'],
    ] as const) {
        const diff = compareRenames(base, candidate, 'base', 'declarations')?.declarations;
        expect(diff).toMatchObject({
            schemaVersion: 5,
            entries: [
                {
                    kind,
                    declarationKind: 'undecided',
                    compatibility: 'unknown',
                    basis: 'no-decisive-rule',
                    [side]: { target: 'Work.allowed', said: 'Still open.', on: '2027-01-02' },
                },
            ],
            undecidedRules: [{ id: 'Work.Admission', target: 'Work.allowed', kind }],
        });
        expect(validate(diff)).toBe(true);
        expect(validate({ ...diff, schemaVersion: 4 })).toBe(false);
    }
});

test('names retained open questions when the target contract changes and lists added or removed questions', async () => {
    const edited = writtenRuleQuestions
        .replace('command reopen() Dropped -> Open', 'command reopen(worker: Bool) Dropped -> Open requires allowed { worker } else Forbidden')
        .replace('state Dropped\n', 'state Dropped { reason: String? }\n')
        .replace('Bool { worker }', 'Bool { !worker }');
    const root = await prepare(writtenRuleQuestions, edited);
    for (const flags of [[], ['--only-open']]) {
        const report = await check(root, ...flags);
        expect((await reportValidator())(report)).toBe(true);
        expect(review(report)?.undecidedRules).toEqual([
            { id: 'Work.Admission', target: 'Work.allowed', kind: 'targetChanged' },
            { id: 'Work.Reopening', target: 'Work.Task:reopen', kind: 'targetChanged' },
            { id: 'Work.Retention', target: 'Work.Task#Dropped', kind: 'targetChanged' },
        ]);
        expect((await run(root, '--base', 'HEAD', ...flags)).out).toContain('Undecided Work.Reopening: the meaning of Work.Task.reopen changed.');
    }
    const addedAndRemoved = writtenRuleQuestions.replace(
        /  undecided Retention[^}]+}/,
        `  undecided Opening "What does an open task retain" {
    about state Task.Open
    said "We have not decided." on 2027-01-02
  }`,
    );
    await writeFile(join(root, 'model.dt'), addedAndRemoved);
    const report = await check(root);
    expect(review(report)?.entries.filter(({ declarationKind }) => declarationKind === 'undecided')).toEqual([
        expect.objectContaining({ afterId: 'Work.Opening', kind: 'added' }),
        expect.objectContaining({ beforeId: 'Work.Retention', kind: 'removed' }),
    ]);
});

test('ignores comment and formatting edits and follows a renamed command and a moved function', async () => {
    const edited = writtenRuleQuestions
        .replace('  function allowed(worker: Bool): Bool { worker }\n', '')
        .replace('about function allowed', 'about function Rules.allowed')
        .replace('    command reopen()', '    /// Starts the task again.\n    command restore renamed from reopen()')
        .replace('about command Task.reopen', 'about command Task.restore')
        .replace('    state Dropped', '    // A task can be dropped.\n    state Dropped')
        .concat('\ncontext Rules { function allowed moved from Work.allowed(worker: Bool): Bool {\n worker\n } }\n');
    const root = await prepare(writtenRuleQuestions, edited);
    const report = await check(root);
    expect(review(report)?.undecidedRules).toBeUndefined();
    expect(review(report)?.entries.filter(({ declarationKind }) => declarationKind === 'undecided')).toEqual([]);

    await writeFile(join(root, 'domaintrail.jsonc'), '{"rules":{"contexts":{"Work":{"level":"questions","open":"fail"}}}}');
    for (const flags of [[], ['--only-open']]) {
        const text = await run(root, '--base', 'HEAD', ...flags);
        expect(text.code).toBe(0);
        expect(text.out.find((line) => line.startsWith('decisions:'))).toMatch(/^decisions: 3 open[,.]/);
        expect(text.out.find((line) => line.includes('Work.Reopening'))).toEndWith('outside this change');
        const json = await check(root, ...flags);
        expect((await reportValidator())(json)).toBe(true);
        expect(json.decisions).toMatchObject({
            ...(flags.length ? { failing: 0 } : { categories: { failing: 0 } }),
            undecidedRules: expect.arrayContaining([expect.objectContaining({ id: 'Work.Reopening', fail: false, outsideChange: true })]),
        });
    }
});

test.each(['allowed', 'delegated'])('reports open rules whose unchanged expressions call an edited function via %s', async (callee) => {
    const original = writtenRuleQuestions
        .replace('    initial Dropped', '    score: Int\n    initial Dropped')
        .replace('    state Dropped\n', '    state Dropped { invariant allowedToStay { delegated(score) } }\n')
        .replace('command start(id: TaskId) -> Dropped changes id = id', 'command start(id: TaskId, score: Int) -> Dropped changes id = id, score = score')
        .replace('command reopen() Dropped -> Open', `command reopen(newScore: Int) Dropped -> Open requires allowed { ${callee}(newScore) } else Forbidden`)
        .replace(
            '  function allowed(worker: Bool): Bool { worker }',
            `  function allowed(score: Int): Bool { score >= 0 }
  function delegated(score: Int): Bool { allowed(score) }
  function positive(score: Int): Bool { score > 0 && allowed(score) }
  undecided Delegation "When to delegate" { about function delegated said "We have not decided." on 2027-01-02 }
  undecided Positive "Whether to require a positive score" { about function positive said "We have not decided." on 2027-01-02 }`,
        );
    const [before, after] = await Promise.all(
        [original, original.replace('score >= 0', 'score > 0')].map((text) => analyzeDomain([{ path: 'model.dt', text }])),
    );
    expect(before.diagnostics.filter(({ severity }) => severity === 'error')).toEqual([]);
    expect(after.diagnostics.filter(({ severity }) => severity === 'error')).toEqual([]);
    const diff = compareRenames(before, after, 'base', 'declarations')?.declarations;
    expect(diff?.entries.map(({ afterId }) => afterId)).toEqual(['Work.allowed']);
    expect(diff?.undecidedRules).toEqual([
        { id: 'Work.Admission', target: 'Work.allowed', kind: 'targetChanged' },
        { id: 'Work.Delegation', target: 'Work.delegated', kind: 'targetChanged' },
        { id: 'Work.Reopening', target: 'Work.Task:reopen', kind: 'targetChanged' },
        { id: 'Work.Retention', target: 'Work.Task#Dropped', kind: 'targetChanged' },
    ]);
});

test('scopes open-rule failures to added questions and changed targets in the target context', async () => {
    const rules = resolveConfig('{"rules":{"contexts":{"Work":{"level":"questions","open":"fail"}}}}', 'domaintrail.jsonc').rules;
    const added = `context Review {
  undecided OnlyNew "What an open task retains" { about state Work.Task.Open said "Still open." on 2027-01-02 }
}`;
    const source = (text: string) => analyzeDomain([{ path: 'model.dt', text }]);
    const before = await source(writtenRuleQuestions);
    const baseline = { ...before, model: before.model!, rules };
    const reportFor = async (text: string) => {
        const after = await source(text);
        expect(after.diagnostics.filter(({ severity }) => severity === 'error')).toEqual([]);
        const comparison = compareRenames(before, after, 'base', 'open');
        return decisions({ ...after, model: after.model!, undecidedRuleChanges: comparison?.undecidedRules }, { base: 'base' }, baseline, rules);
    };
    const untouched = await reportFor(writtenRuleQuestions.replace('  error Forbidden', '  error Forbidden\n  error Unrelated'));
    expect(untouched.categories.failing).toBe(0);
    expect(untouched.undecidedRules).toHaveLength(3);
    expect(untouched.undecidedRules?.every(({ outsideChange, fail }) => outsideChange && !fail)).toBe(true);
    const edited = await reportFor(writtenRuleQuestions.replace('Bool { worker }', 'Bool { !worker }') + added);
    expect(edited.categories.failing).toBe(2);
    expect(edited.undecidedRules).toMatchObject([
        { id: 'Work.Reopening', fail: false, outsideChange: true },
        { id: 'Work.Admission', fail: true },
        { id: 'Work.Retention', fail: false, outsideChange: true },
        { id: 'Review.OnlyNew', fail: true },
    ]);
});

function longJudge(parameter: string, operator: (score: number) => string) {
    const branches = Array.from({ length: 20 }, (_, i) => {
        const score = i + 101;
        return `${parameter} ${operator(score)} ${score} => true`;
    }).join(', ');
    return `function judge(${parameter}: Int): Bool { first { ${branches}, else => false } }`;
}

test('keeps the changed operator in a long first and truncates sorted caller IDs with a count', async () => {
    const model = (op: string) => {
        const callers = Array.from({ length: 10 }, (_, i) => `invariant call${i} { judge(score) && note.matches("x") }`)
            .reverse()
            .join('\n');
        return `context Loans {
            ${longJudge('score', (score) => (score === 111 ? op : '=='))}
            value Score { score: Int note: String ${callers} }
        }`;
    };
    const root = await prepare(model('>='), model('>'));
    const result = await run(root, '--base', 'HEAD');
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    const entry = result.out.indexOf('  model.dt:2:13 - Loans.judge (changed)');
    expect(entry).toBeGreaterThanOrEqual(0);
    const [before, after] = result.out.slice(entry + 1, entry + 3);
    expect(before).toMatch(/^    - … .*score >= 111.* …$/);
    expect(after).toMatch(/^    \+ … .*score > 111.* …$/);
    expect(before).not.toContain('score == 101');
    expect(after).not.toContain('score == 120');
    expect(result.out.find((line) => line.includes('Unchanged callers:'))).toBe(
        `    Unchanged callers: ${Array.from({ length: 6 }, (_, i) => `Loans.Score.invariant.call${i}`).join(', ')}, … (4 more)`,
    );
});

test('shows three separated operator edits in a long first', async () => {
    const edited = [103, 110, 117];
    const model = (op: string) => `context Loans { ${longJudge('score', (score) => (edited.includes(score) ? op : '=='))} }`;
    const root = await prepare(model('>='), model('>'));
    const result = await run(root, '--base', 'HEAD');
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    const entry = result.out.indexOf('  model.dt:1:17 - Loans.judge (changed)');
    expect(entry).toBeGreaterThanOrEqual(0);
    const [before, after] = result.out.slice(entry + 1, entry + 3);
    const oldWindows = before!
        .slice(6)
        .split('…')
        .map((text) => text.trim());
    const newWindows = after!
        .slice(6)
        .split('…')
        .map((text) => text.trim());
    expect(oldWindows).toHaveLength(5);
    expect(oldWindows).toEqual(newWindows.map((text) => text.replace('score > ', 'score >= ')));
    for (const [index, score] of edited.entries()) {
        expect(oldWindows[index + 1]).toContain(`score >= ${score}`);
        expect(newWindows[index + 1]).toContain(`score > ${score}`);
    }
    expect(before).not.toContain('score == 101');
    expect(after).not.toContain('score == 120');
});

test('summarizes a large rewrite with its sizes and no excerpts', async () => {
    const before = `context Loans { ${longJudge('score', () => '>=')} }`;
    const rewritten = Array.from({ length: 12 }, (_, i) => `(points + ${i}) in ${i * 2}..${i * 2 + 3} => false`).join(', ');
    const after = `context Loans { function judge(points: Int): Bool { first { ${rewritten}, else => true } } }`;
    const root = await prepare(before, after);
    const result = await run(root, '--base', 'HEAD');
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    const entry = result.out.findIndex((line) => line.includes(' - Loans.judge (changed)'));
    expect(entry).toBeGreaterThanOrEqual(0);
    const expression = find(review(await check(root))!.entries, 'Loans.judge', 'changed', 'function').changes.find(({ item }) => item === 'expression');
    if (typeof expression?.before !== 'string' || typeof expression.after !== 'string') throw new Error('Expected two function bodies');
    const oldSize = `(score: Int): Bool { ${expression.before} }`.length;
    const newSize = `(points: Int): Bool { ${expression.after} }`.length;
    expect(result.out[entry]).toEndWith(`rewritten (${oldSize} characters → ${newSize} characters)`);
    expect(result.out[entry + 1]).toBe('    one example: points = 100: false → true');
    expect(result.out[entry + 2]).toBe('  Use --json for the full declaration diff.');
    const japanese = await run(root, '--base', 'HEAD', '--lang', 'ja');
    expect(japanese.out[entry]).toMatch(/Loans\.judge \(変更\)  書き換え \(\d+ 文字 → \d+ 文字\)$/);
});

test('keeps wide literals and long identifiers whole in matching excerpt windows', async () => {
    const model = (label: string) => {
        const branches = Array.from({ length: 12 }, (_, i) => `addressForCorrespondence == "${i === 6 ? label : '宛先'}${i}" => true`).join(',\r\n');
        return `context Loans {\r\n    function judge(addressForCorrespondence: String): Bool { first {\r\n${branches},\r\nelse => false } }\r\n}`;
    };
    const root = await prepare(model('東京'), model('神奈川'));
    const result = await run(root, '--base', 'HEAD');
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    const entry = result.out.indexOf('  model.dt:2:5 - Loans.judge (changed)');
    expect(entry).toBeGreaterThanOrEqual(0);
    const [before, after] = result.out.slice(entry + 1, entry + 3);
    expect(before).toMatch(/^    - … addressForCorrespondence == "東京6" => true, {3}…$/);
    expect(after).toMatch(/^    \+ … addressForCorrespondence == "神奈川6" => true, …$/);
});

test('summarizes new and removed aggregates and commands at their own locations', async () => {
    const command = (name: string) => `command ${name}(next: Int)
            requires positive { next > 0 } else Invalid
            changes score = next
            ensures { after.score > 0 }`;
    const aggregate = (name: string, commands: string[]) =>
        [
            `    aggregate ${name} {`,
            `        id: ${name === 'Existing' ? 'Key' : 'FlowId'}`,
            '        score: Int',
            ...commands.map((item) => `        ${item}`),
            '    }',
        ].join('\n');
    const model = (edited: boolean) =>
        [
            'context Workflow {',
            '    id Key: Int id FlowId: Int',
            '    error Invalid',
            aggregate('Existing', [
                `command keep(next: Int) requires limit { next < ${edited ? 9 : 10} } else Invalid`,
                edited ? command('refresh') : 'command reset() changes score = 0',
            ]),
            edited
                ? aggregate(
                      'TaskFlow',
                      Array.from({ length: 40 }, (_, i) => command(`update${i}`)),
                  )
                : aggregate('Legacy', [command('replace')]),
            '}',
        ]
            .join('\r\n')
            .replaceAll(/(?<!\r)\n/g, '\r\n');
    const root = await prepare(model(false), '');
    await rm(join(root, 'model.dt'));
    await writeFile(join(root, 'workflow.dt'), model(true));
    const result = await run(root, '--base', 'HEAD');
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    const start = result.out.indexOf('Changed rules:');
    const end = result.out.findIndex((line) => line.startsWith('decisions:'));
    expect(result.out.slice(start + 1, end)).toEqual([
        '  workflow.dt:7:33 - Workflow.Existing:keep.requires.limit (changed, accepts less)',
        '    - next < 10',
        '    + next < 9',
        '    one example: next = 9: accepted → refused',
        '  model.dt:8:9 - Workflow.Existing:reset (removed command, base HEAD): 1 assigned value',
        '  model.dt:10:5 - Workflow.Legacy (removed aggregate, base HEAD): 1 command, 1 requirement, 1 assigned value, 1 postcondition',
        '  workflow.dt:8:9 - Workflow.Existing:refresh (new command): 1 requirement, 1 assigned value, 1 postcondition',
        '  workflow.dt:13:5 - Workflow.TaskFlow (new aggregate): 40 commands, 40 requirements, 40 assigned values, 40 postconditions',
        '  Use --json for the full declaration diff.',
    ]);
    const japanese = await run(root, '--base', 'HEAD', '--lang', 'ja');
    expect(japanese.out).toContain('  workflow.dt:13:5 - Workflow.TaskFlow (集約の追加): コマンド 40 件、事前条件 40 件、代入値 40 件、事後条件 40 件');
    expect(japanese.out).toContain('  model.dt:8:9 - Workflow.Existing:reset (コマンドの削除、比較元 HEAD): 代入値 1 件');
    expect(find(review(await check(root))!.entries, 'Workflow.TaskFlow:update39.requires.positive', 'added', 'requires')).toBeDefined();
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
    expect(review(await check(layout))).toEqual({ schemaVersion: 5, entries: [] });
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

test('proves implications over closed numeric intervals and inequalities', async () => {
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
    expect(find(entries, 'Sales.Key.invariant.valid', 'changed')).toMatchObject({ compatibility: 'strengthened', basis: 'condition-implication-proven' });
    expect(find(entries, 'Sales.Amount.invariant.range', 'changed')).toMatchObject({ compatibility: 'relaxed', basis: 'condition-implication-proven' });
    expect(find(entries, 'Sales.Shift.invariant.valid', 'changed')).toMatchObject({ compatibility: 'unknown', basis: 'mixed-range-changes' });
    expect(find(entries, 'Sales.Price.invariant.valid', 'changed')).toMatchObject({ compatibility: 'strengthened', basis: 'condition-implication-proven' });
    expect(find(entries, 'Sales.Box.invariant.positive', 'changed')).toMatchObject({
        compatibility: 'strengthened',
        basis: 'condition-implication-proven',
        changes: [{ item: 'expression', before: 'amount > 0', after: 'amount > 1' }],
    });
});

test('keeps existing range classifications when the result proof has a restricted domain or cannot compare types', async () => {
    const source = (edited: boolean) => `context Sales {
        id ItemId: Int
        error OutsideRange
        primitive Price: Decimal(${edited ? 3 : 2}) { value in ${edited ? '1.0' : '0.0'}..9.0 }
        aggregate Item {
            id: ItemId
            score: Int
            invariant valid { score >= ${edited ? 1 : 0} }
            command assess() {
                requires narrower { score in ${edited ? 1 : 0}..10 } else OutsideRange
                requires wider { score in ${edited ? -1 : 0}..10 } else OutsideRange
            }
        }
    }`;
    const root = await prepare(source(false), source(true));
    const entries = review(await check(root))!.entries;
    expect(find(entries, 'Sales.Item:assess.requires.narrower', 'changed')).toMatchObject({
        compatibility: 'strengthened',
        basis: 'range-narrowed',
        comparison: { kind: 'same', domain: 'common-inputs' },
    });
    expect(find(entries, 'Sales.Item:assess.requires.wider', 'changed')).toMatchObject({
        compatibility: 'relaxed',
        basis: 'range-widened',
        comparison: { kind: 'same', domain: 'common-inputs' },
    });
    expect(find(entries, 'Sales.Price.invariant.valid', 'changed')).toMatchObject({
        compatibility: 'strengthened',
        basis: 'range-narrowed',
        comparison: { kind: 'not-compared', reason: 'changed-types' },
    });
});

test('fails closed on invalid snapshots and omits the report when a snapshot cannot be parsed', async () => {
    const before = 'context Sales { value Box { count: Int } }';
    const invalid = await prepare(before, 'context Sales { value Box { count: Missing } }');
    const invalidResult = await run(invalid, '--base', 'HEAD', '--json');
    expect(invalidResult.code).toBe(2);
    const entries = review(JSON.parse(invalidResult.out[0]!) as Report)!.entries;
    expect(find(entries, 'Sales.Box.count', 'changed')).toMatchObject({ compatibility: 'unknown', basis: 'invalid-snapshot' });
    const invalidText = await run(invalid, '--base', 'HEAD');
    expect(invalidText.code).toBe(2);
    expect(invalidText.out).toContain('  Comparison is incomplete because a snapshot has static errors.');
    expect(invalidText.out.join('\n')).not.toContain('other declaration change');
    const unparsed = await prepare(before, 'context Sales {');
    const unparsedResult = await run(unparsed, '--base', 'HEAD', '--json');
    expect(unparsedResult.code).toBe(2);
    expect(review(JSON.parse(unparsedResult.out[0]!) as Report)).toBeUndefined();
});

test('marks the text comparison incomplete with static errors on either side and retains check exit codes', async () => {
    const incomplete = '  Comparison is incomplete because a snapshot has static errors.';
    const valid = 'context Loans { function judge(score: Int): Bool { score >= 80 } }';
    const invalid = 'context Loans { function judge(score: Int): Bool { score > 80 } value Broken { bad: Missing } }';
    const candidate = await prepare(valid, invalid);
    const current = await run(candidate, '--base', 'HEAD');
    expect(current.code).toBe(2);
    expect(current.out).toContain(incomplete);
    expect(current.out).toContain('  model.dt:1:17 - Loans.judge (changed)');
    expect(current.lines.findIndex((line) => line.includes('Missing'))).toBeLessThan(current.lines.indexOf('Changed rules:'));
    const baseline = await prepare(invalid, valid);
    const base = await run(baseline, '--base', 'HEAD');
    expect(base.code).toBe(0);
    expect(base.out).toContain(incomplete);
    expect(find(review(await check(baseline))!.entries, 'Loans.judge', 'changed', 'function').basis).toBe('invalid-snapshot');

    const syntax = 'context Loans {';
    for (const [before, after, message] of [
        [syntax, valid, "The model at 'HEAD' has syntax errors"],
        [valid, syntax, 'error SYNTAX'],
    ]) {
        const root = await prepare(before, after);
        const result = await run(root, '--base', 'HEAD');
        const diagnostic = result.lines.findIndex((line) => line.includes(message));
        expect(diagnostic).toBeGreaterThanOrEqual(0);
        expect(diagnostic).toBeLessThan(result.lines.indexOf('Changed rules:'));
        expect(result.code).toBe(2);
        expect(result.out).toContain(incomplete);
        expect(result.out.join('\n')).not.toContain('Loans.judge');
        expect((await run(root, '--base', 'HEAD', '--only-open')).out).not.toContain('Changed rules:');
    }
});

test('reports knowledge errors without marking the model comparison incomplete', async () => {
    const valid = 'context Loans { id LoanId: Int { value in 0..100 } }';
    const root = await prepare(valid, valid);
    await mkdir(join(root, 'knowledge'));
    await writeFile(join(root, 'knowledge/kn_00000001.md'), 'just text\n');
    const unchanged = await run(root, '--base', 'HEAD');
    expect(unchanged.code).toBe(2);
    expect(unchanged.err.some((line) => line.includes('error K001'))).toBe(true);
    expect(unchanged.out).not.toContain('Changed rules:');
    expect(unchanged.out.join('\n')).not.toContain('Comparison is incomplete');

    await writeFile(join(root, 'model.dt'), valid.replace('0..100', '1..100'));
    const changed = await run(root, '--base', 'HEAD');
    expect(changed.code).toBe(2);
    expect(changed.lines.findIndex((line) => line.includes('error K001'))).toBeLessThan(changed.lines.indexOf('Changed rules:'));
    expect(changed.out).toContain('  model.dt:1:34 - Loans.LoanId.invariant.valid (changed, accepts less)');
    expect(changed.out.join('\n')).not.toContain('Comparison is incomplete');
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

test('proves equivalent rewrites of scalar rules and counts their callers', async () => {
    const source = (edited: boolean) => `context Review {
        enum Decision { Approve Reject Defer }
        function judge(score: Int): Decision {
            ${edited ? 'first { score >= 80 => Decision.Approve, else => Decision.Reject }' : 'score >= 80 ? Decision.Approve : Decision.Reject'}
        }
        function forward(score: Int): Decision { judge(score) }
        function pass(score: Int): Bool { forward(score) == Decision.Approve }
        function both(firstFlag: Bool, secondFlag: Bool): Bool { ${edited ? 'secondFlag && firstFlag' : 'firstFlag && secondFlag'} }
        function neither(a: Bool, b: Bool): Bool { ${edited ? '!(a || b)' : '!a && !b'} }
        ${edited ? 'function passes(score: Int): Bool { score > 5 }' : ''}
        function extracted(score: Int): String { ${edited ? 'passes(score)' : 'score > 5'} ? "pass" : "fail" }
        function grouped(decision: Decision): Int {
            ${edited ? 'match (decision) { Approve | Defer => 1, Reject => 0 }' : 'match (decision) { Reject => 0, Approve => 1, Defer => 1 }'}
        }
        function identity(${edited ? 'points: Int?' : 'value: Int?'}): Int? { ${edited ? 'points' : 'value'} }
        function measure(n: Decimal): Decimal { ${edited ? 'first { n > 0.0 => n, else => 0.0 }' : 'n > 0.0 ? n : 0.0'} }
        function extra(${edited ? 'score: Int, unused: Bool' : 'score: Int'}): Int { score }
    }`;
    const root = await prepare(source(false), source(true));
    const entries = review(await check(root))!.entries;
    for (const name of ['judge', 'both', 'neither', 'extracted', 'grouped', 'identity', 'measure']) {
        expect(find(entries, `Review.${name}`, 'changed', 'function')).toMatchObject({
            compatibility: 'equivalent',
            basis: 'result-equivalence-proven',
            comparison: { kind: 'same' },
        });
    }
    expect(find(entries, 'Review.extra', 'changed')).toMatchObject({ compatibility: 'unknown', comparison: { kind: 'same' } });
    expect(find(entries, 'Review.judge', 'changed').comparison).toMatchObject({
        callers: [
            { id: 'Review.forward', comparison: { kind: 'same' } },
            { id: 'Review.pass', comparison: { kind: 'same' } },
        ],
    });
    const { out } = await run(root, '--base', 'HEAD');
    const section = out.indexOf('  Changes with the same result:');
    expect(section).toBeGreaterThan(0);
    expect(out[section + 1]).toContain('same result for every input');
    expect(out.join('\n')).toContain('2 callers with the same result for every input');
    expect(out.join('\n')).not.toContain('score >= 80 ? Decision.Approve');
});

test('gives one verified boundary for each changed scalar result and affected caller', async () => {
    const source = (edited: boolean) => `context Review {
        enum Decision { Approve Reject }
        function rank(score: Int, unused: Bool): Decision { score ${edited ? '>' : '>='} 80 ? Decision.Approve : Decision.Reject }
        function allowed(score: Int): Bool { rank(score, false) == Decision.Approve }
        function decimal(amount: Decimal): Bool { amount ${edited ? '>' : '>='} 0.125 }
        function optional(ready: Bool): String? { ${edited ? 'ready ? null : "other"' : 'ready ? "ready" : "other"'} }
        function added(score: Int${edited ? ', threshold: Int' : ''}): Bool { score > ${edited ? 'threshold' : '0'} }
    }`;
    const root = await prepare(source(false), source(true));
    const entries = review(await check(root))!.entries;
    expect(find(entries, 'Review.rank', 'changed').comparison).toEqual({
        kind: 'different',
        example: { inputs: [{ name: 'score', value: 80 }], before: { enum: 'Approve' }, after: { enum: 'Reject' } },
        callers: [
            {
                id: 'Review.allowed',
                rule: 'function',
                comparison: { kind: 'different', example: { inputs: [{ name: 'score', value: 80 }], before: true, after: false } },
            },
        ],
    });
    expect(find(entries, 'Review.decimal', 'changed').comparison).toEqual({
        kind: 'different',
        example: { inputs: [{ name: 'amount', value: { decimal: '0.125' } }], before: true, after: false },
    });
    expect(find(entries, 'Review.optional', 'changed').comparison).toEqual({
        kind: 'different',
        example: { inputs: [{ name: 'ready', value: true }], before: 'ready', after: null },
    });
    expect(find(entries, 'Review.added', 'changed').comparison).toEqual({ kind: 'not-compared', reason: 'missing-input' });
    const en = await run(root, '--base', 'HEAD');
    expect(en.out).toContain('    one example: score = 80: Approve → Reject');
    const ja = await run(root, '--base', 'HEAD', '--lang', 'ja');
    expect(ja.out).toContain('    入力例：score = 80 で Approve → Reject');
    expect(ja.out.join('\n')).toContain('結果は未比較');
});

test('compares the entire null test in functions, field requirements, and callers', async () => {
    const source = (edited: boolean) => `context Review {
        id OrderId: Int
        error Unsettled
        aggregate Order {
            id: OrderId
            discount: Int?
            command settle() { requires settled { discount ${edited ? '!=' : '=='} null } else Unsettled }
        }
        function presence(note: String?): Bool { note ${edited ? '!=' : '=='} null }
        function absence(note: String?): Bool { ${edited ? '!(note != null)' : 'note == null'} }
        function reason(score: Int): String? { score ${edited ? '>' : '>='} 80 ? null : "manual review" }
        function approved(score: Int): Bool { reason(score) == null }
        function fixedReason(score: Int): String? { score >= 80 ? null : "manual review" }
        function fixedDecision(): Bool { fixedReason(80) ${edited ? '!=' : '=='} null }
    }`;
    const root = await prepare(source(false), source(true));
    const entries = review(await check(root))!.entries;
    expect(find(entries, 'Review.presence', 'changed').comparison).toEqual({
        kind: 'different',
        example: { inputs: [{ name: 'note', value: null }], before: true, after: false },
    });
    expect(find(entries, 'Review.absence', 'changed')).toMatchObject({
        compatibility: 'equivalent',
        basis: 'result-equivalence-proven',
        comparison: { kind: 'same' },
    });
    expect(find(entries, 'Review.Order:settle.requires.settled', 'changed').comparison).toEqual({
        kind: 'different',
        example: { inputs: [{ name: 'discount', value: null }], before: true, after: false },
    });
    expect(find(entries, 'Review.reason', 'changed').comparison).toMatchObject({
        callers: [
            {
                id: 'Review.approved',
                rule: 'function',
                comparison: { kind: 'different', example: { inputs: [{ name: 'score', value: 80 }], before: true, after: false } },
            },
        ],
    });
    expect(find(entries, 'Review.fixedDecision', 'changed')).toMatchObject({
        compatibility: 'unknown',
        comparison: { kind: 'different', example: { inputs: [], before: true, after: false } },
    });
    const { out } = await run(root, '--base', 'HEAD');
    expect(out).toContain('    one example: discount = null: accepted → refused');
    expect(out).toContain('    Review.approved — one example: score = 80: true → false');
});

test('finds a verified boundary at each position of three- and four-input conjunctions', async () => {
    const parameters = [
        ['a', 10],
        ['b', 20],
        ['c', 30],
        ['d', 40],
    ] as const;
    const source = (edited: boolean) => {
        const rules = [3, 4].flatMap((size) => {
            const inputs = parameters.slice(0, size);
            return inputs.map(([changed], index) => {
                const args = inputs.map(([name]) => `${name}: Int`).join(', ');
                const tests = inputs.map(([name, boundary]) => {
                    const changedHere = edited && name === changed;
                    const strengthens = index % 2 === 1;
                    const operator = changedHere && !strengthens ? '>=' : '>';
                    return `${name} ${operator} ${changedHere && strengthens ? boundary + 1 : boundary}`;
                });
                return `function limit${size}${changed}(${args}): Bool { ${tests.join(' && ')} }`;
            });
        });
        const weakened = `function weakened(a: Int, b: Int, c: Int): Bool { ${edited ? 'c >= 30' : 'a > 10 && b > 20 && c > 30'} }`;
        return `context Review {
            ${rules.join('\n')}
            ${weakened}
            id BoxId: Int
            error BelowCutoff
            aggregate Box {
                id: BoxId
                a: Int
                b: Int
                c: Int
                d: Int
                invariant valid { b > 20 && c > 30 && d > 40 }
                command assess() { requires cutoff { a ${edited ? '>=' : '>'} 10 } else BelowCutoff }
            }
        }`;
    };
    const root = await prepare(source(false), source(true));
    const entries = review(await check(root))!.entries;
    for (const size of [3, 4]) {
        const inputs = parameters.slice(0, size);
        for (const [[changed, boundary], index] of inputs.map((pair, i) => [pair, i] as const)) {
            const comparison = find(entries, `Review.limit${size}${changed}`, 'changed').comparison;
            if (comparison?.kind !== 'different') throw new Error(`Expected a counterexample for ${changed}: ${JSON.stringify(comparison)}`);
            const values = new Map(comparison.example.inputs.map(({ name, value }) => [name, value]));
            const strengthened = index % 2 === 1;
            expect(values.get(changed)).toBe(strengthened ? boundary + 1 : boundary);
            for (const [name, cut] of inputs) {
                if (name === changed) continue;
                const value = values.get(name);
                if (typeof value !== 'number') throw new Error(`Expected an Int witness for ${name}`);
                expect(value).toBeGreaterThan(cut);
            }
            expect(comparison.example.before).toBe(strengthened);
            expect(comparison.example.after).toBe(!strengthened);
        }
    }
    const weakened = find(entries, 'Review.weakened', 'changed').comparison;
    expect(weakened).toMatchObject({ kind: 'different', example: { before: false, after: true } });
    expect(find(entries, 'Review.Box:assess.requires.cutoff', 'changed').comparison).toEqual({
        kind: 'different',
        direction: 'relaxed',
        example: { inputs: [{ name: 'a', value: 10 }], before: false, after: true },
    });
});

test('prefers readable Decimal examples at moved strict boundaries and between close bounds', async () => {
    const source = (edited: boolean) => `context Review {
        function unscaled(amount: Decimal): Bool { amount > ${edited ? '2.0' : '1.0'} }
        function scaled(amount: Decimal(2)): Bool { amount > ${edited ? '2.0' : '1.0'} }
        function between(amount: Decimal): Bool { ${edited ? 'amount >= 1.2' : 'amount > 1.1'} }
    }`;
    const root = await prepare(source(false), source(true));
    const entries = review(await check(root))!.entries;
    for (const [name, amount] of [
        ['unscaled', '2.0'],
        ['scaled', '2.0'],
        ['between', '1.15'],
    ] as const) {
        expect(find(entries, `Review.${name}`, 'changed').comparison).toEqual({
            kind: 'different',
            example: { inputs: [{ name: 'amount', value: { decimal: amount } }], before: true, after: false },
        });
    }
    const { out } = await run(root, '--base', 'HEAD');
    expect(out).toContain('    one example: amount = 2.0: true → false');
});

test('compares over the common valid inputs or reports why the rules could not be compared', async () => {
    const source = (edited: boolean) => `context Review {
        primitive Amount: Int { value in ${edited ? 3 : 0}..9 }
        enum Decision { Approve Reject ${edited ? 'Defer' : ''} }
        value Record { amount: Int ${edited ? 'threshold: Int' : ''} invariant limit { amount > ${edited ? 'threshold' : 0} } }
        function eligible(amount: Amount): Bool { amount > ${edited ? 8 : 7} }
        function same(amount: Amount): Bool { amount > ${edited ? 1 : 0} }
        function tag(d: Decision): Bool { d ${edited ? '!=' : '=='} Decision.Reject }
        function pattern(s: String): Bool { s.matches("${edited ? 'b' : 'a'}") }
        function allHigh(items: Int[0..*]): Bool { items.every(x => x > ${edited ? 2 : 1}) }
        function large(score: Int): Bool { first { ${Array.from({ length: 140 }, (_, index) => `score == ${index} => ${edited ? 'true' : 'false'}`).join(', ')}, else => false } }
    }`;
    const root = await prepare(source(false), source(true));
    const entries = review(await check(root))!.entries;
    expect(find(entries, 'Review.eligible', 'changed').comparison).toEqual({
        kind: 'different',
        domain: 'common-inputs',
        example: { inputs: [{ name: 'amount', value: 8 }], before: true, after: false },
    });
    expect(find(entries, 'Review.same', 'changed')).toMatchObject({ compatibility: 'unknown', comparison: { kind: 'same', domain: 'common-inputs' } });
    for (const [name, reason, construct] of [
        ['Record.invariant.limit', 'missing-input'],
        ['tag', 'changed-types'],
        ['pattern', 'unsupported-expression', 'regular-expression'],
        ['allHigh', 'unsupported-expression', 'quantifier'],
        ['large', 'budget'],
    ] as const) {
        expect(find(entries, `Review.${name}`, 'changed').comparison).toEqual({ kind: 'not-compared', reason, ...(construct && { construct }) });
    }
    const lines = (await run(root, '--base', 'HEAD')).out.join('\n');
    expect(lines).toContain('same result for every input (among inputs valid in both revisions)');
    expect(lines).toContain('result not compared (uses a quantifier)');
    expect(lines).toContain('result not compared (uses a regular expression)');
});

test('puts the size of a long new function on its entry line', async () => {
    const name = 'parameterWithAVeryLongNameToMakeThisFunctionLongEnoughToShowItsSize';
    const root = await prepare('context Review {}', `context Review { function long(${name}: String): String { ${name} } }`);
    const { out } = await run(root, '--base', 'HEAD');
    expect(out.find((line) => line.includes('Review.long (new function)'))).toMatch(/ \(\d+ characters\)$/);
    expect(out.every((line) => !/^    \+ \d+ characters$/.test(line))).toBe(true);
});

test('compares primitive, constrained, optional, nested, and case fields in value inputs', async () => {
    const rules = [
        ['intField', 'v.n > 2 && v.ok', 'v.ok && v.n > 2', 'v.ok && v.n >= 2', ['v.n', 'v.ok']],
        ['stringField', 'v.text == "yes"', '"yes" == v.text', 'v.text == "no"', ['v.text']],
        ['decimalField', 'v.price > 2.0', '2.0 < v.price', 'v.price >= 2.0', ['v.price']],
        ['domainField', 'v.amount > 2', '2 < v.amount', 'v.amount > 3', ['v.amount']],
        ['optionalField', 'v.extra != null', 'null != v.extra', '(v.extra ?? 0) > 0', ['v.extra']],
        ['nestedField', 'v.inner.n > 2', '2 < v.inner.n', 'v.inner.n > 3', ['v.inner.n']],
        ['optionalNested', '(v.maybe?.n ?? 0) > 2', '2 < (v.maybe?.n ?? 0)', '(v.maybe?.n ?? 0) > 3', ['v.maybe.n']],
        [
            'enumField',
            'v.stage == Stage.Done ? Verdict.Allowed : Verdict.Denied',
            'match (v.stage) { Done => Verdict.Allowed, Draft => Verdict.Denied }',
            'match (v.stage) { Done => Verdict.Denied, Draft => Verdict.Denied }',
            ['v.stage'],
            'Verdict',
        ],
        ['caseTag', 'v.hold.kind == Hold.Held', 'match (v.hold) { Held => true, Free => false }', 'v.hold.kind == Hold.Free', ['v.hold.kind']],
        [
            'caseField',
            'match (v.hold) { Held { units } => units > 4, Free => false }',
            'match (v.hold) { Free => false, Held { units } => 4 < units }',
            'match (v.hold) { Held { units } => units > 5, Free => false }',
            ['v.hold.kind', 'v.hold.units'],
        ],
        ['optionalCase', 'v.waiting?.kind == Hold.Held', 'Hold.Held == v.waiting?.kind', 'v.waiting?.kind == Hold.Free', ['v.waiting.kind']],
        ['throughCall', 'allowed(v) && v.ok', 'v.ok && allowed(v)', 'v.ok && exceeds(v.inner)', ['v.inner.n', 'v.ok']],
        ['throughOptionalCall', 'optional(v.maybe) && v.ok', 'v.ok && optional(v.maybe)', 'v.ok && !optional(v.maybe)', ['v.maybe', 'v.ok']],
    ] as const;
    const source = (edited: boolean) => `context Review {
        primitive Amount: Int { value > 2 }
        enum Stage { Draft Done }
        enum Verdict { Allowed Denied }
        value Inner { n: Int }
        union Hold {
            Free
            Held { units: Amount invariant enough { units > 4 } }
        }
        value State {
            n: Int
            ok: Bool
            text: String
            price: Decimal(2)
            amount: Amount
            extra: Int?
            inner: Inner
            maybe: Inner?
            stage: Stage
            hold: Hold
            waiting: Hold?
            ${edited ? 'unread: String' : ''}
        }
        function exceeds(v: Inner): Bool { v.n > 3 }
        function allowed(v: State): Bool { v.inner.n > 2 }
        function optional(v: Inner?): Bool { v != null }
        ${rules
            .flatMap(([name, old, same, different, , result]) => [
                `function ${name}Same(v: State): ${result ?? 'Bool'} { ${edited ? same : old} }`,
                `function ${name}Different(v: State): ${result ?? 'Bool'} { ${edited ? different : old} }`,
            ])
            .join('\n')}
        function optionalRoot(v: Inner?): Bool { ${edited ? '2 < (v?.n ?? 0)' : '(v?.n ?? 0) > 2'} }
        function optionalPresence(v: Inner?): Bool { ${edited ? 'v == null' : 'v != null'} }
        function presentWitness(v: Inner?): Bool { ${edited ? 'false' : 'v != null'} }
    }`;
    const root = await prepare(source(false), source(true));
    const report = await check(root);
    const validate = await reportValidator();
    expect(validate(report)).toBe(true);
    const entries = review(report)!.entries;
    for (const [name, , , , inputs] of rules) {
        const same = find(entries, `Review.${name}Same`, 'changed').comparison;
        expect({ name, same }).toEqual({ name, same: { kind: 'same' } });
        const different = find(entries, `Review.${name}Different`, 'changed').comparison;
        expect({ name, different }).toMatchObject({ name, different: { kind: 'different', example: { inputs: inputs.map((name) => ({ name })) } } });
    }
    expect(find(entries, 'Review.optionalRoot', 'changed').comparison).toEqual({ kind: 'same' });
    expect(find(entries, 'Review.optionalPresence', 'changed').comparison).toMatchObject({
        kind: 'different',
        example: { inputs: [{ name: 'v', value: null }] },
    });
    expect(find(entries, 'Review.presentWitness', 'changed').comparison).toEqual({
        kind: 'different',
        example: { inputs: [{ name: 'v', value: { present: true } }], before: true, after: false },
    });
});

test('proves a long rewrite over several enum and optional value fields', async () => {
    const groups = ['planning', 'review', 'approval', 'delivery'];
    const source = (edited: boolean) => `context Review {
        enum Stage { Pending Ready Done }
        value Schedule {
            ${groups.map((group) => `${group}Stage: Stage ${group}Minimum: Int? ${group}Maximum: Int?`).join('\n')}
        }
        function canProceed(schedule: Schedule): Bool {
            ${(edited ? groups.toReversed() : groups)
                .map((group) => {
                    const ready = `schedule.${group}Stage == Stage.Ready`;
                    const min = `(schedule.${group}Minimum ?? 0) >= 1`;
                    const max = `(schedule.${group}Maximum ?? 100) <= 90`;
                    return edited ? `(${max} && ${min} || ${ready})` : `(${ready} || ${min} && ${max})`;
                })
                .join(' &&\n')}
        }
    }`;
    const root = await prepare(source(false), source(true));
    expect(find(review(await check(root))!.entries, 'Review.canProceed', 'changed').comparison).toEqual({ kind: 'same' });
});

test('uses both revisions of nested value and variant invariants to verify candidates', async () => {
    const source = (edited: boolean) => `context Review {
        primitive Amount: Int { value > 1 }
        value Limits { amount: Amount spare: Amount invariant legal { amount > ${edited ? 3 : 2} && spare > amount } }
        value Box { limits: Limits }
        union Choice { Skip Take { count: Int invariant legal { count > 2 } } }
        value Unknown { text: String n: Int invariant valid { text.matches("a") } }
        function same(box: Box): Bool { box.limits.amount > ${edited ? 2 : 1} }
        function witness(box: Box): Bool { box.limits.amount > ${edited ? 4 : 3} }
        function guarded(choice: Choice): Bool { match (choice) { Skip => false, Take { count } => count > ${edited ? 2 : 1} } }
        function unverified(box: Unknown): Bool { box.n > ${edited ? 2 : 1} }
        function absent(box: Unknown?): Bool { (box?.n ?? 0) > ${edited ? -1 : 0} }
    }`;
    const root = await prepare(source(false), source(true));
    const entries = review(await check(root))!.entries;
    expect(find(entries, 'Review.same', 'changed').comparison).toEqual({ kind: 'same', domain: 'common-inputs' });
    expect(find(entries, 'Review.witness', 'changed').comparison).toEqual({
        kind: 'different',
        domain: 'common-inputs',
        example: { inputs: [{ name: 'box.limits.amount', value: 4 }], before: true, after: false },
    });
    expect(find(entries, 'Review.guarded', 'changed').comparison).toEqual({ kind: 'same' });
    expect(find(entries, 'Review.unverified', 'changed').comparison).toMatchObject({
        kind: 'not-compared',
        reason: 'unsupported-expression',
        construct: 'input-constraint',
    });
    expect(find(entries, 'Review.absent', 'changed').comparison).toEqual({
        kind: 'different',
        example: { inputs: [{ name: 'box', value: null }], before: false, after: true },
    });
});

test('distinguishes changes to a value field or tag from changes to opaque operations', async () => {
    const source = (edited: boolean) => `context Review {
        union Decision { Allowed Denied ${edited ? 'Pending' : ''} }
        value Input { n: ${edited ? 'Decimal' : 'Int'} text: String items: Int[0..*] }
        function typed(v: Input): Bool { v.n > ${edited ? '2.0' : '1'} }
        function tagged(v: Decision): Bool { v.kind ${edited ? '==' : '!='} Decision.Allowed }
        function nonempty(items: Int[0..*]): Bool { items.length > 0 }
        function allPositive(items: Int[0..*]): Bool { items.every(i => i > 0) }
        function quantifierCall(v: Input): Bool { ${edited ? '!(!allPositive(v.items))' : 'allPositive(v.items)'} }
        function lengthSame(v: Input): Bool { ${edited ? '1 < v.text.length' : 'v.text.length > 1'} }
        function listSame(v: Input): Bool { ${edited ? '!(!nonempty(v.items))' : 'nonempty(v.items)'} }
        function methodSame(v: Input): Bool { ${edited ? '3 < v.items.map(i => i + 1).sum()' : 'v.items.map(i => i + 1).sum() > 3'} }
        function opaque(v: Input): Bool { v.text.length > ${edited ? 2 : 1} }
        function decisive(v: Input): Bool { ${edited ? 'true' : 'v.text.length > 1 && false'} }
    }`;
    const root = await prepare(source(false), source(true));
    const report = await check(root);
    const validate = await reportValidator();
    expect(validate(report)).toBe(true);
    const entries = review(report)!.entries;
    for (const name of ['typed', 'tagged']) {
        expect(find(entries, `Review.${name}`, 'changed').comparison).toEqual({ kind: 'not-compared', reason: 'changed-types' });
    }
    for (const name of ['lengthSame', 'listSame', 'methodSame', 'quantifierCall']) {
        expect(find(entries, `Review.${name}`, 'changed').comparison).toEqual({ kind: 'same' });
    }
    expect(find(entries, 'Review.opaque', 'changed').comparison).toMatchObject({
        kind: 'not-compared',
        reason: 'unsupported-expression',
        construct: 'opaque-operation',
    });
    expect(find(entries, 'Review.decisive', 'changed').comparison).toEqual({
        kind: 'different',
        example: { inputs: [], before: false, after: true },
    });
});

test('shows comparisons only for edited expressions in the English and Japanese reports', async () => {
    const source = (edited: boolean) => `context Review {
        id BoxId: Int
        error Rejected
        enum Stage { Draft Done }
        enum Verdict { Allowed InvalidTransition }
        union Hold { Free Held { note: String } }
        value State { stage: Stage hold: Hold }
        aggregate Box {
            id: BoxId
            command assess(s: State) {
                requires ${edited ? 'added' : 'removed'} { s.stage == Stage.Draft } else Rejected
            }
            flag: Bool
            ${edited ? 'command added(s: State) requires eligible { s.stage == Stage.Draft } else Rejected' : 'command removed() changes flag = false'}
        }
        ${edited ? 'function introduced(note: String): String { note }' : 'function retired(): Bool { true }'}
        function chooseVerdict(state: State): Verdict {
            state.stage == Stage.Done && state.hold.kind == Hold.Held ? Verdict.${edited ? 'InvalidTransition' : 'Allowed'} : Verdict.InvalidTransition
        }
        function rewrite(state: State): Bool { state.stage ${edited ? '!= Stage.Draft' : '== Stage.Done'} }
    }`;
    const root = await prepare(source(false), source(true));
    const { out: en } = await run(root, '--base', 'HEAD');
    const { out: ja } = await run(root, '--base', 'HEAD', '--lang', 'ja');
    const summaries = [
        [en, 'removed function', 'new function', '(removed,', '(added', 'removed command', 'new command'],
        [ja, '関数の削除', '関数の追加', '(削除', '(追加', 'コマンドの削除', 'コマンドの追加'],
    ] as const;
    for (const [out, removedFunction, newFunction, removedRule, newRule, removedCommand, newCommand] of summaries) {
        const line = (id: string) => out.find((text) => text.includes(` - Review.${id} `));
        expect(line('retired')).toContain(removedFunction);
        expect(line('introduced')).toContain(newFunction);
        expect(line('Box:assess.requires.removed')).toContain(removedRule);
        expect(line('Box:assess.requires.added')).toContain(newRule);
        expect(line('Box:removed')).toContain(removedCommand);
        expect(line('Box:added')).toContain(newCommand);
        expect(out.join('\n')).not.toMatch(/result not compared|結果は未比較/);
    }
    expect(en).toContain('    one example: state.hold.kind = Held, state.stage = Done: Allowed → InvalidTransition');
    expect(ja).toContain('    入力例：state.hold.kind = Held、state.stage = Done で Allowed → InvalidTransition');
    expect(en.find((line) => line.includes('Review.rewrite'))).toContain('same result for every input');
    expect(ja.find((line) => line.includes('Review.rewrite'))).toContain('すべての入力で同じ結果');
});

test.each(['scalars', 'value'] as const)('agrees with a brute-force oracle for random bounded rules over %s', async (input) => {
    type Values = { n: number; flag: boolean; stage: 'Draft' | 'Done'; extra: number | null };
    type Small = { text: string; evaluate: (value: Values) => boolean };
    const name = (field: keyof Values) => (input === 'value' ? `v.${field}` : field);
    const atoms: fc.Arbitrary<Small>[] = [
        fc.constant({ text: name('flag'), evaluate: ({ flag }) => flag }),
        fc.integer({ min: -3, max: 3 }).map((limit) => ({ text: `${name('n')} > ${limit}`, evaluate: ({ n }) => n > limit })),
        fc.integer({ min: -3, max: 3 }).map((limit) => ({ text: `${name('n')} == ${limit}`, evaluate: ({ n }) => n === limit })),
    ];
    if (input === 'value') {
        atoms.push(
            fc.constant({ text: 'v.stage == Stage.Done', evaluate: ({ stage }) => stage === 'Done' }),
            fc.constant({ text: 'v.extra != null', evaluate: ({ extra }) => extra !== null }),
            fc.constant({ text: 'v.extra == null ? false : v.extra > 0', evaluate: ({ extra }) => (extra ?? 0) > 0 }),
        );
    }
    const atom = fc.oneof(...atoms);
    const negated = atom.map(({ text, evaluate }): Small => ({ text: `!(${text})`, evaluate: (v) => !evaluate(v) }));
    const small = fc.oneof(
        atom,
        negated,
        fc.tuple(atom, negated, fc.boolean()).map(([a, b, and]): Small => ({
            text: `(${a.text}) ${and ? '&&' : '||'} (${b.text})`,
            evaluate: (v) => (and ? a.evaluate(v) && b.evaluate(v) : a.evaluate(v) || b.evaluate(v)),
        })),
    );
    const samples = fc.sample(fc.tuple(small, small, fc.boolean()), { seed: 26107, numRuns: 100 });
    const rules = samples
        .map(([left, right, rewrite]) => [left, rewrite ? { text: `!(!(${left.text}))`, evaluate: left.evaluate } : right] as const)
        .filter(([left, right]) => left.text !== right.text);
    const parameters = input === 'value' ? 'v: Inputs' : 'n: Int, flag: Bool';
    const source = (side: 0 | 1) => `context Compare {
        enum Stage { Draft Done }
        value Inputs { n: Int flag: Bool stage: Stage extra: Int? }
        ${rules.map((pair, i) => `function check${i}(${parameters}): Bool { ${pair[side].text} }`).join('\n')}
    }`;
    const root = await prepare(source(0), source(1));
    const entries = review(await check(root))!.entries;
    const values: Values[] = [];
    for (const n of [-4, -3, -2, -1, 0, 1, 2, 3, 4]) {
        for (const flag of [false, true]) {
            for (const stage of ['Draft', 'Done'] as const) {
                for (const extra of [null, -1, 0, 1]) values.push({ n, flag, stage, extra });
            }
        }
    }
    for (const [[left, right], i] of rules.map((pair, index) => [pair, index] as const)) {
        const comparison = find(entries, `Compare.check${i}`, 'changed').comparison;
        const bruteForce = values.every((v) => left.evaluate(v) === right.evaluate(v));
        expect(comparison?.kind === 'same').toBe(bruteForce);
        if (comparison?.kind !== 'different') {
            expect({ left: left.text, right: right.text, comparison }).toMatchObject({ comparison: { kind: 'same' } });
            continue;
        }
        const { example } = comparison;
        const read = new Map(example.inputs.map(({ name, value }) => [name, value]));
        const n = read.get(name('n')) ?? 0;
        const flag = read.get(name('flag')) ?? false;
        const tag = read.get(name('stage'));
        const stage = tag && typeof tag === 'object' && 'enum' in tag ? tag.enum : 'Draft';
        const extra = read.get(name('extra')) ?? null;
        if (typeof n !== 'number' || typeof flag !== 'boolean' || (stage !== 'Draft' && stage !== 'Done') || (extra !== null && typeof extra !== 'number')) {
            throw new Error('Expected values for the four generated input fields');
        }
        const sample = { n, flag, stage, extra } satisfies Values;
        expect(example.before).toBe(left.evaluate(sample));
        expect(example.after).toBe(right.evaluate(sample));
        expect(example.before).not.toBe(example.after);
    }
});
