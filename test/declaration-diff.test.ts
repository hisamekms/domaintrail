import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
    expect(diff.schemaVersion).toBe(2);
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
        compatibility: 'unknown',
        basis: 'expression-implication-undecided',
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
        '  Loans.Loan.invariant.nonnegative (changed)  score >= 0 → score >= 1',
        '  Loans.Loan:assess.changes.score (changed)  newScore + 1 → newScore + 3',
        '  Loans.Loan:assess.ensures (changed)  after.score > 0 → after.score > 3',
        '  Loans.Loan:assess.requires.enough (changed)  newScore > 1 → newScore > 2',
        '  Loans.Loan:audit->accepted (select, changed)  score > 2 → score > 4',
        '  Loans.Loan:audit->accepted.changes.score (changed)  score + 2 → score + 4',
        '  Loans.Loan:audit->accepted.ensures (changed)  after.score > 2 → after.score > 4',
        '  Loans.LoanId.invariant.valid (changed, accepts less)  value in 0..50 → value in 1..50',
        '  Loans.Score.invariant.valid (changed, accepts more)  value in 0..100 → value in 0..120',
        '  Loans.convert (changed)  (score: Int): Bool { true } → (score: Decimal): Bool? { true }',
        '  Loans.introduced (added)  — → (note: String?, scores: Int[1..*]): Int[1..*] { scores }',
        '  Loans.judge (changed)  score >= 80 → score > 80',
        '  Loans.retired (removed, breaking)  (): Bool { false } → —',
        '  1 other declaration change (see --json).',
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
    expect((await run(root, '--base', 'HEAD', '--lang', 'ja')).out).toContain(
        '  「Loans.LoanId.invariant.valid」 (変更、受け入れる範囲が狭い)  「value in 0..50」 → 「value in 1..50」',
    );
    expect((await run(root)).out.join('\n')).not.toContain('Changed rules:');
});

test.each([
    ['label', 'score: Int "点数"', 'score: Int "スコア"', 'score: Int "点数"', 'score: Int "スコア"'],
    [
        'description',
        '\n/// Original score\nscore: Int',
        '\n/// Adjusted score\nscore: Int',
        '/// Original score\\nscore: Int',
        '/// Adjusted score\\nscore: Int',
    ],
])('shows a function parameter %s edit in the before and after signature', async (_item, before, after, oldText, newText) => {
    const model = (parameter: string) => `context Loans { function judge(${parameter}): Bool { score >= 80 } }`;
    const root = await prepare(model(before), model(after));
    const result = await run(root, '--base', 'HEAD');
    expect(result.code).toBe(0);
    expect(result.out).toContain(`  Loans.judge (changed)  (${oldText}): Bool { score >= 80 } → (${newText}): Bool { score >= 80 }`);
    const entries = review(await check(root))!.entries;
    expect(find(entries, 'Loans.judge', 'changed', 'function')).toMatchObject({
        compatibility: 'unknown',
        basis: 'no-decisive-rule',
        changes: [{ item: 'parameters', before: expect.any(Array), after: expect.any(Array) }],
    });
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
    const { out } = await run(root, '--base', 'HEAD');
    const renamed = out.indexOf('  Loans.judge → Loans.qualifies (renamed)  score >= 80 → score > 80');
    expect(renamed).toBeGreaterThanOrEqual(0);
    expect(out[renamed + 1]).toBe(
        '    Unchanged callers: Loans.Score.invariant.direct, Loans.passesCutoff, Review.Audit.invariant.indirect, Review.Audit.invariant.throughEdited, Review.Both#never',
    );
    expect(out).toContain('    Unchanged callers: Review.Audit.invariant.throughEdited');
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
    const added = result.out.indexOf('  Review.judge (added)  — → (score: Int): Bool { score > 80 }');
    expect(added).toBeGreaterThanOrEqual(0);
    expect(result.out[added + 1]).toBe('    Unchanged callers: Review.Audit.invariant.cutoff');
    expect(result.out[added + 2]).toBe('  1 other declaration change (see --json).');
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
    expect(help.out.join('\n')).toContain('It shows text changes without proving what results the rules produce.');
});

test('ignores a function moved between files and reformatted without a content edit', async () => {
    const root = await prepare('context Loans { function judge(score: Int[1..1]): Bool { score >= 80 } }', 'context Loans {}');
    await writeFile(join(root, 'cutoff.dt'), 'context Loans {\n  function judge( score : Int ): Bool {\n    // comment\n    score>=80\n  }\n}');
    expect(review(await check(root))).toEqual({ schemaVersion: 2, entries: [] });
    const { code, out } = await run(root, '--base', 'HEAD');
    expect(code).toBe(0);
    expect(out).toContain('Rename tracking: 0 correspondence(s), 0 ambiguous declaration(s).');
    expect(out).not.toContain('Changed rules:');
});

test('omits the section when the snapshots are identical', async () => {
    const model = 'context Loans { function judge(score: Int): Bool { score >= 80 } }';
    const root = await prepare(model, model);
    expect(review(await check(root))).toEqual({ schemaVersion: 2, entries: [] });
    const { code, out } = await run(root, '--base', 'HEAD');
    expect(code).toBe(0);
    expect(out).not.toContain('Changed rules:');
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
        const callers = Array.from({ length: 10 }, (_, i) => `invariant call${i} { judge(score) }`)
            .reverse()
            .join('\n');
        return `context Loans {
            ${longJudge('score', (score) => (score === 111 ? op : '=='))}
            value Score { score: Int ${callers} }
        }`;
    };
    const root = await prepare(model('>='), model('>'));
    const result = await run(root, '--base', 'HEAD');
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    const entry = result.out.find((line) => line.startsWith('  Loans.judge (changed)'))!;
    expect(entry).toContain('…');
    expect(entry).toContain('score >= 111');
    expect(entry).toContain('score > 111');
    expect(entry).not.toContain('score == 101');
    expect(entry).not.toContain('score == 120');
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
    const entry = result.out.find((line) => line.startsWith('  Loans.judge (changed)'))!;
    const [before, after] = entry.split(' → ');
    for (const score of edited) {
        expect(before).toContain(`score >= ${score}`);
        expect(after).toContain(`score > ${score}`);
    }
    expect(before).not.toContain('score == 101');
    expect(after).not.toContain('score == 120');
    expect(entry).not.toContain('changes omitted');
});

test('keeps the operator edit amid parameter renames and counts omitted edits', async () => {
    const model = (parameter: string, op: string) => `context Loans { ${longJudge(parameter, (score) => (score === 110 ? op : '=='))} }`;
    const root = await prepare(model('score', '>='), model('points', '>'));
    const result = await run(root, '--base', 'HEAD');
    expect(result.err).toEqual([]);
    expect(result.code).toBe(0);
    const entry = result.out.find((line) => line.startsWith('  Loans.judge (changed)'))!;
    const [before, after] = entry.split(' → ');
    expect(before).toContain('score: Int');
    expect(before).toContain('score >= 110');
    expect(after).toContain('points: Int');
    expect(after).toContain('points > 110');
    expect(entry).toEndWith('(17 more changes omitted)');
    const japanese = await run(root, '--base', 'HEAD', '--lang', 'ja');
    expect(japanese.out.find((line) => line.startsWith('  「Loans.judge」'))).toEndWith('（ほか17か所の変更を省略）');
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
    expect(review(await check(layout))).toEqual({ schemaVersion: 2, entries: [] });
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
    expect(current.out).toContain('  Loans.judge (changed)  score >= 80 → score > 80');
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
    expect(changed.out).toContain('  Loans.LoanId.invariant.valid (changed, accepts less)  value in 0..100 → value in 1..100');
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
