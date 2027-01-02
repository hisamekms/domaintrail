// The configuration through the CLI: what check and generate read from it and write (loading it:
// apps/dt/src/config/config.test.ts, the sections by their owners).
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { cliDeps, runCli } from '@domaintrail/dt';
import { findDomainFiles, workspaceDirs } from '@domaintrail/workspace';
import { sourceSelection } from '@domaintrail/analysis';

const dirs: string[] = [];
afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function project(files: Record<string, string>): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-cfg-'));
    dirs.push(dir);
    for (const [p, text] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(dir, p)), { recursive: true });
        await writeFile(path.join(dir, p), text);
    }
    return dir;
}

const MODEL = 'context S { id AId: UUID aggregate A { id: AId } }';

async function run(...args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(args, { out: (l) => out.push(l), err: (l) => err.push(l) }, cliDeps());
    return { code, out, err };
}

test('dt check configures M070 independently of the decision rule level', async () => {
    const dir = await project({
        's.dt': `context S {
            id JobId: UUID
            error NotReady
            aggregate Job {
                id: JobId
                state Open { note: String? }
                state Closed
                create command start(id: JobId) -> Open changes id = id
                command close() Open -> Closed requires ready { note != null } else NotReady
            }
        }`,
        'domaintrail.jsonc': '{ "rules": { "default": "off" } }',
    });
    const check = () => run('-r', dir, 'check');
    const enabled = await check();
    expect(enabled.code).toBe(0);
    expect(enabled.out.join('\n')).toContain('warning M070');

    const local = path.join(dir, 'domaintrail.local.jsonc');
    await writeFile(local, '{ "rules": { "M070": "off" } }');
    const disabled = await check();
    expect(disabled.code).toBe(0);
    expect(disabled.out.join('\n')).toContain('0 warning(s)');

    await writeFile(local, '{ "rules": { "M070": "error" } }');
    const invalid = await check();
    expect(invalid.code).toBe(3);
    expect(invalid.err.join('\n')).toContain("'rules.M070' must be one of warning, off");
});

describe('dt verify', () => {
    const notice = 'Warning: dt verify is deprecated and will be removed in a later version. dt check runs the same static checks.';

    test('is hidden from root help but documents the migration in its own help', async () => {
        const root = await run('--help');
        expect(root.code).toBe(0);
        expect(root.out.join('\n')).not.toMatch(/\bverify\b/);

        const verify = await run('verify', '--help');
        expect(verify.code).toBe(0);
        expect(verify.err).toEqual([]);
        const help = verify.out.join('\n');
        expect(help).toContain('Deprecated');
        expect(help).toMatch(/Outcome\s+dt verify\s+dt check/);
        expect(help).toMatch(/Success\s+0\s+0/);
        expect(help).toMatch(/Static error\s+1\s+2/);
        expect(help).toMatch(/Syntax error \(SYNTAX\)\s+3\s+2/);
        expect(help).toMatch(/No sources\s+1\s+3/);
    });

    test.each([
        ['success', MODEL, 0, 0],
        ['static error', 'context S { value V { field: Missing } }', 1, 2],
        ['syntax error', 'context S {', 3, 2],
        ['no sources', undefined, 1, 3],
    ] as const)('keeps its exit code for %s and prints one notice on stderr', async (_outcome, source, verifyCode, checkCode) => {
        const dir = await project(source === undefined ? {} : { 's.dt': source });
        const verify = await run('-r', dir, 'verify');
        expect(verify.code).toBe(verifyCode);
        expect(verify.err.filter((line) => line.includes('deprecated'))).toEqual([notice]);
        expect(verify.out.join('\n')).not.toContain('TLA+');
        expect(verify.err.join('\n')).not.toContain('TLA+');
        expect((await run('-r', dir, 'check')).code).toBe(checkCode);
    });

    test('uses -c to select sources relative to the explicit config even with a different -r', async () => {
        const root = await project({});
        const dir = await project({
            'custom.jsonc': '{ "sources": ["model/*.dt"] }',
            'model/s.dt': MODEL,
            'ignored.dt': 'context Broken {',
        });
        expect(await run('-r', root, '-c', path.join(dir, 'custom.jsonc'), 'verify')).toEqual({
            code: 0,
            out: ['1 file(s) checked: 0 error(s), 0 warning(s).'],
            err: [notice],
        });
    });
});

describe('CLI with a config', () => {
    test('rule levels select scenario generation per context', async () => {
        const fixtures = new URL('../contexts/modeling/src/domain/rules/fixtures/', import.meta.url);
        const rules = await readFile(new URL('x4-rules.dt', fixtures), 'utf8');
        const dir = await project({
            'aggregates.dt': await readFile(new URL('trial-aggregates.dt', fixtures), 'utf8'),
            'rules.dt': rules,
        });
        const config = path.join(dir, 'domaintrail.jsonc');
        const generated = path.join(dir, 'generated/domain');
        const tests = path.join(generated, 'tests');
        const generate = () => run('-r', dir, 'generate', 'ts');
        const verify = () => run('-r', dir, 'verify');
        const scenarios = (context: string) => readFile(path.join(tests, `${context}.ts`), 'utf8');

        const checked = await run('-r', dir, 'check', '--explain');
        expect(checked.code).toBe(0);
        expect(checked.out.some((line) => line.startsWith('rule Dispatch.CancelOrDispatch'))).toBe(true);
        expect((await generate()).code).toBe(0);
        expect(await readdir(generated)).not.toContain('tests');
        expect(await readdir(generated)).not.toContain('Ordering.dependencies.ts');

        await writeFile(config, JSON.stringify({ rules: { default: 'tests', contexts: { Dispatch: 'tests', Stock: 'off', Ordering: 'questions' } } }));
        expect((await generate()).code).toBe(0);
        expect(await scenarios('Billing')).toContain('export function scenarios(');
        expect(await scenarios('Dispatch')).toContain('export function scenarios(');
        expect(await scenarios('Stock')).not.toContain('export function scenarios(');
        expect(await readdir(generated)).toContain('Stock.rules.ts');
        const withLevel = await run('-r', dir, 'check', '--explain');
        expect(withLevel.code).toBe(0);
        expect(withLevel.out.filter((line) => line.startsWith('rule '))).toEqual(checked.out.filter((line) => line.startsWith('rule ')));

        await writeFile(config, JSON.stringify({ rules: { default: 'verify' } }));
        for (const result of [await run('-r', dir, 'check'), await generate(), await verify()]) {
            expect(result.code).toBe(3);
            expect(result.err.join('\n')).toContain("'rules.default': the 'verify' rule level is not available; use 'tests'");
        }

        await writeFile(config, JSON.stringify({ rules: { contexts: { Billing: 'tests' } }, generate: { ts: { tests: { runner: 'bun' } } } }));
        expect((await generate()).code).toBe(0);
        expect(await scenarios('Dispatch')).not.toContain('export function scenarios(');
        expect(await scenarios('Billing')).toContain('export function scenarios(');
        expect(await readdir(tests)).toContain('_register.ts');

        await writeFile(config, JSON.stringify({ rules: { default: 'off', dependencies: true } }));
        const off = await run('-r', dir, 'check', '--explain');
        expect(off.code).toBe(0);
        expect(off.out).toContain('decisions: 0 open, 0 reported, 0 answered (0 stated).');
        expect(off.err).toEqual([expect.stringContaining('level off')]);
        expect((await generate()).code).toBe(0);
        expect(await readdir(generated)).not.toContain('tests');
        expect(await readFile(path.join(generated, 'Ordering.dependencies.ts'), 'utf8')).toContain('export const PurchaseOrderCancelDependencies');
        expect((await verify()).code).toBe(0);

        await writeFile(config, JSON.stringify({ rules: { default: 'off' } }));
        expect((await generate()).code).toBe(0);
        expect(await readdir(generated)).not.toContain('Ordering.dependencies.ts');

        await writeFile(path.join(dir, 'rules.dt'), rules.replace('Ordering.PurchaseOrder', 'Ordering.Missing'));
        expect((await run('-r', dir, 'check')).code).toBe(2);
        expect((await verify()).code).toBe(1);
        await writeFile(config, JSON.stringify({ rules: { default: 'invalid' } }));
        expect((await verify()).code).toBe(3);
    });

    test('generate compares domain exports even when the contract directory has a custom name', async () => {
        const dir = await project({
            'domaintrail.json': '{ "generate": { "ts": { "out": "gen", "tests": { "out": "contract" } } } }',
            's.dt': MODEL,
            't.dt': 'context T { enum Colour { Red } }',
        });
        const generate = (...args: string[]) => run('-r', dir, 'generate', 'ts', ...args);
        const exportLines = (result: Awaited<ReturnType<typeof run>>) => result.out.filter((line) => line.startsWith('Exports ('));
        const first = await generate();
        expect(first.code).toBe(0);
        expect(await readdir(path.join(dir, 'contract'))).toContain('S.ts');
        expect(exportLines(first)).toEqual([]);
        const unchanged = await generate();
        expect(unchanged.code).toBe(0);
        expect(exportLines(unchanged)).toEqual([]);

        const renamed = 'context S { id AId: UUID aggregate B { id: AId } }';
        await writeFile(path.join(dir, 's.dt'), renamed);
        const second = await generate();
        expect(second.code).toBe(0);
        expect(exportLines(second)).toEqual([expect.stringMatching(/^Exports \(S\): \+ B, .*; − A, /)]);

        await writeFile(path.join(dir, 's.dt'), MODEL);
        const json = await generate('--format', 'json');
        expect(json.code).toBe(0);
        expect(JSON.parse(json.out.join('\n')).exports).toEqual([
            { context: 'S', added: expect.arrayContaining(['A']), removed: expect.arrayContaining(['B']) },
        ]);

        // A fresh state directory may still have the old generated files on disk.
        await rm(path.join(workspaceDirs(dir).state, 'generated.json'));
        await writeFile(path.join(dir, 's.dt'), renamed);
        const fresh = await generate('--format', 'json');
        expect(fresh.code).toBe(0);
        expect(JSON.parse(fresh.out.join('\n'))).not.toHaveProperty('exports');
    });

    test('generate counts omitted additions and removals separately after 20 names', async () => {
        const names = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix}${String(i).padStart(2, '0')}`);
        const model = (exports: string[]) => `context S { ${exports.map((name) => `enum ${name} { Value }`).join(' ')} }`;
        const removed = names('Old', 3);
        const added = names('New', 32);
        const dir = await project({ 's.dt': model(removed) });
        expect((await run('-r', dir, 'generate', 'ts')).code).toBe(0);
        await writeFile(path.join(dir, 's.dt'), model(added));
        const next = await run('-r', dir, 'generate', 'ts');
        expect(next.code).toBe(0);
        const shown = added.slice(0, 10).flatMap((name) => [name, `${name}Values`]);
        // Each enum contributes its type, value list and guard. The guards sort after the types and lists.
        expect(next.out).toContain(`Exports (S): + ${shown.join(', ')}; … 76 more added, 9 more removed.`);
    });

    test('a config two levels below the root blocks implicit generation and warns with an explicit root', async () => {
        const dir = await project({ 'proj/packages/a/domaintrail.jsonc': '{}', 'proj/model/s.dt': MODEL });
        const cwd = process.cwd();
        const message = (root: string, command: string) =>
            `Config not found; try \`dt -r ${root} ${command}\`, or create domaintrail.jsonc here to use the defaults at this root.`;
        process.chdir(path.join(dir, 'proj'));
        try {
            expect(await run('generate', 'ts')).toEqual({ code: 3, out: [], err: [message('packages/a', 'generate ts')] });
            expect((await readdir('.')).sort()).toEqual(['model', 'packages']);

            expect(await run('check')).toMatchObject({ code: 0, err: [`Warning: ${message('packages/a', 'check')}`] });
            expect(await run('-r', '.', 'generate', 'ts')).toMatchObject({ code: 0, err: [`Warning: ${message('packages/a', 'generate ts')}`] });
            expect(await readdir('generated/domain')).toContain('S.ts');

            process.chdir(dir);
            expect(await run('--root', 'proj', 'generate', 'ts')).toMatchObject({
                code: 0,
                err: [`Warning: ${message('proj/packages/a', 'generate ts')}`],
            });
            process.chdir(path.join(dir, 'proj/packages/a'));
            expect(await run('-r', '../..', 'generate', 'ts')).toMatchObject({ code: 0, err: [`Warning: ${message('.', 'generate ts')}`] });
            process.chdir(dir);

            await writeFile('proj/packages/a/s.dt', MODEL);
            expect(await run('-r', 'proj/packages/a', 'generate', 'ts')).toMatchObject({ code: 0, err: [] });
            await rm('proj/packages/a/s.dt');

            process.chdir(path.join(dir, 'proj'));
            await writeFile('domaintrail.jsonc', '{}');
            expect(await run('generate', 'ts')).toMatchObject({ code: 0, err: [] });
        } finally {
            process.chdir(cwd);
        }
    });

    test('config scanning skips ignored directories and paths deeper than two levels', async () => {
        const dir = await project({
            'model/s.dt': MODEL,
            'node_modules/domaintrail.jsonc': '{}',
            '.git/domaintrail.jsonc': '{}',
            'generated/domaintrail.jsonc': '{}',
            'packages/a/deeper/domaintrail.json': '{}',
        });
        const cwd = process.cwd();
        process.chdir(dir);
        try {
            expect(await run('check')).toMatchObject({ code: 0, err: [] });
            expect(await run('generate', 'ts')).toMatchObject({ code: 0, err: [] });
            expect((await readdir('generated/domain')).sort()).toEqual(['S.ts', '_runtime.ts', 'index.ts']);
        } finally {
            process.chdir(cwd);
        }
    });

    test('check and generate use sources and generate.ts.out from the config found in a parent', async () => {
        const dir = await project({
            'domaintrail.jsonc': '{ // model lives in domain/\n "sources": ["domain/**/*.dt"], "generate": { "ts": { "out": "src/generated" } } }',
            'domain/s.dt': MODEL,
            'scratch/broken.dt': 'context {',
            'app/readme.txt': '',
        });
        const check = await run('-r', path.join(dir, 'app'), 'check');
        expect(check.code).toBe(0);
        expect(check.out).toEqual(['1 file(s) checked: 0 error(s), 0 warning(s).', 'decisions: 0 open, 0 reported, 0 answered (0 stated).']);

        const gen = await run('-r', path.join(dir, 'app'), 'generate', 'ts');
        expect(gen.code).toBe(0);
        expect((await readdir(path.join(dir, 'src', 'generated'))).sort()).toEqual(['S.ts', '_runtime.ts', 'index.ts']);
    });

    test('--out overrides the config; --config picks a file explicitly', async () => {
        const dir = await project({
            'conf/custom.json': '{ "sources": ["../model/*.dt"] }',
            'domaintrail.json': '{ "sources": ["model/*.dt"], "generate": { "ts": { "out": "gen-a" } } }',
            'model/s.dt': MODEL,
        });
        const gen = await run('-r', dir, 'generate', 'ts', '--out', 'gen-b');
        expect(gen.code).toBe(0);
        expect(await readdir(dir)).toContain('gen-b');
        expect(await readdir(dir)).not.toContain('gen-a');

        const explicit = await run('--config', path.join(dir, 'conf', 'custom.json'), 'check');
        expect(explicit.code).toBe(3);
        expect(explicit.err[0]).toContain("'sources' must stay inside the directory of the config file: '../model/*.dt'");
        const missing = await run('--config', path.join(dir, 'nope.json'), 'check');
        expect(missing).toMatchObject({ code: 3, err: [`Config file not found: ${path.join(dir, 'nope.json')}`] });
    });

    test('generation never deletes or overwrites hand-written files in the output directory', async () => {
        const dir = await project({
            'domaintrail.json': '{ "generate": { "ts": { "out": "src" } } }',
            's.dt': MODEL,
            'src/app.ts': 'export const handWritten = 1;\n',
        });
        expect((await run('-r', dir, 'generate', 'ts')).code).toBe(0);
        expect((await run('-r', dir, 'generate', 'ts')).code).toBe(0); // regenerating replaces only generated files
        expect((await readdir(path.join(dir, 'src'))).sort()).toEqual(['S.ts', '_runtime.ts', 'app.ts', 'index.ts']);

        await writeFile(path.join(dir, 'src', 'index.ts'), 'export * from "./app";\n');
        const r = await run('-r', dir, 'generate', 'ts');
        expect(r.code).toBe(3);
        expect(r.err.at(-1)).toContain('index.ts');
        expect(r.err.at(-1)).toContain('not generated by domaintrail');
        expect(await Bun.file(path.join(dir, 'src', 'index.ts')).text()).toBe('export * from "./app";\n');
    });

    test('an invalid config is reported with exit code 3', async () => {
        const dir = await project({ 'domaintrail.json': '{ "sourcez": [] }' });
        const r = await run('-r', dir, 'check');
        expect(r.code).toBe(3);
        expect(r.err[0]).toBe(`${path.join(dir, 'domaintrail.json')}: unknown key 'sourcez'`);
    });
});

describe('output directories per context', () => {
    const SPLIT_MODEL = {
        'c.dt': 'shared context C { value V { n: Int } }',
        's.dt': 'context S { id AId: UUID aggregate A { id: AId v: V } }',
    };
    const config = (ts: object) => JSON.stringify({ generate: { ts } });
    const ls = (dir: string) => readdir(dir).then((names) => names.sort());

    test('listed contexts go to their own directory, the others to out; --out replaces only out', async () => {
        const dir = await project({ 'domaintrail.json': config({ out: 'gen', contexts: { C: { out: 'shared/gen' } } }), ...SPLIT_MODEL });
        const r = await run('-r', dir, 'generate', 'ts');
        expect(r.code).toBe(0);
        expect(await ls(path.join(dir, 'gen'))).toEqual(['S.ts', '_runtime.ts', 'index.ts']);
        expect(await ls(path.join(dir, 'shared', 'gen'))).toEqual(['C.ts', '_runtime.ts', 'index.ts']);
        expect(await Bun.file(path.join(dir, 'gen', 'S.ts')).text()).toContain(`import type * as C from '../shared/gen/C.js';`);

        expect((await run('-r', dir, 'generate', 'ts', '--out', 'other')).code).toBe(0);
        expect(await ls(path.join(dir, 'other'))).toEqual(['S.ts', '_runtime.ts', 'index.ts']);
        expect(await ls(path.join(dir, 'shared', 'gen'))).toEqual(['C.ts', '_runtime.ts', 'index.ts']);
    });

    test('generate.ts.tests writes the contract tests, by default into tests below out (or --out), importing every directory', async () => {
        const dir = await project({ 'domaintrail.json': config({ out: 'gen', contexts: { C: { out: 'shared/gen' } }, tests: {} }), ...SPLIT_MODEL });
        expect((await run('-r', dir, 'generate', 'ts')).code).toBe(0);
        expect(await ls(path.join(dir, 'gen', 'tests'))).toEqual(['C.ts', 'S.ts', '_inputs.ts', 'index.ts']);
        expect(await Bun.file(path.join(dir, 'gen', 'tests', '_inputs.ts')).text()).toContain(`from '../../shared/gen/C.js';`);
        expect((await run('-r', dir, 'generate', 'ts', '--out', 'other')).code).toBe(0);
        expect(await ls(path.join(dir, 'other', 'tests'))).toEqual(['C.ts', 'S.ts', '_inputs.ts', 'index.ts']);
        expect(await ls(path.join(dir, 'gen'))).toEqual([]); // the earlier run's files are removed

        await writeFile(path.join(dir, 'domaintrail.json'), config({ out: 'gen', tests: { out: 'spec/contract', runner: 'vitest' } }));
        expect((await run('-r', dir, 'generate', 'ts')).code).toBe(0);
        expect(await ls(path.join(dir, 'spec', 'contract'))).toEqual(['C.ts', 'S.ts', '_inputs.ts', '_register.ts', 'index.ts']);
        expect(await Bun.file(path.join(dir, 'spec', 'contract', '_register.ts')).text()).toContain(`import { describe, test } from 'vitest';`);
        expect(await Bun.file(path.join(dir, 'spec', 'contract', '_inputs.ts')).text()).toContain(`from '../../gen/S.js';`);
    });

    test('generate.ts.tests removes the tests/_testing.ts an earlier version wrote, and keeps a hand-written one', async () => {
        const earlier = '// Generated by domaintrail. DO NOT EDIT — change the .dt sources and run `dt generate ts`.\n\nexport {};\n';
        const dir = await project({ 'domaintrail.json': config({ out: 'gen', tests: {} }), 'gen/tests/_testing.ts': earlier, ...SPLIT_MODEL });
        expect((await run('-r', dir, 'generate', 'ts')).code).toBe(0);
        expect(await ls(path.join(dir, 'gen', 'tests'))).toEqual(['C.ts', 'S.ts', '_inputs.ts', 'index.ts']);
        expect(await Bun.file(path.join(dir, 'gen', 'tests', 'S.ts')).text()).toContain(`import * as testing from 'domaintrail/testing';`);

        await writeFile(path.join(dir, 'gen', 'tests', '_testing.ts'), 'export const mine = 1;\n');
        expect((await run('-r', dir, 'generate', 'ts')).code).toBe(0);
        expect(await Bun.file(path.join(dir, 'gen', 'tests', '_testing.ts')).text()).toBe('export const mine = 1;\n');
    });

    test('a context with a module is imported by it from other directories; its tests go into its package', async () => {
        const dir = await project({
            'domaintrail.json': config({ out: 'gen', contexts: { C: { out: 'shared/gen', module: '@acme/shared' } }, tests: {} }),
            ...SPLIT_MODEL,
        });
        expect((await run('-r', dir, 'generate', 'ts')).code).toBe(0);
        expect(await Bun.file(path.join(dir, 'gen', 'S.ts')).text()).toContain(`import type * as C from '@acme/shared';`);
        expect(await ls(path.join(dir, 'gen', 'tests'))).toEqual(['S.ts', '_inputs.ts', 'index.ts']);
        expect(await ls(path.join(dir, 'shared', 'gen', 'tests'))).toEqual(['C.ts', '_inputs.ts', 'index.ts']);
        expect(await Bun.file(path.join(dir, 'gen', 'tests', '_inputs.ts')).text()).toContain(`from '@acme/shared/tests';`);
        expect(await Bun.file(path.join(dir, 'shared', 'gen', 'tests', '_inputs.ts')).text()).toContain(`from '../C.js';`);

        await writeFile(path.join(dir, 'domaintrail.json'), config({ contexts: { C: { module: '@acme/shared' } } }));
        const r = await run('-r', dir, 'generate', 'ts');
        expect(r.code).toBe(3);
        expect(r.err.at(-1)).toContain("'generate.ts.contexts.C.module' needs 'generate.ts.contexts.C.out'");
    });

    test('a context name the model does not have is a config error (exit 3) and nothing is written', async () => {
        const dir = await project({ 'domaintrail.json': config({ contexts: { Nope: { out: 'x' } } }), ...SPLIT_MODEL });
        const r = await run('-r', dir, 'generate', 'ts');
        expect(r.code).toBe(3);
        expect(r.err.at(-1)).toBe(
            `${path.join(dir, 'domaintrail.json')}: 'generate.ts.contexts' names 'Nope', which is not a context of the model (contexts: C, S).`,
        );
        expect(await ls(dir)).toEqual(['c.dt', 'domaintrail.json', 's.dt']);
    });

    test('generate.ts.tests.types: a type the model does not have is a config error, one that is not recursive a warning', async () => {
        const recursive = { 'r.dt': 'context R { value Tree { children: Tree[0..*] } }' };
        const types = (t: object) => config({ out: 'gen', tests: { maxRecursionDepth: 3, types: t } });
        const dir = await project({ 'domaintrail.json': types({ 'R.Nope': { maxRecursionDepth: 2 } }), ...recursive });
        const r = await run('-r', dir, 'generate', 'ts');
        expect(r.code).toBe(3);
        expect(r.err.at(-1)).toBe(`${path.join(dir, 'domaintrail.json')}: 'generate.ts.tests.types' names 'R.Nope', which is not a type of the model.`);

        await writeFile(path.join(dir, 'domaintrail.json'), types({ 'R.Tree': { maxRecursionDepth: 2 } }));
        const ok = await run('-r', dir, 'generate', 'ts');
        expect(ok).toMatchObject({ code: 0, err: [] });
        expect(await Bun.file(path.join(dir, 'gen', 'tests', '_inputs.ts')).text()).toContain(`testing.recursive<{ Tree: R.Tree }>('R.Tree', 2,`);

        await writeFile(path.join(dir, 'r.dt'), 'context R { value Tree { size: Int } }');
        const warned = await run('-r', dir, 'generate', 'ts');
        expect(warned.code).toBe(0);
        expect(warned.err).toContain("Warning: 'generate.ts.tests.types' names 'R.Tree', which is not a recursive type: its 'maxRecursionDepth' is not used.");
    });

    test('files of earlier runs that are no longer generated are removed; hand-written files stay', async () => {
        const dir = await project({ 'domaintrail.json': config({ out: 'gen', contexts: { C: { out: 'shared/gen' } } }), ...SPLIT_MODEL });
        expect((await run('-r', dir, 'generate', 'ts')).code).toBe(0);
        const manifest = JSON.parse(await Bun.file(path.join(workspaceDirs(dir).state, 'generated.json')).text());
        expect(manifest).toEqual({
            version: 1,
            files: ['gen/S.ts', 'gen/_runtime.ts', 'gen/index.ts', 'shared/gen/C.ts', 'shared/gen/_runtime.ts', 'shared/gen/index.ts'],
        });

        // C moves back to out: its old directory is emptied and removed
        await writeFile(path.join(dir, 'domaintrail.json'), config({ out: 'gen' }));
        expect((await run('-r', dir, 'generate', 'ts')).code).toBe(0);
        expect(await ls(path.join(dir, 'gen'))).toEqual(['C.ts', 'S.ts', '_runtime.ts', 'index.ts']);
        expect(await ls(path.join(dir, 'shared'))).toEqual([]);

        // out moves; a hand-written file in the old directory keeps it alive, an edited generated file is not deleted
        await writeFile(path.join(dir, 'gen', 'app.ts'), 'export const handWritten = 1;\n');
        await writeFile(path.join(dir, 'gen', 'C.ts'), 'export const edited = 1;\n');
        await writeFile(path.join(dir, 'domaintrail.json'), config({ out: 'src/gen' }));
        expect((await run('-r', dir, 'generate', 'ts')).code).toBe(0);
        expect(await ls(path.join(dir, 'gen'))).toEqual(['C.ts', 'app.ts']);
        expect(await ls(path.join(dir, 'src', 'gen'))).toEqual(['C.ts', 'S.ts', '_runtime.ts', 'index.ts']);

        // a removed context
        await rm(path.join(dir, 'c.dt'));
        await writeFile(path.join(dir, 's.dt'), MODEL);
        expect((await run('-r', dir, 'generate', 'ts')).code).toBe(0);
        expect(await ls(path.join(dir, 'src', 'gen'))).toEqual(['S.ts', '_runtime.ts', 'index.ts']);
    });
});

describe('generated output safety', () => {
    test('generate refuses symlinks in the output (dangling ones included) and symlinked output directories', async () => {
        const { symlink } = await import('node:fs/promises');
        const { existsSync } = await import('node:fs');
        const outside = await project({ 'keep.txt': 'keep' });
        const dir = await project({ 'domaintrail.json': '{ "generate": { "ts": { "out": "gen" } } }', 's.dt': MODEL });
        await mkdir(path.join(dir, 'gen'));
        await symlink(path.join(outside, 'created-by-attack.ts'), path.join(dir, 'gen', 'index.ts'));
        const r = await run('-r', dir, 'generate', 'ts');
        expect(r.code).toBe(3);
        expect(r.err.at(-1)).toContain('index.ts');
        expect(existsSync(path.join(outside, 'created-by-attack.ts'))).toBe(false);

        const dir2 = await project({ 'domaintrail.json': '{ "generate": { "ts": { "out": "gen" } } }', 's.dt': MODEL });
        await symlink(outside, path.join(dir2, 'gen'));
        const r2 = await run('-r', dir2, 'generate', 'ts');
        expect(r2.code).toBe(3);
        expect(r2.err.at(-1)).toContain('is a symlink');
        expect((await readdir(outside)).sort()).toEqual(['keep.txt']);

        // --out is checked the same way
        const dir3 = await project({ 's.dt': MODEL });
        await symlink(outside, path.join(dir3, 'linked'));
        const r3 = await run('-r', dir3, 'generate', 'ts', '--out', 'linked/gen');
        expect(r3.code).toBe(3);
        expect(r3.err.at(-1)).toContain('is a symlink');
        expect((await readdir(outside)).sort()).toEqual(['keep.txt']);

        // so is a directory the generator chooses: the contract tests of a context with a module, in <its out>/tests
        const dir4 = await project({
            'domaintrail.json': JSON.stringify({ generate: { ts: { out: 'gen', contexts: { S: { out: 'pkg/gen', module: '@acme/s' } }, tests: {} } } }),
            's.dt': MODEL,
        });
        await mkdir(path.join(dir4, 'pkg', 'gen'), { recursive: true });
        await symlink(outside, path.join(dir4, 'pkg', 'gen', 'tests'));
        const r4 = await run('-r', dir4, 'generate', 'ts');
        expect(r4.code).toBe(3);
        expect(r4.err.at(-1)).toContain('is a symlink');
        expect((await readdir(outside)).sort()).toEqual(['keep.txt']);
        expect(await readdir(path.join(dir4, 'pkg', 'gen'))).toEqual(['tests']);
    });

    test('--out outside the root is a config error (exit 3) and nothing is written', async () => {
        const parent = await project({});
        const dir = path.join(parent, 'a', 'b');
        await mkdir(dir, { recursive: true });
        await writeFile(path.join(dir, 's.dt'), MODEL);
        for (const out of ['../..', '../x', path.join(parent, 'abs')]) {
            const r = await run('-r', dir, 'generate', 'ts', '--out', out);
            expect(r.code).toBe(3);
            expect(r.err.at(-1)).toBe(`--out must stay inside ${dir} (the directory of the config file, else the root): '${out}'`);
        }
        expect((await readdir(parent)).sort()).toEqual(['a']);
        expect(await readdir(path.join(parent, 'a'))).toEqual(['b']);
        expect(await readdir(dir)).toEqual(['s.dt']);
    });

    test.skipIf(process.platform === 'win32')(
        'generated.json is private to the user, in the state directory: 0600 in a directory of 0700; an older one in .domaintrail/ is not moved',
        async () => {
            const { chmod, lstat } = await import('node:fs/promises');
            const dir = await project({ 's.dt': MODEL });
            // what an older version left: its manifest is not moved (it says what a run deletes), so a file it names that
            // this run no longer writes stays
            await mkdir(path.join(dir, '.domaintrail'));
            await chmod(path.join(dir, '.domaintrail'), 0o755);
            await mkdir(path.join(dir, 'old'));
            await writeFile(path.join(dir, 'old', 'S.ts'), '// Generated by domaintrail.\nexport {};\n');
            await writeFile(path.join(dir, '.domaintrail', 'generated.json'), JSON.stringify({ version: 1, files: ['old/S.ts'] }), { mode: 0o644 });
            expect((await run('-r', dir, 'generate', 'ts')).code).toBe(0);
            const { state } = workspaceDirs(dir);
            expect(await lstat(path.join(dir, '.domaintrail')).catch(() => 'gone')).toBe('gone');
            expect(await lstat(path.join(dir, 'old', 'S.ts')).catch(() => 'gone')).not.toBe('gone');
            expect((await lstat(state)).mode & 0o777).toBe(0o700);
            expect((await lstat(path.join(state, 'generated.json'))).mode & 0o777).toBe(0o600);
            expect((await readdir(dir)).sort()).toEqual(['generated', 'old', 's.dt']);
            expect(JSON.parse(await readFile(path.join(state, 'generated.json'), 'utf8')).files).toEqual([
                'generated/domain/S.ts',
                'generated/domain/_runtime.ts',
                'generated/domain/index.ts',
            ]);
        },
    );

    test('generated.json entries outside the root or through a symlink are never deleted', async () => {
        const { symlink } = await import('node:fs/promises');
        const { existsSync } = await import('node:fs');
        const marked = '// Generated by domaintrail.\nexport {};\n';
        const outside = await project({ 'victim/gen/S.ts': marked, 'victim/abs.ts': marked, 'linked/S.ts': marked });
        const dir = await project({ 's.dt': MODEL });
        await symlink(path.join(outside, 'linked'), path.join(dir, 'link'));
        const rel = path
            .relative(dir, path.join(outside, 'victim', 'gen', 'S.ts'))
            .split(path.sep)
            .join('/');
        const files = [rel, path.join(outside, 'victim', 'abs.ts'), 'link/S.ts', `generated/domain/../../${rel}`];
        const { state } = workspaceDirs(dir);
        await mkdir(state, { recursive: true });
        await writeFile(path.join(state, 'generated.json'), JSON.stringify({ version: 1, files }));
        expect((await run('-r', dir, 'generate', 'ts')).code).toBe(0);
        expect(existsSync(path.join(outside, 'victim', 'gen', 'S.ts'))).toBe(true);
        expect(existsSync(path.join(outside, 'victim', 'abs.ts'))).toBe(true);
        expect(existsSync(path.join(outside, 'linked', 'S.ts'))).toBe(true);
        const manifest = JSON.parse(await Bun.file(path.join(state, 'generated.json')).text());
        expect(manifest.files).toEqual(['generated/domain/S.ts', 'generated/domain/_runtime.ts', 'generated/domain/index.ts']);
    });
});

describe('.gitignore', () => {
    const OTHER = 'context T { id BId: UUID aggregate B { id: BId } }';
    test('an ignored directory holding a copy of the model is not loaded (a grammar cloned by an editor extension)', async () => {
        const dir = await project({
            'examples/shop/s.dt': MODEL,
            'editors/zed/.gitignore': '/target/\n/grammars/\n*.wasm\n',
            'editors/zed/grammars/domaintrail/examples/shop/s.dt': MODEL,
        });
        expect(await findDomainFiles(dir, sourceSelection())).toEqual(['examples/shop/s.dt']);
        expect(await run('-r', dir, 'check')).toMatchObject({
            code: 0,
            out: ['1 file(s) checked: 0 error(s), 0 warning(s).', 'decisions: 0 open, 0 reported, 0 answered (0 stated).'],
        });
    });

    test('"respectGitignore": false loads the ignored files too; explicit files are formatted whatever .gitignore says', async () => {
        const dir = await project({ '.gitignore': 'copy/\n', 's.dt': MODEL, 'copy/s.dt': MODEL, 't.dt': OTHER });
        expect(await findDomainFiles(dir, sourceSelection(undefined, false))).toEqual(['copy/s.dt', 's.dt', 't.dt']);
        expect((await run('-r', dir, 'check')).code).toBe(0);
        await writeFile(path.join(dir, 'domaintrail.jsonc'), '{ "respectGitignore": false }');
        const off = await run('-r', dir, 'check', '--format', 'json');
        expect(JSON.parse(off.out.join('\n')).summary.files).toBe(3);
        expect(off.code).toBe(2);

        await writeFile(path.join(dir, 'copy', 's.dt'), 'context S {\nid AId: UUID }\n');
        const cwd = process.cwd();
        process.chdir(dir);
        try {
            expect((await run('fmt', '--check', path.join('copy', 's.dt'))).out).toEqual([path.join('copy', 's.dt')]);
        } finally {
            process.chdir(cwd);
        }
    });
});

describe('CLI with a local override (domaintrail.local.jsonc)', () => {
    test('check reads the merged configuration; a local file alone is the configuration', async () => {
        const dir = await project({
            'domaintrail.jsonc': '{ "sources": ["domain/**/*.dt"] }',
            'domaintrail.local.jsonc': '{ "sources": ["mine/**/*.dt"] }',
            'domain/s.dt': MODEL,
            'mine/broken.dt': 'context {',
        });
        const merged = await run('-r', dir, 'check');
        expect(merged.code).toBe(2);
        expect(merged.err.join('\n')).toContain('broken.dt');
        await rm(path.join(dir, 'domaintrail.jsonc'));
        await writeFile(path.join(dir, 'domaintrail.local.jsonc'), '{ "sources": ["domain/**/*.dt"] }');
        expect((await run('-r', dir, 'check')).out).toEqual([
            '1 file(s) checked: 0 error(s), 0 warning(s).',
            'decisions: 0 open, 0 reported, 0 answered (0 stated).',
        ]);
        await writeFile(path.join(dir, 'domaintrail.local.jsonc'), '{ "nope": 1 }');
        const bad = await run('-r', dir, 'check');
        expect(bad.code).toBe(3);
        expect(bad.err.join('\n')).toContain(`${path.join(dir, 'domaintrail.local.jsonc')}: unknown key 'nope'`);
    });

    test('-c <name>.<ext> merges <name>.local.<ext> beside it', async () => {
        const dir = await project({
            'conf/team.jsonc': '{ "sources": ["domain/**/*.dt"] }',
            'conf/team.local.jsonc': '{ "sources": ["none/**/*.dt"] }',
            'conf/domain/s.dt': MODEL,
        });
        const r = await run('-c', path.join(dir, 'conf', 'team.jsonc'), 'check');
        expect(r.err.join('\n')).toContain('No .dt or .dtes files found');
    });

    test('the startup lines name both files, and warn when git would commit the local file', async () => {
        const dir = await project({ 'domaintrail.jsonc': '{}', 'domaintrail.local.jsonc': '{}' });
        const git = (...args: string[]): void => {
            execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: dir, stdio: 'ignore' });
        };
        git('init', '-q');
        const rel = (f: string): string => path.relative(process.cwd(), path.join(dir, f));
        const local = rel('domaintrail.local.jsonc');
        // the agent prints them before pairing (which fails here: no server runs)
        const unignored = await run('-r', dir, 'agent', '--code', 'x');
        expect(unignored.code).toBe(1);
        expect(unignored.out[0]).toBe(`Config: ${rel('domaintrail.jsonc')} + ${local}`);
        expect(unignored.err[0]).toBe(
            `Warning: ${local} is not ignored by git, and it is your own: add this line to ${rel('.gitignore')}: domaintrail.local.jsonc`,
        );
        await writeFile(path.join(dir, '.gitignore'), 'domaintrail.local.jsonc\n');
        expect((await run('-r', dir, 'agent', '--code', 'x')).err.join('\n')).not.toContain('Warning');
        git('add', '-f', 'domaintrail.local.jsonc');
        expect((await run('-r', dir, 'agent', '--code', 'x')).err[0]).toBe(
            `Warning: ${local} is tracked by git, and it is your own: \`git rm --cached domaintrail.local.jsonc\`, then add this line to ${rel('.gitignore')}: domaintrail.local.jsonc`,
        );
    });
});

describe('CLI with paths the AI reads outside the workspace (agent.read.paths)', () => {
    test('the startup lines say what each role reads there; a path inside the workspace is an error of the file declaring it', async () => {
        const base = await project({ 'ws/domaintrail.jsonc': '{ "agent": { "run": { "model": "sonnet" } } }' });
        const ws = path.join(base, 'ws');
        const local = path.join(ws, 'domaintrail.local.jsonc');
        await writeFile(
            local,
            '{ "agent": { "read": { "paths": ["../specs"] }, "run": { "read": { "paths": ["../tools.md"] } }, "answer": { "read": { "paths": ["~/nowhere-domaintrail"] } } } }',
        );
        const both = await run('-r', ws, 'agent', '--code', 'x', '--yes');
        expect(both.out.filter((l) => l.startsWith('AI '))).toEqual([
            `AI answers read outside the workspace: ${path.join(base, 'specs')}, ~/nowhere-domaintrail`,
            `AI runs read (never write) outside the workspace: ${path.join(base, 'specs')}, ${path.join(base, 'tools.md')}`,
        ]);
        const runs = await run('-r', ws, 'agent', '--code', 'x', '--yes', '--role', 'run');
        expect(runs.out.filter((l) => l.startsWith('AI '))).toEqual([
            `AI runs read (never write) outside the workspace: ${path.join(base, 'specs')}, ${path.join(base, 'tools.md')}`,
        ]);
        // a role with nothing outside
        await writeFile(local, '{ "agent": { "run": { "read": { "paths": ["../tools.md"] } } } }');
        expect((await run('-r', ws, 'agent', '--code', 'x', '--yes')).out.filter((l) => l.startsWith('AI '))).toEqual([
            'AI answers read the workspace only',
            `AI runs read (never write) outside the workspace: ${path.join(base, 'tools.md')}`,
        ]);
        await writeFile(local, '{ "agent": { "read": { "paths": ["docs"] } } }');
        const inside = await run('-r', ws, 'check');
        expect(inside.code).toBe(3);
        expect(inside.err.join('\n')).toContain(`${local}: 'agent.read.paths' names "docs": it is inside the workspace`);
        // dt's own state directory (every workspace's session, outside them): never
        const state = process.env.DOMAINTRAIL_STATE_DIR ?? '';
        await writeFile(local, JSON.stringify({ agent: { read: { paths: [path.dirname(state)] } } }));
        const own = await run('-r', ws, 'check');
        expect(own.code).toBe(3);
        expect(own.err.join('\n')).toContain('where dt keeps the sessions, which the AI never reads');
        // nothing outside: no line
        await rm(local);
        expect((await run('-r', ws, 'agent', '--code', 'x', '--yes')).out).toHaveLength(1);
    });

    test('read paths only from a local file git ignores: in the project file, or a local file git would commit, an error', async () => {
        const ws = await project({ 'domaintrail.jsonc': '{ "agent": { "answer": { "read": { "paths": ["../specs"] } } } }' });
        const shared = await run('-r', ws, 'check');
        expect(shared.code).toBe(3);
        expect(shared.err.join('\n')).toContain(
            `${path.join(ws, 'domaintrail.jsonc')}: 'agent.answer.read.paths' is read only from your local config file: move it to domaintrail.local.jsonc (git-ignored)`,
        );
        await writeFile(path.join(ws, 'domaintrail.jsonc'), '{}');
        await writeFile(path.join(ws, 'domaintrail.local.jsonc'), '{ "agent": { "read": { "paths": ["../specs"] } } }');
        execFileSync('git', ['init', '-q'], { cwd: ws });
        const unignored = await run('-r', ws, 'check');
        expect(unignored.code).toBe(3);
        expect(unignored.err.join('\n')).toContain(
            'are read only from a local config file git ignores, and git does not ignore this one: add domaintrail.local.jsonc to .gitignore',
        );
        await writeFile(path.join(ws, '.gitignore'), 'domaintrail.local.jsonc\n');
        expect((await run('-r', ws, 'check')).err.join('\n')).not.toContain('read only from');
        execFileSync('git', ['add', '-f', 'domaintrail.local.jsonc'], { cwd: ws });
        expect((await run('-r', ws, 'check')).err.join('\n')).toContain('git tracks this one: `git rm --cached domaintrail.local.jsonc`, then add');
    });
});
