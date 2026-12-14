import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliDeps, runCli } from '@domaintrail/dt';
import { analyzeDomain, formatDomain, type RenameTracking } from '@domaintrail/modeling';
import type { JsonDiagnostic } from '@domaintrail/kernel';

const roots: string[] = [];
afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function prepare(before: Record<string, string>, after: Record<string, string>) {
    const root = await mkdtemp(join(tmpdir(), 'domaintrail-rename-'));
    roots.push(root);
    const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=DomainTrail Test', '-c', 'user.email=dt@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
    git('init', '-q');
    for (const [file, text] of Object.entries(before)) await writeFile(join(root, file), text);
    git('add', '.');
    git('commit', '-qm', 'base');
    for (const file of Object.keys(before)) if (!(file in after)) await rm(join(root, file));
    for (const [file, text] of Object.entries(after)) await writeFile(join(root, file), text);
    return root;
}

async function run(root: string, ...args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(['-r', root, ...args], { out: (l) => out.push(l), err: (l) => err.push(l) }, cliDeps());
    return { code, out, err };
}

async function check(root: string, ...args: string[]) {
    const result = await run(root, 'check', '--json', '--base', 'HEAD', ...args);
    const report = JSON.parse(result.out[0]) as {
        diagnostics: JsonDiagnostic[];
        renameTracking?: RenameTracking;
        summary: { errors: number; warnings: number };
        error?: string;
    };
    return { ...result, report };
}

test('parses and formats clauses after supported names while keeping contextual keywords available', async () => {
    const source = `context moved renamed from renamed "context" {
        id ValueId renamed from Old: UUID
        primitive Amount moved from Other.Total: Int
        verified Checked renamed from Known of Int
        enum Names renamed from Name { renamed moved }
        value Wrapped renamed from Box { moved: Amount }
        union Choice renamed from Option { renamed moved }
        fields Shared renamed from Common { renamed: Int }
        entity Record renamed from Item {}
        event Placed renamed from Added
        error Failed renamed from Rejected
        policy Trigger renamed from Legacy when Placed -> Container.moved
        rule Guarantee renamed from Promise { for a: Container never (a is Open) }
        undecided Question renamed from Unknown { between Container.moved -> Container.moved about writes }
        function moved moved from Other.renamed(renamed: Int): Int { renamed }
        aggregate Container renamed from Group {
            state Open moved from Other.Group.State
            command moved renamed from create()
            kind renamed moved from Other.Group.Special {
                command renamed moved from Other.Group.Special.command()
            }
        }
    }`;
    const formatted = formatDomain(source);
    expect(formatted).toContain('command renamed moved from Other.Group.Special.command()');
    expect(formatted).toContain('function moved moved from Other.renamed(renamed: Int)');
    expect(formatDomain(formatted)).toBe(formatted);
    expect((await analyzeDomain([{ path: 'syntax.dt', text: formatted }])).syntaxOk).toBe(true);
});

test.each([
    'context A moved from B.C {}',
    'context A { value B moved from C.D.E }',
    'context A { value B renamed from C.D }',
    'context A { value B "label" renamed from C }',
    'context A { value B renamed from Old moved from New.B }',
    'context A { value B { field renamed from old: Int } }',
    'context A { aggregate B { command c moved from C.D.command.go() } }',
])('rejects clauses outside the supported grammar: %s', async (text) => {
    expect((await analyzeDomain([{ path: 'syntax.dt', text }])).syntaxOk).toBe(false);
});

test('reports declared pairs before inference, even with contract changes and a displaced base declaration', async () => {
    const root = await prepare(
        {
            'sales.dt': 'context Sales { persistent event OrderPlaced { id: Int } }',
            'ordering.dt':
                'context Ordering { id OrderId: UUID id PurchaseId: Int value View { id: OrderId } primitive Total: Int value Price { amount: Total } }',
        },
        {
            'ordering.dt': `context Ordering {
                id PurchaseId renamed from OrderId: UUID
                value View { id: PurchaseId }
                primitive Amount: Int
                value Price { amount: Amount }
                persistent event PurchasePlaced moved from Sales.OrderPlaced { id: UUID }
            }`,
        },
    );
    const { code, report } = await check(root, '--only-open');
    expect(code).toBe(0);
    expect(report.summary).toMatchObject({ errors: 0, warnings: 0 });
    expect(report.renameTracking).toEqual({
        correspondences: [
            { from: 'Ordering.OrderId', to: 'Ordering.PurchaseId', declarationKind: 'idType', kind: 'rename', basis: 'declared', confidence: 1 },
            { from: 'Ordering.Total', to: 'Ordering.Amount', declarationKind: 'primitive', kind: 'rename', basis: 'inferred', confidence: 1 },
            { from: 'Sales.OrderPlaced', to: 'Ordering.PurchasePlaced', declarationKind: 'event', kind: 'move', basis: 'declared', confidence: 1 },
        ],
        ambiguous: [],
    });
    const text = await run(root, 'check', '--base', 'HEAD', '--only-open');
    expect(text.out.join('\n')).toContain('Sales.OrderPlaced -> Ordering.PurchasePlaced (move, declared, 1.00)');
});

test('reports low-confidence and non-unique candidates in sorted order', async () => {
    const root = await prepare(
        { 'domain.dt': 'context Sales { id LegacyId: UUID primitive Legacy: Int value Old { a: Int } value Older { a: Int } }' },
        { 'domain.dt': 'context Sales { id DraftId: UUID id CartId: UUID primitive Next: Int value New { a: Int } }' },
    );
    const { report } = await check(root);
    expect(report.renameTracking).toEqual({
        correspondences: [],
        ambiguous: [
            { from: 'Sales.Legacy', declarationKind: 'primitive', candidates: [{ to: 'Sales.Next', kind: 'rename', confidence: 0.75 }] },
            {
                from: 'Sales.LegacyId',
                declarationKind: 'idType',
                candidates: [
                    { to: 'Sales.CartId', kind: 'rename', confidence: 0.75 },
                    { to: 'Sales.DraftId', kind: 'rename', confidence: 0.75 },
                ],
            },
            { from: 'Sales.Old', declarationKind: 'valueObject', candidates: [{ to: 'Sales.New', kind: 'rename', confidence: 0.75 }] },
            { from: 'Sales.Older', declarationKind: 'valueObject', candidates: [{ to: 'Sales.New', kind: 'rename', confidence: 0.75 }] },
        ],
    });
});

test('uses exact content and a paired parent for an inferred move with an unchanged local name', async () => {
    const root = await prepare(
        { 'domain.dt': 'context Old { value Self { original: Self? } }' },
        { 'domain.dt': 'context New renamed from Old { value Self { original: New.Self? } }' },
    );
    expect((await check(root)).report.renameTracking?.correspondences).toEqual([
        { from: 'Old', to: 'New', declarationKind: 'context', kind: 'rename', basis: 'declared', confidence: 1 },
        { from: 'Old.Self', to: 'New.Self', declarationKind: 'valueObject', kind: 'move', basis: 'inferred', confidence: 0.85 },
    ]);
});

test.each([
    [54, 'context A {}', 'context A { value New renamed from Old }', undefined],
    [55, 'context A { value Old }', 'context A { value Old value New renamed from Old }', 'domain.dt'],
    [55, 'context A { value Old }', 'context A { id Old: UUID value New renamed from Old }', 'domain.dt'],
    [55, 'context A { value Old }', 'context A { value Old renamed from Old }', 'domain.dt'],
    [56, 'context A { value Old }', 'context A { value New renamed from Old value Other renamed from Old }', 'domain.dt'],
    [57, 'context A { id Old: UUID }', 'context A { primitive New renamed from Old: UUID }', 'HEAD:domain.dt'],
    [57, 'context A { value Old value Old }', 'context A { value New renamed from Old }', 'HEAD:domain.dt'],
    [58, 'context A { value Old }', 'context A { value New moved from A.Old }', 'HEAD:domain.dt'],
] as const)('reports M0%s on invalid claims and reserves their endpoints', async (number, before, after, relatedFile) => {
    const root = await prepare({ 'domain.dt': before }, { 'domain.dt': after });
    const { code, report } = await check(root);
    expect(code).toBe(2);
    expect(report.summary.errors).toBe(number === 56 ? 2 : 1);
    expect(report.renameTracking).toEqual({ correspondences: [], ambiguous: [] });
    const diagnostic = report.diagnostics.find((d) => d.code === `M0${number}`);
    const offset = after.search(/(?:renamed|moved) from/);
    expect(diagnostic).toMatchObject({ file: 'domain.dt', line: 1, column: offset + 1, severity: 'error' });
    expect(diagnostic?.endColumn).toBe(offset + /(?:renamed|moved) from [\w.]+/.exec(after)![0].length + 1);
    expect(diagnostic?.related?.file).toBe(relatedFile);
    if (number === 58) expect(diagnostic?.hint).toBe("write 'renamed from Old'");
    const plain = await run(root, 'check', '--json');
    expect(plain.code).toBe(0);
    expect(JSON.parse(plain.out[0])).not.toHaveProperty('renameTracking');
});

test('matches nested declarations by kind first and gives one identity to split contexts', async () => {
    const root = await prepare(
        {
            'first.dt': 'context Sales { id RecordId: UUID aggregate Record { id: RecordId state Open kind Open { note: String } } }',
            'second.dt': 'context Sales {}',
        },
        {
            'first.dt':
                'context Store { id RecordId moved from Sales.RecordId: UUID aggregate Record moved from Sales.Record { id: RecordId state Ready moved from Sales.Record.Open kind Open { note: String } } }',
            'second.dt': 'context Store renamed from Sales {}',
        },
    );
    const { report, code } = await check(root);
    expect(code).toBe(0);
    expect(report.renameTracking?.correspondences).toEqual([
        { from: 'Sales', to: 'Store', declarationKind: 'context', kind: 'rename', basis: 'declared', confidence: 1 },
        { from: 'Sales.Record', to: 'Store.Record', declarationKind: 'aggregate', kind: 'move', basis: 'declared', confidence: 1 },
        { from: 'Sales.Record.Open', to: 'Store.Record.Open', declarationKind: 'kind', kind: 'move', basis: 'inferred', confidence: 0.85 },
        { from: 'Sales.Record.Open', to: 'Store.Record.Ready', declarationKind: 'state', kind: 'move', basis: 'declared', confidence: 1 },
        { from: 'Sales.RecordId', to: 'Store.RecordId', declarationKind: 'idType', kind: 'move', basis: 'declared', confidence: 1 },
    ]);
});

test('reports both split context claimants', async () => {
    const root = await prepare(
        { 'one.dt': 'context Old {}' },
        { 'one.dt': 'context Current renamed from Old {}', 'two.dt': 'context Current renamed from Old {}' },
    );
    const { report } = await check(root);
    expect(report.diagnostics.map(({ code, file, related }) => [code, file, related?.file])).toEqual([
        ['M056', 'one.dt', 'two.dt'],
        ['M056', 'two.dt', 'one.dt'],
    ]);
});

test('warns for carried clauses after a file move and removes only nonpersistent clauses', async () => {
    const source = `context A {
  value New renamed from /* keep */ Old
  persistent event NewEvent renamed from OldEvent
}
`;
    const root = await prepare({ 'old.dt': source }, { 'old.dt': source });
    await rename(join(root, 'old.dt'), join(root, 'new.dt'));
    const { code, report } = await check(root);
    expect(code).toBe(0);
    expect(report.diagnostics.map(({ code, severity, file }) => [code, severity, file])).toEqual([['M059', 'warning', 'new.dt']]);
    expect(report.renameTracking).toEqual({ correspondences: [], ambiguous: [] });
    expect((await run(root, 'fmt', '--base', 'HEAD', '--remove-stale-renames', '--check')).code).toBe(1);
    expect(await readFile(join(root, 'new.dt'), 'utf8')).toBe(source);
    expect((await run(root, 'fmt', '--base', 'HEAD', '--remove-stale-renames')).code).toBe(0);
    const formatted = await readFile(join(root, 'new.dt'), 'utf8');
    expect(formatted).toContain('value New /* keep */');
    expect(formatted).toContain('persistent event NewEvent renamed from OldEvent');
    expect((await check(root)).report.diagnostics).toEqual([]);
});

test('warns for a disappearing persistent event even when inferred, and locates deleted events in the base', async () => {
    const root = await prepare(
        {
            'domain.dt':
                'context A { id GId: UUID persistent event Gone { reason: String } persistent event Old aggregate G { id: GId command act() emits Old } }',
        },
        { 'domain.dt': 'context A { id GId: UUID persistent event New aggregate G { id: GId command act() emits New } }' },
    );
    const { code, report } = await check(root);
    expect(code).toBe(0);
    expect(report.diagnostics.filter((d) => d.code === 'M060')).toEqual([
        expect.objectContaining({
            message: expect.stringContaining('HEAD:A.Old'),
            file: 'domain.dt',
            related: expect.objectContaining({ file: 'HEAD:domain.dt' }),
        }),
        expect.objectContaining({ message: expect.stringContaining('HEAD:A.Gone'), file: 'HEAD:domain.dt' }),
    ]);
    expect(report.renameTracking?.correspondences).toEqual([
        { from: 'A.Old', to: 'A.New', declarationKind: 'event', kind: 'rename', basis: 'inferred', confidence: 1 },
    ]);
});

test.each([true, false])('omits comparison output when either model has syntax errors (base broken: %s)', async (baseBroken) => {
    const valid = 'context A { persistent event Old }';
    const invalid = 'context A { id }';
    const root = await prepare({ 'domain.dt': baseBroken ? invalid : valid }, { 'domain.dt': baseBroken ? valid : invalid });
    const { code, report } = await check(root);
    expect(code).toBe(2);
    expect(report).not.toHaveProperty('renameTracking');
    expect(report.diagnostics.some((d) => d.code === 'M060')).toBe(false);
});

test('normalizes references to declared pairs and holds inference anchors fixed for a scoring pass', async () => {
    const root = await prepare(
        {
            'domain.dt': `context A {
                id OldId: UUID
                value OldView { id: OldId name: String stringCode: String }
                value Anchor { item: OldView }
                function oldDependent(p: OldView): Bool { p.name == "x" }
            }`,
        },
        {
            'domain.dt': `context A {
                id NewId renamed from OldId: UUID
                value NewView { id: NewId name: String stringCode: String }
                value Anchor { item: NewView }
                function newDependent(p: NewView): Bool { p.name == "x" }
            }`,
        },
    );
    const { report } = await check(root);
    expect(report.renameTracking?.correspondences).toEqual([
        { from: 'A.OldId', to: 'A.NewId', declarationKind: 'idType', kind: 'rename', basis: 'declared', confidence: 1 },
        { from: 'A.OldView', to: 'A.NewView', declarationKind: 'valueObject', kind: 'rename', basis: 'inferred', confidence: 1 },
    ]);
    expect(report.renameTracking?.ambiguous).toMatchObject([{ from: 'A.oldDependent', candidates: [{ to: 'A.newDependent' }] }]);
});

test('reports a persistent event when the comparison deletes the final source file', async () => {
    const root = await prepare({ 'domain.dt': 'context A { persistent event Recorded }' }, {});
    const { report, code } = await check(root);
    expect(code).toBe(3);
    expect(report.summary).toMatchObject({ files: 0, errors: 0, warnings: 1 });
    expect(report.diagnostics).toMatchObject([{ code: 'M060', file: 'HEAD:domain.dt' }]);
});
