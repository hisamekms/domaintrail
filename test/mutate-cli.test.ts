import { afterEach, expect, setDefaultTimeout, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { createGitRevisions, UnknownRevisionError } from '@domaintrail/visualization';

// A test can start several CLI and runner processes. Allow all stages time on a shared runner.
setDefaultTimeout(30_000);

const ROOT = path.join(import.meta.dir, '..');
const CLI = ['node', path.join(ROOT, 'dist', 'dt.js')];
const BUN_CLI = ['bun', path.join(ROOT, 'bin', 'dt.ts')];
const MODEL = `context Noctil {
  enum Glow { Amber Jade Slate }
  function shines(glow: Glow, label: String): Bool {
    match (glow) {
      Amber => label == (
        "灯🌙"
      ),
      Jade | Slate => false
    }
  }
  function plain(n: Int): Int { n + 1 }
  function score(label: String?): Int { label != null && label.length > 0 ? 1 : 0 }
  union Lantern { Lit { steady: Bool } Dim Dark }
  function rating(lantern: Lantern): Int {
    match (lantern) { Lit { steady } => steady, Dim | Dark => false } ? 2 : 1
  }
}`;
const MODEL_TEST = `
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { Noctil } from './generated/index.js';

test('amber light shines', () => {
    writeFileSync(process.env.DT_TEST_PROBE, process.env.DT_MUTATION_OVERLAY);
    assert.equal(globalThis.mutationUserPreload, true);
    assert.equal(Noctil.shines('Amber', '灯🌙'), true);
});
`;
const dirs: string[] = [];
afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function project(model = MODEL, runner?: 'bun' | 'node') {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'domaintrail mutation fixture-')));
    dirs.push(dir);
    const workspace = path.join(dir, 'workspace');
    await mkdir(workspace);
    await Promise.all([
        writeFile(path.join(workspace, 'lantern.dt'), model),
        writeFile(path.join(workspace, 'package.json'), '{ "type": "module" }'),
        writeFile(
            path.join(workspace, 'domaintrail.jsonc'),
            JSON.stringify({
                generate: {
                    ts: {
                        out: 'generated',
                        tests: { out: 'contracts', runner },
                    },
                },
                ...(runner && { rules: { contexts: { Noctil: 'tests' } } }),
            }),
        ),
        writeFile(path.join(workspace, 'light.test.mjs'), MODEL_TEST),
    ]);
    const generated = await finished(spawn(workspace, ['generate', 'ts']));
    if (generated.code !== 0) throw new Error(generated.stderr);
    return { dir, workspace };
}

function spawn(workspace: string, args: string[], env: NodeJS.ProcessEnv = process.env, cli = CLI) {
    return Bun.spawn([...cli, '-r', workspace, ...args], { cwd: workspace, env, stdout: 'pipe', stderr: 'pipe' });
}

async function finished(child: ReturnType<typeof spawn>) {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, stdout, stderr };
}

const mutationArgs = (command: string[], flags: string[] = []): string[] => ['mutate', '--only', 'Noctil.shines', ...flags, '--', ...command];
const verdicts = (out: string): string[] => out.split('\n').filter((line) => line.startsWith('lantern.dt:'));
const practiceHint = 'See dt guide mutate-practice for help choosing tests and reviewing the results.';

async function expectTempRemoved(overlay: string): Promise<void> {
    expect(await readdir(path.dirname(overlay)).catch((error: unknown) => error)).toMatchObject({ code: 'ENOENT' });
}

async function hashes(root: string): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    for (const file of (await readdir(root, { recursive: true })).sort()) {
        const absolute = path.join(root, file);
        result[file] = (await stat(absolute)).isDirectory()
            ? 'directory'
            : createHash('sha256')
                  .update(await readFile(absolute))
                  .digest('hex');
    }
    return result;
}

test.each([
    ['bun', ['bun', 'test']],
    ['node', ['node', '--test']],
] as const)('%s loads mutations through its test command and preserves the workspace', async (runtime, command) => {
    const { dir, workspace } = await project();
    const probe = path.join(dir, 'overlay-path.txt');
    await writeFile(path.join(workspace, 'setup.mjs'), 'globalThis.mutationUserPreload = true;');
    await mkdir(path.join(workspace, 'scratch'));
    const before = await hashes(workspace);
    const result = await finished(
        spawn(
            workspace,
            mutationArgs([...command, './light.test.mjs']),
            {
                ...process.env,
                BUN_OPTIONS: '--preload=./setup.mjs',
                NODE_OPTIONS: '--import=./setup.mjs',
                TMPDIR: path.join(workspace, 'scratch'),
                DT_TEST_PROBE: probe,
            },
            runtime === 'bun' ? BUN_CLI : CLI,
        ),
    );
    expect(result.stderr).toContain('dt mutate is experimental.');
    expect(result.stdout + result.stderr).toContain('amber light shines');
    expect(verdicts(result.stdout), result.stderr + result.stdout).toEqual([
        expect.stringMatching(/^lantern\.dt:5:7 Noctil\.shines match arm Amber: .*灯🌙.* → .*: killed$/),
        'lantern.dt:8:7 Noctil.shines match arm Jade: "Jade | Slate => false" → "Slate => false, Jade => !(false)": survived',
        'lantern.dt:8:14 Noctil.shines match arm Slate: "Jade | Slate => false" → "Jade => false, Slate => !(false)": survived',
    ]);
    expect(result.stdout.trimEnd().split('\n').slice(-2)).toEqual([
        'Mutation summary: 1 killed, 2 survived, 0 order untested, 0 claimed, 0 stale claim, 0 invalid, 0 timeout, 0 error.',
        practiceHint,
    ]);
    expect(result.stdout).not.toContain('Not tried:');
    expect(result.code).toBe(1);
    await expectTempRemoved(await readFile(probe, 'utf8'));
    expect(await hashes(workspace)).toEqual(before);
});

async function configureSelection(workspace: string, runner: 'bun' | 'node', tests = ['test/**/*.test.ts']): Promise<void> {
    const file = path.join(workspace, 'domaintrail.jsonc');
    const config: unknown = JSON.parse(await readFile(file, 'utf8'));
    await writeFile(file, JSON.stringify(Object.assign({}, config, { mutate: { runner, tests } })));
}

const SUITE_MODEL = `context Noctil {
  function positive(n: Int): Bool { n > 0 ? true : false }
  primitive Level: Int {
    invariant positive { positive(value) }
  }
  id OrderId: UUID
  id ShipmentId: UUID
  aggregate Order {
    id: OrderId
    state Open
    state Cancelled
    initial Open
    command cancel() Open -> Cancelled emits OrderCancelled
  }
  event OrderCancelled { references order: OrderId -> Order from emitter }
  aggregate Shipment {
    id: ShipmentId
    references order: OrderId -> Order unique
    state Waiting
    state Sent
    state Cancelled
    initial Waiting
    command send() Waiting -> Sent
    command cancel() Waiting -> Cancelled
  }
  policy CancelShipment when OrderCancelled -> Shipment.cancel
  rule NoCancelledShipment "Cancelled orders never ship" {
    for o: Order, s: Shipment by order
    never (o is Cancelled && s is Sent)
  }
}`;
const skippedSuites = 'Skipped generated contract and rule scenario suites';
const ranModelBased = 'Ran generated model-based checks on the unchanged model';

async function linkTesting(workspace: string): Promise<void> {
    const modules = path.join(workspace, 'node_modules');
    await mkdir(modules);
    await Promise.all([
        symlink(ROOT, path.join(modules, 'domaintrail')),
        symlink(path.join(ROOT, 'node_modules', 'fast-check'), path.join(modules, 'fast-check')),
    ]);
}

const MODEL_BASED_MODEL = `context Noctil {
  function positive(n: Int): Bool { n > 0 ? true : false }
  id OrderId: UUID
  aggregate Order {
    id: OrderId
    state Open
    state Closed
    create command open(id: OrderId) -> Open
      changes id = id
      ensures { positive(1) }
    command close() Open -> Closed
  }
}`;

test('reports when the workspace testing package cannot suspend generated model-based checks', async () => {
    const { workspace } = await project(MODEL_BASED_MODEL);
    const pkg = path.join(workspace, 'node_modules', 'domaintrail');
    await mkdir(pkg, { recursive: true });
    await Promise.all([
        symlink(path.join(ROOT, 'node_modules', 'fast-check'), path.join(path.dirname(pkg), 'fast-check')),
        writeFile(path.join(pkg, 'package.json'), JSON.stringify({ type: 'module', exports: { './testing': './testing.js' } })),
        writeFile(path.join(pkg, 'testing.js'), 'export function checkVersion() {}\nexport async function modelBased() {}\n'),
        writeFile(path.join(workspace, 'runner.mjs'), "import './generated/Noctil.ts';\nimport './contracts/Noctil.ts';\n"),
    ]);
    const result = await finished(spawn(workspace, ['mutate', '--only', 'Noctil.positive', '--', 'node', 'runner.mjs']));
    expect(result.code, result.stdout + result.stderr).toBe(3);
    expect(result.stderr).toContain('update the workspace domaintrail/testing to support suspending generated model-based checks');
    expect(verdicts(result.stdout)).toEqual([]);
});

test.each([
    ['bun', 'bun:test'],
    ['node', 'node:test'],
    ['bun', 'node:test'],
] as const)(
    '%s suspends generated model-based checks in a %s file',
    async (runner, testModule) => {
        const { workspace } = await project(MODEL_BASED_MODEL);
        await linkTesting(workspace);
        const name = 'model-based.test.mjs';
        const file = path.join(workspace, name);
        await configureSelection(workspace, runner, [name]);
        const source = `
import assert from 'node:assert/strict';
import { test } from '${testModule}';
import { modelBased, pureAdapter } from 'domaintrail/testing';
import { Noctil } from './contracts/index.js';
import { positive } from './generated/Noctil.js';
const generated = Noctil.OrderModelSpec;
const extended = {
    ...generated,
    commands: { ...generated.commands, extra: generated.commands.open },
    validate(transition) { return generated.validate(transition); },
};
const adapter = pureAdapter({ open({ id }) {
    assert.equal(positive(1), true);
    return { ok: true, value: { Open: { aggregate: { id, state: 'Open' }, events: {} } } };
}, close(before) {
    return { ok: true, value: { Closed: { aggregate: { ...before, state: 'Closed' }, events: {} } } };
} }, extended);
const options = { runs: 10, maxCommands: 3, weights: { extra: 0 }, property: 'sequences' };
test('generated', async () => {
    const report = await modelBased(extended, adapter, options);
    assert.ok(report.properties.sequences.details.sequenceSteps > 0);
});
`;
        const run = (...args: string[]) => finished(spawn(workspace, ['mutate', '--only', 'Noctil.positive', ...args]));
        await writeFile(file, source);
        const uncovered = await run();
        expect(uncovered.code, uncovered.stdout + uncovered.stderr).toBe(1);
        expect(verdicts(uncovered.stdout)).toEqual(Array.from({ length: 2 }, () => expect.stringMatching(/: no coverage$/)));
        expect(uncovered.stdout).toContain(`${ranModelBased} in ${name} because their expectations follow the changed model.`);

        const command = runner === 'bun' ? ['bun', 'test'] : ['node', '--test'];
        const explicit = await run('--', ...command, `./${name}`);
        expect(explicit.code, explicit.stdout + explicit.stderr).toBe(1);
        expect(verdicts(explicit.stdout)).toEqual(Array.from({ length: 2 }, () => expect.stringMatching(/: survived$/)));
        expect(explicit.stdout).toContain(`${ranModelBased} in the explicit test command`);

        const concurrent = `
test('the mutation stays active in a concurrent async context and after rejection', async () => {
    const before = positive(1);
    const entered = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const failed = modelBased(extended, { ...adapter, async reset() {
        entered.resolve();
        await resume.promise;
        assert.equal(positive(1), true);
        throw new Error('adapter rejected');
    } }, { ...options, endOnFailure: true });
    const rejection = assert.rejects(failed, /adapter rejected/);
    await entered.promise;
    const during = positive(1);
    resume.resolve();
    await rejection;
    assert.deepEqual([during, positive(1)], [before, before]);
});
`;
        await writeFile(file, source + concurrent);
        const concurrentResult = await run();
        expect(concurrentResult.code, concurrentResult.stdout + concurrentResult.stderr).toBe(1);
        expect(verdicts(concurrentResult.stdout)).toEqual(Array.from({ length: 2 }, () => expect.stringMatching(/: survived$/)));

        await writeFile(
            file,
            source +
                concurrent +
                `
test('independent check after the generated run', () => assert.equal(positive(1), true));
test('hand-written model-based check', async () => {
    const sentinel = new Error('finished manual check');
    const handwritten = {
        aggregate: 'Manual',
        get commands() {
            assert.equal(positive(0), false);
            throw sentinel;
        },
    };
    await assert.rejects(modelBased(handwritten, {}), sentinel);
});
`,
        );
        const covered = await run();
        expect(covered.code, covered.stdout + covered.stderr).toBe(0);
        expect(verdicts(covered.stdout)).toEqual(Array.from({ length: 2 }, () => expect.stringMatching(/: killed \(model-based.test.mjs\)$/)));
    },
    30_000,
);

test.each(['bun', 'node'] as const)(
    '%s skips only generated suite cases during mutation testing',
    async (runner) => {
        const { workspace } = await project(SUITE_MODEL, runner);
        await linkTesting(workspace);
        await configureSelection(workspace, runner, ['*.test.mjs']);
        await rm(path.join(workspace, 'light.test.mjs'));
        const file = path.join(workspace, 'suites.test.mjs');
        const testImport = `import { test } from '${runner === 'bun' ? 'bun:test' : 'node:test'}';`;
        const contract = `
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { Noctil, register } from './contracts/index.js';
import { positive } from './generated/Noctil.js';
import { cases, suite } from 'domaintrail/testing';
${testImport}
appendFileSync('runs.txt', 'contract file\\n');
const generated = Noctil.contract({ make: { Level: (value) => {
    appendFileSync('runs.txt', 'constructor\\n');
    if (Number.isInteger(value) && value > 0) return { ok: true, value };
    return { ok: false, error: { type: 'Noctil.InvalidLevel', value, invariant: Number.isInteger(value) ? 'positive' : 'integer' } };
} } }, { runs: 10 });
register(suite('combined', [generated]));
`;
        await writeFile(file, contract);
        const command = runner === 'bun' ? ['bun', 'test'] : ['node', '--test', '--test-reporter=tap'];
        const cli = runner === 'bun' ? BUN_CLI : CLI;
        const run = (...args: string[]) => finished(spawn(workspace, ['mutate', '--only', 'Noctil.positive', ...args], process.env, cli));
        const explicit = () => run('--', ...command, './suites.test.mjs');
        const log = path.join(workspace, 'runs.txt');

        const uncovered = await run();
        expect(uncovered.code, uncovered.stderr + uncovered.stdout).toBe(1);
        expect(verdicts(uncovered.stdout)).toEqual(Array.from({ length: 2 }, () => expect.stringMatching(/: no coverage$/)));
        expect(uncovered.stdout).toContain(`${skippedSuites} in suites.test.mjs because their expectations follow the changed model.`);
        expect(await readFile(log, 'utf8')).toBe('contract file\n');

        const flattened = contract.replace("register(suite('combined', [generated]));", "register(suite('combined', cases(generated)));");
        await writeFile(file, flattened);
        const commandOnly = await explicit();
        expect(commandOnly.code, commandOnly.stderr + commandOnly.stdout).toBe(1);
        expect(verdicts(commandOnly.stdout)).toEqual(Array.from({ length: 2 }, () => expect.stringMatching(/: survived$/)));
        expect(commandOnly.stdout).toContain(`${skippedSuites} because their expectations follow the changed model.`);
        expect(commandOnly.stdout + commandOnly.stderr).toMatch(/skip.*makeLevel|makeLevel.*# SKIP/);
        expect(await readFile(log, 'utf8')).toBe('contract file\n'.repeat(4));

        await writeFile(
            path.join(workspace, 'scenario.test.mjs'),
            `import { Noctil, register } from './contracts/index.js';
register(Noctil.scenarios({ open() { throw new Error('scenario ran'); } }));`,
        );
        await writeFile(
            path.join(workspace, 'helpers.test.mjs'),
            `import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { Noctil, register } from './contracts/index.js';
import { suite } from 'domaintrail/testing';
register(suite('arbitrary helpers', [{ name: 'uses generated helpers', run() {
    assert.ok(Noctil.arbitraries().Level);
    writeFileSync('helpers-ran', '');
} }]));`,
        );
        const independent = `test('accepts positive levels', () => assert.equal(positive(1), true));
register(suite('hand-written', [{ ...cases(generated)[0], name: 'rejects zero', run: () => assert.equal(positive(0), false) }]));\n`;
        await writeFile(file, flattened + independent);
        const covered = await run();
        expect(covered.code, covered.stderr + covered.stdout).toBe(0);
        expect(verdicts(covered.stdout)).toEqual(Array.from({ length: 2 }, () => expect.stringMatching(/: killed \(suites.test.mjs\)$/)));
        expect(covered.stdout.split('\n').filter((line) => line.startsWith(skippedSuites))).toEqual([
            `${skippedSuites} in scenario.test.mjs, suites.test.mjs because their expectations follow the changed model.`,
        ]);
        expect(await Bun.file(path.join(workspace, 'helpers-ran')).exists()).toBe(true);
        expect(await readFile(log, 'utf8')).toBe('contract file\n'.repeat(7));
        const commandCovered = await explicit();
        expect(commandCovered.code, commandCovered.stderr + commandCovered.stdout).toBe(0);
        expect(verdicts(commandCovered.stdout)).toEqual(Array.from({ length: 2 }, () => expect.stringMatching(/: killed$/)));
        expect(await readFile(log, 'utf8')).toBe('contract file\n'.repeat(10));

        // The generator's .js imports also work outside the mutation preload when the test is compiled.
        const normalFile = path.join(workspace, 'ordinary.mjs');
        const normal = await Bun.build({ entrypoints: [file], target: runner, external: ['domaintrail/testing', 'fast-check'] });
        await Bun.write(normalFile, normal.outputs[0]!);
        const ordinary = await finished(Bun.spawn([...command, normalFile], { cwd: workspace, env: process.env, stdout: 'pipe', stderr: 'pipe' }));
        expect(ordinary.code, ordinary.stderr + ordinary.stdout).toBe(0);
        expect(ordinary.stdout + ordinary.stderr).not.toContain(skippedSuites);
        expect(await readFile(log, 'utf8')).toContain('constructor\n');

        await writeFile(file, contract.replace("register(suite('combined', [generated]));", 'for (const c of cases(generated)) test(c.name, c.run);'));
        const manual = await explicit();
        expect(manual.code, manual.stderr + manual.stdout).toBe(0);
        expect(verdicts(manual.stdout)).toEqual(Array.from({ length: 2 }, () => expect.stringMatching(/: killed$/)));
        expect(manual.stdout).not.toContain(skippedSuites);
    },
    25_000,
);

test.each(['bun', 'node'] as const)(
    '%s selects files by function calls across modules and processes',
    async (runner) => {
        const model =
            MODEL.replace('  function plain', '  function forwards(glow: Glow, label: String): Bool { shines(glow, label) }\n  function plain') +
            '\ncontext Other { function covered(n: Int): Bool { n > 0 ? true : false } }';
        const { workspace } = await project(model);
        await writeFile(path.join(workspace, 'lantern.dt'), 'context Noctil {}');
        const before = revision(workspace);
        await writeFile(path.join(workspace, 'lantern.dt'), model);
        await configureSelection(workspace, runner, ['test/**/*.test.ts', 'test/fast*.test.ts']);
        await mkdir(path.join(workspace, 'test'));
        const run = (file: string, scenario: string) =>
            writeFile(
                path.join(workspace, 'test', `${file}.test.ts`),
                `import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { test } from '${runner === 'bun' ? 'bun:test' : 'node:test'}';
import { Noctil, Other } from '../generated/index.js';
test(${JSON.stringify(file)}, async () => {
    appendFileSync('runs.txt', ${JSON.stringify(file + '\n')});
    ${scenario}
});`,
            );
        await run('imports', 'assert.equal(typeof Noctil.rating, "function");');
        await run('slow', 'await new Promise(resolve => setTimeout(resolve, 800)); assert.equal(Noctil.shines("Amber", "灯🌙"), true);');
        await run('fast[1]', 'assert.equal(Noctil.forwards("Amber", "灯🌙"), true);');
        await writeFile(
            path.join(workspace, 'child.mjs'),
            `import assert from 'node:assert/strict';
import { Other } from './generated/index.js';
assert.equal(Other.covered(1), true);
assert.equal(Other.covered(0), false);`,
        );
        await run('child', 'execFileSync(process.execPath, ["child.mjs"], { env: process.env });');
        const result = await finished(spawn(workspace, ['mutate', '--changed', before, '--jobs', '1'], process.env, runner === 'bun' ? BUN_CLI : CLI));
        expect(result.code, result.stderr + result.stdout).toBe(1);
        expect(result.stdout).toMatch(/Mutation baseline: 4 test files in [\d.]+ s\./);
        expect(result.stdout).toMatch(/Noctil\.shines match arm Amber: .*: killed \(test\/fast\[1\]\.test\.ts\)/);
        expect(result.stdout).toMatch(/Noctil\.shines match arm Jade: .*: survived/);
        expect(result.stdout).toMatch(/Noctil\.rating .*: no coverage/);
        expect(result.stdout).toMatch(/Noctil\.score comparison boundary: ">" → ">=": no coverage/);
        expect(result.stdout.match(/Other\.covered ternary condition: .*: killed \(test\/child\.test\.ts\)/g)).toHaveLength(2);
        expect(result.stdout).toContain('8 no coverage');
        const runs = (await readFile(path.join(workspace, 'runs.txt'), 'utf8')).trimEnd().split('\n');
        expect(runs.slice(0, 4)).toEqual(['child', 'fast[1]', 'imports', 'slow']);
        expect(runs.slice(4)).toEqual(['fast[1]', 'fast[1]', 'slow', 'fast[1]', 'slow', 'child', 'child']);
    },
    25_000,
);

test.each(['bun', 'node'] as const)('%s names all failing baseline files and skips mutations', async (runner) => {
    const { workspace } = await project();
    await configureSelection(workspace, runner, ['*.test.ts']);
    await writeFile(path.join(workspace, 'assertion.test.ts'), 'throw new Error("broken test");');
    await writeFile(path.join(workspace, 'hang.test.ts'), 'await new Promise(resolve => setTimeout(resolve, 10_000));');
    const result = await finished(spawn(workspace, ['mutate', '--only', 'Noctil.shines', '--timeout', '1']));
    expect(result.code, result.stderr + result.stdout).toBe(3);
    expect(result.stderr).toContain('Mutation baseline failed for assertion.test.ts: the test command exited with code 1.');
    expect(result.stderr).toContain('Mutation baseline failed for hang.test.ts: the test command timed out.');
    expect(result.stderr).toContain('Test output for assertion.test.ts:');
    expect(result.stderr).toContain('broken test');
    expect(verdicts(result.stdout)).toEqual([]);
});

test('names each baseline file that passes only when retried alone', async () => {
    const { workspace } = await project();
    await configureSelection(workspace, 'bun', ['*.test.ts']);
    for (const [file, other] of [
        ['failure', 'timeout'],
        ['timeout', 'failure'],
    ]) {
        await writeFile(
            path.join(workspace, `${file}.test.ts`),
            `import { test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
test('interferes on its first run', async () => {
    if (existsSync('${file}.started')) return;
    writeFileSync('${file}.started', '');
    while (!existsSync('${other}.started')) await Bun.sleep(10);
    console.log('first attempt from ${file}');
    ${file === 'failure' ? 'throw new Error("overlapping failure");' : 'await Bun.sleep(20_000);'}
});`,
        );
    }
    const result = await finished(spawn(workspace, ['mutate', '--only', 'Noctil.shines', '--jobs', '2', '--timeout', '2']));
    expect(result.code, result.stderr + result.stdout).toBe(3);
    for (const file of ['failure', 'timeout']) {
        expect(result.stderr).toContain(`Mutation baseline failed for ${file}.test.ts: it fails next to other test files but passes alone. Use --jobs 1.`);
        expect(result.stderr).toContain(`Test output for ${file}.test.ts:`);
        expect(result.stderr).toContain(`first attempt from ${file}`);
    }
    expect(verdicts(result.stdout)).toEqual([]);
});

test('retries overlapping mutation timeouts one at a time and uses the retry verdicts in order', async () => {
    const { workspace } = await project();
    await configureSelection(workspace, 'bun', ['parallel.test.ts']);
    await writeFile(
        path.join(workspace, 'parallel.test.ts'),
        `import { expect, test } from 'bun:test';
import { appendFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { shines } from './generated/Noctil.ts';
test('checks all arms', async () => {
    const color = ['Amber', 'Jade', 'Slate'].find(color => shines(color, '灯🌙') !== (color === 'Amber'));
    if (color && color !== 'Slate' && process.env.DT_TEST_PARALLEL) {
        if (!existsSync(color + '.started')) {
            writeFileSync(color + '.started', '');
            await Bun.sleep(20_000);
        }
        appendFileSync('retries.txt', color + '\\n');
        if (existsSync('retry.active')) writeFileSync('retry.overlapped', '');
        writeFileSync('retry.active', '');
        // Make the later mutation finish first if both retries are wrongly allowed to overlap.
        await Bun.sleep(color === 'Amber' ? 250 : 100);
        rmSync('retry.active', { force: true });
    }
    if (color === 'Slate' && existsSync('retry.active')) writeFileSync('retry.overlapped', '');
    console.log('ordinary test output');
    expect(color).toBeUndefined();
});`,
    );
    const args = ['mutate', '--only', 'Noctil.shines', '--timeout', '2'];
    const serial = await finished(spawn(workspace, [...args, '--jobs', '1']));
    const parallel = await finished(spawn(workspace, [...args, '--jobs', '2'], { ...process.env, DT_TEST_PARALLEL: '1' }));
    expect(serial.code, serial.stderr + serial.stdout).toBe(0);
    expect(parallel.code, parallel.stderr + parallel.stdout).toBe(serial.code);
    expect(verdicts(parallel.stdout)).toEqual(verdicts(serial.stdout));
    expect(parallel.stdout).not.toContain('ordinary test output');
    expect(parallel.stderr).not.toContain('ordinary test output');
    expect(await readFile(path.join(workspace, 'retries.txt'), 'utf8')).toMatch(/^(Amber\nJade|Jade\nAmber)\n$/);
    expect(await Bun.file(path.join(workspace, 'retry.overlapped')).exists()).toBe(false);
});

test('captures a bounded log for a runner error while a descendant holds the output open', async () => {
    const { workspace } = await project();
    await configureSelection(workspace, 'node', ['noisy.test.ts']);
    await writeFile(
        path.join(workspace, 'noisy.test.ts'),
        `import { spawn } from 'node:child_process';
import { writeSync } from 'node:fs';
import { shines } from './generated/Noctil.ts';
if (!shines('Amber', '灯🌙')) {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit' });
    child.unref();
    writeSync(1, 'discarded head\\n' + 'x'.repeat(1024 * 1024) + '\\nend of noisy error\\n');
    process.kill(process.pid, 'SIGTERM');
}
console.log('quiet baseline');`,
    );
    const result = await finished(spawn(workspace, ['mutate', '--only', 'Noctil.shines', '--jobs', '2']));
    expect(result.code, result.stderr.slice(-500) + result.stdout).toBe(3);
    expect(result.stdout).toMatch(/match arm Amber: .*: error \(noisy.test.ts\) \(the test command died from SIGTERM\)/);
    expect(result.stderr).toContain('Test output for noisy.test.ts:\n[earlier test output truncated]');
    expect(result.stderr).toContain('end of noisy error');
    expect(result.stderr).not.toContain('discarded head');
    expect(result.stderr).not.toContain('quiet baseline');
    expect(result.stderr.length).toBeLessThan(66_000);
});

test('prints each runner error log before its ordered verdict', async () => {
    const { workspace } = await project();
    await configureSelection(workspace, 'bun', ['errors.test.ts']);
    await writeFile(
        path.join(workspace, 'errors.test.ts'),
        `import { existsSync, readFileSync, renameSync, writeFileSync, writeSync } from 'node:fs';
import { shines } from './generated/Noctil.ts';
if (shines('Jade', '灯🌙')) {
    writeSync(1, 'Jade runner output\\n');
    writeFileSync('jade.tmp', process.env.DT_MUTATION_OVERLAY);
    renameSync('jade.tmp', 'jade-overlay.txt');
    process.kill(process.pid, 'SIGTERM');
}
if (!shines('Amber', '灯🌙')) {
    // Wait for the later mutation's run to finish first.
    while (!existsSync('jade-overlay.txt')) await Bun.sleep(10);
    const overlay = readFileSync('jade-overlay.txt', 'utf8');
    while (existsSync(overlay)) await Bun.sleep(10);
    writeSync(1, 'Amber runner output\\n');
    process.kill(process.pid, 'SIGTERM');
}`,
    );
    // Merge stdout and stderr inside the child to observe their emission order.
    const result = await finished(
        spawn(workspace, ['mutate', '--only', 'Noctil.shines', '--jobs', '2', '--timeout', '5'], process.env, ['sh', '-c', 'exec "$@" 2>&1', 'sh', ...CLI]),
    );
    expect(result.code, result.stdout).toBe(3);
    expect(result.stdout.split('\n').filter((line) => line.startsWith('lantern.dt:') || line.endsWith(' runner output'))).toEqual([
        'Amber runner output',
        expect.stringMatching(/match arm Amber: .*: error \(errors.test.ts\)/),
        'Jade runner output',
        expect.stringMatching(/match arm Jade: .*: error \(errors.test.ts\)/),
        expect.stringMatching(/match arm Slate: .*: survived$/),
    ]);
});

test('exits one when an import-only baseline leaves every mutation uncovered', async () => {
    const { workspace } = await project();
    await configureSelection(workspace, 'node', ['imports.test.ts']);
    await writeFile(
        path.join(workspace, 'imports.test.ts'),
        `import './generated/Noctil.ts';
import { appendFileSync } from 'node:fs';
appendFileSync('runs.txt', 'baseline');`,
    );
    const result = await finished(spawn(workspace, ['mutate', '--only', 'Noctil.shines']));
    expect(result.code, result.stderr + result.stdout).toBe(1);
    expect(verdicts(result.stdout)).toEqual(Array.from({ length: 3 }, () => expect.stringMatching(/: no coverage$/)));
    expect(result.stdout.trimEnd().split('\n').at(-1)).toBe(practiceHint);
    expect(await readFile(path.join(workspace, 'runs.txt'), 'utf8')).toBe('baseline');
});

test('Bun raises its default per-test timeout during baseline and mutations', async () => {
    const { workspace } = await project('context Clock { function accepts(n: Int): Bool { n != 0 && n != 3 } }');
    await configureSelection(workspace, 'bun', ['slow.test.ts']);
    await writeFile(
        path.join(workspace, 'slow.test.ts'),
        `import { expect, test } from 'bun:test';
import { accepts } from './generated/Clock.ts';
test('slow and passing', async () => {
    await Bun.sleep(5200);
    expect(accepts(1)).toBe(true);
});`,
    );
    const result = await finished(spawn(workspace, ['mutate', '--only', 'Clock.accepts']));
    expect(result.code, result.stderr + result.stdout).toBe(1);
    expect(verdicts(result.stdout)).toEqual([expect.stringMatching(/: survived$/), expect.stringMatching(/: survived$/)]);
}, 25_000);

test('Bun keeps an explicit timeout set by an individual test', async () => {
    const { workspace } = await project();
    await configureSelection(workspace, 'bun', ['limited.test.ts']);
    await writeFile(
        path.join(workspace, 'limited.test.ts'),
        `import { test } from 'bun:test';
test('explicit limit', async () => { await Bun.sleep(300); }, 20);`,
    );
    const result = await finished(spawn(workspace, ['mutate', '--only', 'Noctil.shines', '--timeout', '3']));
    expect(result.code, result.stderr + result.stdout).toBe(3);
    expect(result.stderr).toContain('Mutation baseline failed for limited.test.ts: the test command exited with code 1.');
    expect(verdicts(result.stdout)).toEqual([]);
});

test('rejects external test symlinks before the baseline and gives the explicit command precedence', async () => {
    const { dir, workspace } = await project();
    await configureSelection(workspace, 'node', ['*.test.ts']);
    const external = path.join(dir, 'outside.test.ts');
    await writeFile(external, 'throw new Error("external file ran");');
    await symlink(external, path.join(workspace, 'link.test.ts'));
    const configured = await finished(spawn(workspace, ['mutate', '--only', 'Noctil.shines']));
    expect(configured.code).toBe(3);
    expect(configured.stderr).toContain('Test file resolves outside the workspace: link.test.ts');
    expect(configured.stdout).toBe('');
    await writeFile(path.join(workspace, 'runner.mjs'), 'import { shines } from "./generated/Noctil.ts"; shines("Amber", "灯🌙");');
    const explicit = await finished(spawn(workspace, mutationArgs(['node', 'runner.mjs'])));
    expect(explicit.code, explicit.stderr + explicit.stdout).toBe(1);
    expect(verdicts(explicit.stdout)).toHaveLength(3);
});

test('advertises the experimental command and rejects wrong usage, missing mutations and model errors', async () => {
    const { workspace } = await project();
    const run = async (...args: string[]) => finished(spawn(workspace, args));
    expect((await run('--help')).stdout).toMatch(/^ +mutate\b[^\n]*\(experimental\)/m);
    const help = await run('mutate', '--help');
    expect(help.code).toBe(0);
    for (const text of [
        '--only',
        '--changed',
        '--jobs',
        '--timeout',
        'comparison boundary',
        'Verdicts',
        'stale claim',
        'Exit codes',
        'dt mutate --only Review.canProceed',
        'git merge-base origin/main HEAD',
    ]) {
        expect(help.stdout).toContain(text);
    }
    const practice = /^In practice\n([^\n]+(?:\n[^\n]+){0,5})\n\nExample$/m.exec(help.stdout);
    expect(practice?.[1]).toContain('dt guide mutate-practice');
    expect(help.stdout).toContain('  order untested  The tests passed after swapping two first branches. This verdict has no effect on the exit code.');
    const missingConfig = await run('mutate', '--only', 'Noctil.shines');
    expect(missingConfig.code).toBe(3);
    expect(missingConfig.stderr).toContain('"mutate": { "runner": "bun", "tests": ["test/model/**/*.test.ts"] }');
    expect((await run('mutate', '--', 'bun', 'test')).code).toBe(3);
    expect((await run('mutate', '--only', 'Noctil.shines', 'node', './test.mjs')).code).toBe(3);
    expect((await run(...mutationArgs(['node'], ['--timeout', '0']))).code).toBe(3);
    for (const value of ['0', '-1', '1.5', 'NaN', 'Infinity', '0x2']) {
        const invalid = await run('mutate', '--only', 'Noctil.shines', '--jobs', value);
        expect(invalid.code).toBe(3);
        expect(invalid.stderr).toContain('expected a positive integer');
    }
    const sequential = await run(...mutationArgs(['node'], ['--jobs', '1']));
    expect(sequential.code).toBe(3);
    expect(sequential.stderr).toContain('an explicit command after -- runs sequentially');
    for (const target of ['Noctil.absent', 'Noctil.plain']) {
        const empty = await run('mutate', '--only', target, '--', 'node');
        expect(empty.code).toBe(3);
        expect(empty.stdout).not.toContain('Not tried:');
        expect(empty.stderr).toContain(
            `No mutations found in ${target}. Looked for && and || operands, ternary and first conditions, first branch swaps, comparison boundaries, and Bool-valued enum or union match arms.`,
        );
    }
    await writeFile(path.join(workspace, 'lantern.dt'), MODEL.replace('Jade | Slate => false', 'Jade | Slate => 9'));
    const wrong = await run(...mutationArgs(['node']));
    expect(wrong.code).toBe(2);
    expect(wrong.stderr).toContain('model has errors');
});

function git(workspace: string, ...args: string[]): string {
    const result = Bun.spawnSync(['git', '-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
        cwd: workspace,
        env: process.env,
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
}

function revision(workspace: string): string {
    git(workspace, 'init', '-q');
    git(workspace, 'add', '--', '*.dt', 'light.test.mjs');
    const commit = git(workspace, 'commit-tree', git(workspace, 'write-tree'), '-m', 'Baseline');
    git(workspace, 'update-ref', 'HEAD', commit);
    return commit;
}

test.each(['--only', '--changed'] as const)('reports untried enum-valued arms with %s', async (mode) => {
    const declarations = `context Signal {
      enum Code { Red Amber Green Blue }
      enum Decision { Stop Go }
      union Switch { On Off }
      function unchanged(code: Code): Decision {
        match (code) { Red | Amber | Green | Blue => Decision.Stop }
      }`;
    const current = `${declarations}
      function nested(code: Code, input: Switch, flag: Bool): Decision {
        match (code) {
          Red => match (input) { On => Decision.Stop, Off => Decision.Go },
          Amber => flag ? Decision.Stop : match (input) { On => Decision.Go, Off => Decision.Stop },
          Green => first { flag => match (input) { On => Decision.Stop, Off => Decision.Go }, else => Decision.Go },
          Blue => Decision.Go
        }
      }
      function classify(code: Code): Decision {
        match (code) { Red | Amber => Decision.Stop, Green | Blue => Decision.Go }
      }
    }`;
    const { workspace } = await project(current);
    const file = path.join(workspace, 'lantern.dt');
    await writeFile(file, `${declarations}\n}`);
    const commit = revision(workspace);
    await writeFile(file, current);

    const selection = mode === '--changed' ? ['--changed', commit] : [];
    const run = (only: string[], script: string) =>
        finished(spawn(workspace, ['mutate', ...selection, ...only, '--', 'node', '--input-type=module', '-e', script]));
    const notices = (stdout: string) => stdout.split('\n').filter((line) => line.startsWith('Not tried:'));
    const mixed = await run(mode === '--only' ? ['--only', 'Signal'] : [], 'import "./generated/Signal.ts"');
    expect(mixed.code, mixed.stderr).toBe(1);
    expect(notices(mixed.stdout)).toEqual([
        mode === '--only'
            ? 'Not tried: 15 enum-valued match arms in Signal.classify, Signal.nested, Signal.unchanged.'
            : 'Not tried: 11 enum-valued match arms in Signal.classify, Signal.nested.',
    ]);
    expect(verdicts(mixed.stdout)).toEqual([
        expect.stringMatching(/Signal\.nested ternary condition: .*: survived$/),
        expect.stringMatching(/Signal\.nested ternary condition: .*: survived$/),
        expect.stringMatching(/Signal\.nested first condition: .*: survived$/),
        expect.stringMatching(/Signal\.nested first condition: .*: survived$/),
    ]);
    expect(mixed.stdout).toContain('Mutation summary: 0 killed, 4 survived, 0 order untested, 0 claimed, 0 stale claim, 0 invalid, 0 timeout, 0 error.');

    const onlyEnum = await run(['--only', 'Signal.classify'], 'throw new Error("this command must never run")');
    expect(onlyEnum.code, onlyEnum.stderr).toBe(mode === '--only' ? 3 : 0);
    expect(notices(onlyEnum.stdout)).toEqual(['Not tried: 4 enum-valued match arms in Signal.classify.']);
    expect(onlyEnum.stdout).not.toContain('Mutation summary:');
});

test('selects written definition changes by qualified name and reports removals and unselected callers', async () => {
    const original = `context Review {
      enum Decision { Yes No }
      value Answer { accepted: Bool }
      function body(): Int { 1 }
      function caller(): Int { body() }
      function parameterName(n: Int): Int { 1 }
      function parameterType(n: Int): Int { 1 }
      function parameterOrder(n: Int, b: Bool): Int { 1 }
      function returnType(): Int { 1 }
      function stringContent(): String { "a b" }
      function stringSpaces(): String { "a b" }
      function oldName(): Int { 1 }
      function removed(): Int { 1 }
      function layout "old label"(n: Int[0..1] "old parameter label"): Int[1..1] { 1 }
      function moved(): Int { 1 }
    }
    context Before { function sameName(): Int { 1 } }`;
    const { workspace } = await project(original);
    const commit = revision(workspace);
    await writeFile(
        path.join(workspace, 'lantern.dt'),
        original
            .replace('enum Decision { Yes No }', 'enum Decision { Yes No Maybe }')
            .replace('value Answer { accepted: Bool }', 'value Answer { accepted: Bool count: Int }')
            .replace('body(): Int { 1 }', 'body(): Int { 2 }')
            .replace('parameterName(n:', 'parameterName(y:')
            .replace('parameterType(n: Int)', 'parameterType(n: Bool)')
            .replace('parameterOrder(n: Int, b: Bool)', 'parameterOrder(b: Bool, n: Int)')
            .replace('returnType(): Int { 1 }', 'returnType(): Bool { true }')
            .replace('stringContent(): String { "a b" }', 'stringContent(): String { "a c" }')
            .replace('stringSpaces(): String { "a b" }', 'stringSpaces(): String { "a  b" }')
            .replace('oldName', 'newName')
            .replace('function removed(): Int { 1 }', 'function added(): Int { 1 }')
            .replace(
                'function layout "old label"(n: Int[0..1] "old parameter label"): Int[1..1] { 1 }',
                '/// Description\n function layout "new label"(n: Int? "new parameter label"): Int { /* note */\n 1\n }',
            )
            .replace('function moved(): Int { 1 }', '')
            .replace('context Before', 'context After'),
    );
    await writeFile(path.join(workspace, 'moved.dt'), 'context Review { function moved(): Int { 1 } }');
    await writeFile(path.join(workspace, 'light.test.mjs'), 'throw new Error("this command must never run");');
    const result = await finished(spawn(workspace, ['mutate', '--changed', 'HEAD', '--', 'node', 'light.test.mjs']));
    expect(result.code, result.stderr).toBe(0);
    const selected =
        'After.sameName, Review.added, Review.body, Review.newName, Review.parameterName, Review.parameterOrder, Review.parameterType, Review.returnType, Review.stringContent, Review.stringSpaces';
    expect(result.stdout).toContain(`Mutation baseline commit: ${commit}\nSelected functions: ${selected}\n`);
    expect(result.stdout).toContain('Removed functions: Before.sameName, Review.oldName, Review.removed\n');
    expect(result.stdout).toMatch(/Review\.caller \(lantern\.dt:[\d:]+\) → Review\.body/);
    expect(result.stdout).toContain(`Functions with no mutations: ${selected}\nNothing was tested.`);
    expect(result.stdout).toContain('gives no proof about the rest of the model');
    const intersection = await finished(spawn(workspace, ['mutate', '--changed', commit, '--only', 'Review.caller', '--', 'node', 'light.test.mjs']));
    expect(intersection.code).toBe(0);
    expect(intersection.stdout).toContain('Selected functions: none\n');
    expect(intersection.stdout).toContain('No functions or commands selected. Nothing was tested.');
    const unknown = await finished(spawn(workspace, ['mutate', '--changed', commit, '--only', 'Review.missing', '--', 'node', 'light.test.mjs']));
    expect(unknown.code).toBe(3);
    expect(unknown.stderr).toContain('Review.missing');
});

test('keeps function selection independent of command and test edits while reporting a removal', async () => {
    const original = `context Shop {
      id OrderId: UUID
      event Opened {}
      error InvalidCount {}
      aggregate Order {
        id: OrderId
        state Open
        create command open(id: OrderId, count: Int) -> Open
          requires positive { count > 0 } else InvalidCount
          changes id = id emits Opened
      }
      function stays(n: Int[0..1]): Int[1..1] { 1 }
      function gone(): Bool { true }
    }`;
    const { workspace } = await project(original);
    revision(workspace);
    await writeFile(
        path.join(workspace, 'lantern.dt'),
        original
            .replace('aggregate Order', 'function stays(n: Int[0..1]): Int[1..1] { 1 }\n aggregate Order')
            .replace('count > 0', 'count >= 1')
            .replace('      function stays(n: Int[0..1]): Int[1..1] { 1 }\n      function gone(): Bool { true }', ''),
    );
    await writeFile(path.join(workspace, 'light.test.mjs'), 'throw new Error("this command must never run");');
    const formatted = await finished(spawn(workspace, ['fmt']));
    expect(formatted.code, formatted.stderr).toBe(0);
    const generated = await finished(spawn(workspace, ['generate', 'ts']));
    expect(generated.code, generated.stderr).toBe(0);
    const result = await finished(spawn(workspace, ['mutate', '--changed', 'HEAD', '--', 'node', '-e', '']));
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Selected functions: none\nRemoved functions: Shop.gone\n');
    expect(result.stdout).toContain('Selected commands: Shop.Order.open');
    expect(result.stdout).toContain('No mutation was tried.');
});

test('selects additions, removals and reason changes of equivalent mutation claims', async () => {
    const model = (add: string, remove: string, change: string) => `context Review {
      enum Decision { Yes No }
      function add(d: Decision): Bool { match(d) { ${add} Yes => true, No => false } }
      function remove(d: Decision): Bool { match(d) { ${remove} Yes => true, No => false } }
      function change(d: Decision): Bool { match(d) { ${change} Yes => true, No => false } }
    }`;
    const old = '@equivalentMutation("old reason")';
    const { workspace } = await project(model('', old, old));
    revision(workspace);
    await writeFile(path.join(workspace, 'lantern.dt'), model(old, '', '@equivalentMutation("new reason")'));
    const generated = await finished(spawn(workspace, ['generate', 'ts']));
    expect(generated.code, generated.stderr).toBe(0);
    const result = await finished(
        spawn(workspace, ['mutate', '--changed', 'HEAD', '--', 'node', '--input-type=module', '-e', 'import "./generated/Review.ts"']),
    );
    expect(result.code, result.stderr).toBe(1);
    expect(result.stdout).toContain('Selected functions: Review.add, Review.change, Review.remove\n');
    expect(result.stdout).toContain('4 survived, 0 order untested, 2 claimed');
});

test('reports a missing repository, an unknown revision, a Git failure and unreadable historical syntax', async () => {
    const { dir, workspace } = await project();
    const args = (ref: string) => ['mutate', '--changed', ref, '--', 'node', 'missing.mjs'];
    const missing = await finished(spawn(workspace, args('HEAD')));
    expect(missing.code).toBe(3);
    expect(missing.stderr).toContain('requires a Git repository');
    expect(missing.stderr).toContain('Use --only');
    const legacyError = await createGitRevisions(workspace)
        .resolveCommit('HEAD')
        .catch((error: unknown) => error);
    expect(legacyError).toBeInstanceOf(UnknownRevisionError);

    await writeFile(path.join(workspace, 'lantern.dt'), 'context Noctil { function broken(');
    revision(workspace);
    await writeFile(path.join(workspace, 'lantern.dt'), MODEL);
    const unknown = await finished(spawn(workspace, args('missing-revision')));
    expect(unknown.code).toBe(3);
    expect(unknown.stderr).toContain("Unknown Git revision 'missing-revision'");
    expect(unknown.stderr).toContain('Use --only');
    const syntax = await finished(spawn(workspace, args('HEAD')));
    expect(syntax.code).toBe(3);
    expect(syntax.stderr).toContain("Could not read the model at 'HEAD': lantern.dt:");
    expect(syntax.stderr).toContain('Use --only');

    const tools = path.join(dir, 'tools');
    await mkdir(tools);
    await writeFile(
        path.join(tools, 'git'),
        '#!/bin/sh\nif [ "$1:$2" = "$DT_TEST_GIT_FAIL" ]; then echo "fixture Git failure" >&2; exit 42; fi\nexec "$DT_TEST_GIT" "$@"\n',
        { mode: 0o755 },
    );
    for (const failurePoint of ['rev-parse:--verify', '--literal-pathspecs:ls-tree']) {
        const failure = await finished(
            spawn(workspace, args('HEAD'), {
                ...process.env,
                DT_TEST_GIT: Bun.which('git')!,
                DT_TEST_GIT_FAIL: failurePoint,
                PATH: `${tools}${path.delimiter}${process.env.PATH}`,
            }),
        );
        expect(failure.code).toBe(3);
        expect(failure.stderr).toContain('fixture Git failure');
        expect(failure.stderr).toContain('Use --only');
    }
});

test('runs mutations when the test command skips a selected context with no mutations', async () => {
    const current = `context First { function score(b: Bool): Int { b ? 2 : 1 } }
    context Second { function constant(): Int { 4 } }`;
    const { workspace } = await project(current);
    await writeFile(path.join(workspace, 'lantern.dt'), current.replace('b ? 2 : 1', '0').replace('{ 4 }', '{ 3 }'));
    revision(workspace);
    await writeFile(path.join(workspace, 'lantern.dt'), current);
    await writeFile(
        path.join(workspace, 'runner.mjs'),
        `
import assert from 'node:assert/strict';
import { score } from './generated/First.ts';
assert.equal(score(true), 2);
assert.equal(score(false), 1);
`,
    );
    const result = await finished(spawn(workspace, ['mutate', '--changed', 'HEAD', '--', 'node', 'runner.mjs']));
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain('Selected functions: First.score, Second.constant\n');
    expect(result.stdout).toContain('Functions with no mutations: Second.constant\n');
    expect(verdicts(result.stdout)).toEqual([expect.stringMatching(/First\.score.*killed$/), expect.stringMatching(/First\.score.*killed$/)]);
    expect(result.stdout).toContain('Mutation summary: 2 killed, 0 survived');
});

test.each([
    ['counts both contexts in one summary', true],
    ['rejects the baseline when the second context is missing', false],
] as const)('%s', async (_description, loadSecond) => {
    const current = `context First { function score(b: Bool): Int { b ? 2 : 1 } }
    context Second { function score(b: Bool): Int { b ? 3 : 1 } }`;
    const { workspace } = await project(current);
    await writeFile(path.join(workspace, 'lantern.dt'), current.replace('b ? 2 : 1', 'unknownFunction()').replace('b ? 3 : 1', '0'));
    revision(workspace);
    await writeFile(path.join(workspace, 'lantern.dt'), current);
    await writeFile(
        path.join(workspace, 'runner.mjs'),
        `
import assert from 'node:assert/strict';
import { score } from './generated/First.ts';
${loadSecond ? 'import "./generated/Second.ts";' : ''}
assert.equal(score(true), 2);
assert.equal(score(false), 1);
`,
    );
    const result = await finished(spawn(workspace, ['mutate', '--changed', 'HEAD', '--', 'node', 'runner.mjs']));
    expect(result.stdout).toContain('Selected functions: First.score, Second.score\n');
    if (loadSecond) {
        expect(result.code, result.stderr).toBe(1);
        expect(verdicts(result.stdout)).toEqual([
            expect.stringMatching(/First\.score.*killed$/),
            expect.stringMatching(/First\.score.*killed$/),
            expect.stringMatching(/Second\.score.*survived$/),
            expect.stringMatching(/Second\.score.*survived$/),
        ]);
        expect(result.stdout.match(/Mutation summary:/g)).toHaveLength(1);
        expect(result.stdout).toContain('Mutation summary: 2 killed, 2 survived');
    } else {
        expect(result.code, result.stdout).toBe(3);
        expect(result.stderr).toContain('the preload did not serve generated/Second.ts');
        expect(verdicts(result.stdout)).toEqual([]);
    }
});

test.each(['bun', 'node'] as const)('%s keeps the active variant on re-entry through another function', async (runner) => {
    const { workspace } = await project(`context Review {
  value Flags { enabled: Bool ready: Bool }
  function reads(flags: Flags): Bool { flags.enabled && flags.ready }
  function forwards(flags: Flags): Bool { reads(flags) }
}`);
    await writeFile(
        path.join(workspace, 'runner.mjs'),
        `import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import * as review from './generated/Review.ts';
const { modules } = JSON.parse(readFileSync(process.env.DT_MUTATION_OVERLAY, 'utf8'));
appendFileSync('overlays.txt', modules.find(([file]) => file.endsWith('/Review.ts'))[1] + '\\n');
assert.deepEqual(Object.keys(review).filter(name => /^dtMutationVariant/.test(name)), []);
let inner;
const flags = { enabled: true, get ready() {
    inner = review.forwards({ enabled: false, ready: true });
    return true;
} };
assert.equal(review.reads(flags), true);
assert.equal(inner, false);
`,
    );
    const result = await finished(spawn(workspace, ['mutate', '--only', 'Review.reads', '--', runner, 'runner.mjs']));
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(verdicts(result.stdout)).toEqual([
        expect.stringMatching(/Review\.reads && operand: "flags\.enabled".*: killed$/),
        expect.stringMatching(/Review\.reads && operand: "flags\.ready".*: killed$/),
    ]);
    const overlays = (await readFile(path.join(workspace, 'overlays.txt'), 'utf8')).trimEnd().split('\n');
    expect(overlays).toHaveLength(3);
    expect(new Set(overlays).size).toBe(1);
});

test('updates a rule command catalog when a mutation removes a transitive participant field read', async () => {
    const { workspace } = await project(`context Review {
  id TaskId: UUID
  aggregate Task {
    id: TaskId
    open: Bool
    note: String?
    state Draft
    state Done
    command toggle() Draft -> Draft changes open, note = null
    command finish() Draft -> Done
  }
  id AttemptId: UUID
  aggregate Attempt {
    id: AttemptId
    references task: TaskId -> Task
    state Started
    state Finished
    command finish() Started -> Finished
  }
  function isOpen(task: Task): Bool { task.open && true }
  function forwards(task: Task): Bool { isOpen(task) }
  rule CannotFinishOpenTask "Cannot finish an open task" {
    for t: Task, a: Attempt by task
    never (forwards(t) && a is Finished)
  }
}`);
    await writeFile(
        path.join(workspace, 'runner.mjs'),
        `import assert from 'node:assert/strict';
import { commandRuleRefusals } from './generated/Review.ts';
assert.ok(commandRuleRefusals['Task.toggle']?.includes('Review.CannotFinishOpenTask'));
`,
    );
    const result = await finished(spawn(workspace, ['mutate', '--only', 'Review.isOpen', '--', 'node', 'runner.mjs']));
    expect(result.code, result.stdout + result.stderr).toBe(0);
    expect(verdicts(result.stdout)).toEqual([expect.stringMatching(/Review\.isOpen && operand: "task\.open".*: killed$/)]);

    await linkTesting(workspace);
    const generated = 'generated-model.test.mjs';
    await writeFile(
        path.join(workspace, generated),
        `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelBased } from 'domaintrail/testing';
import { Review } from './contracts/index.js';
import { isOpen, commandRuleRefusals } from './generated/Review.js';
test('checks a report and also calls the selected function', async () => {
    assert.equal(isOpen({ open: true }), true);
    await assert.rejects(modelBased(Review.TaskModelSpec, {}, { weights: { unknown: 1 } }), /Unknown model-based weight/);
    assert.ok(commandRuleRefusals['Task.toggle']?.includes('Review.CannotFinishOpenTask'));
});`,
    );
    await configureSelection(workspace, 'node', [generated]);
    const excluded = await finished(spawn(workspace, ['mutate', '--only', 'Review.isOpen']));
    expect(excluded.code, excluded.stdout + excluded.stderr).toBe(1);
    expect(verdicts(excluded.stdout)).toEqual([expect.stringMatching(/Review\.isOpen && operand: "task\.open".*: no coverage$/)]);
    expect(excluded.stdout).toContain(`Excluded tests in ${generated} from standalone mutations`);
});

test('keeps the transition validator source line from a multiline mutation', async () => {
    const { workspace } = await project(`context Review {
  function flag(a: Bool, b: Bool): Bool {
    (
      a
    ) && b
  }
  id TaskId: UUID
  aggregate Task {
    id: TaskId
    command toggle()
  }
}`);
    await writeFile(
        path.join(workspace, 'runner.mjs'),
        `import assert from 'node:assert/strict';
import { validateTaskTransition } from './generated/Review.ts';
const result = validateTaskTransition({ command: 'toggle', params: {}, result: { ok: true, value: {} } });
assert.deepEqual(result.violations[0].site, { file: 'lantern.dt', line: 10 });
`,
    );
    const result = await finished(spawn(workspace, ['mutate', '--only', 'Review.flag', '--', 'node', 'runner.mjs']));
    expect(result.code, result.stdout + result.stderr).toBe(1);
    expect(verdicts(result.stdout)).toEqual([
        expect.stringMatching(/Review\.flag && operand: .*a.*: killed$/),
        expect.stringMatching(/Review\.flag && operand: "b".*: survived$/),
    ]);
});

test('reports a removed presence check as invalid and tests the next operand', async () => {
    const { workspace } = await project();
    await writeFile(
        path.join(workspace, 'runner.mjs'),
        `
import assert from 'node:assert/strict';
import { score } from './generated/Noctil.ts';
assert.equal(score(''), 0);
`,
    );
    const before = await hashes(workspace);
    const result = await finished(spawn(workspace, ['mutate', '--only', 'Noctil.score', '--', 'node', 'runner.mjs']));
    expect(result.code, result.stderr + result.stdout).toBe(0);
    expect(result.stderr).toContain('M009');
    expect(verdicts(result.stdout)).toEqual([
        expect.stringMatching(/Noctil\.score && operand: "label != null" → "\(true\)": invalid$/),
        expect.stringMatching(/Noctil\.score && operand: "label\.length > 0" → "\(true\)": killed$/),
        expect.stringMatching(/Noctil\.score comparison boundary: ">" → ">=": killed$/),
    ]);
    expect(result.stdout.trimEnd().split('\n').at(-1)).toBe(
        'Mutation summary: 2 killed, 0 survived, 0 order untested, 0 claimed, 0 stale claim, 1 invalid, 0 timeout, 0 error.',
    );
    expect(await hashes(workspace)).toEqual(before);
});

test('kills a comparison boundary only when the tests exercise the limit', async () => {
    const { workspace } = await project(`context Admission {
  function admits(age: Int): Bool { age >= 18 }
}`);
    await configureSelection(workspace, 'bun', ['admission.test.ts']);
    const file = path.join(workspace, 'admission.test.ts');
    const sides = `import { expect, test } from 'bun:test';
import { admits } from './generated/Admission.ts';
test('admits and rejects on either side of the limit', () => {
    expect(admits(17)).toBe(false);
    expect(admits(19)).toBe(true);
});
`;
    const run = () => finished(spawn(workspace, ['mutate', '--only', 'Admission.admits', '--jobs', '2']));
    await writeFile(file, sides);
    const survived = await run();
    const report = 'lantern.dt:2:41 Admission.admits comparison boundary: ">=" → ">"';
    expect(survived.code, survived.stdout + survived.stderr).toBe(1);
    expect(verdicts(survived.stdout)).toEqual([`${report}: survived`]);
    expect(survived.stdout).toContain('Mutation summary: 0 killed, 1 survived');

    await writeFile(file, sides + "test('admits at the limit', () => expect(admits(18)).toBe(true));\n");
    const killed = await run();
    expect(killed.code, killed.stdout + killed.stderr).toBe(0);
    expect(verdicts(killed.stdout)).toEqual([`${report}: killed (admission.test.ts)`]);
    expect(killed.stdout).toContain('Mutation summary: 1 killed, 0 survived');
});

test('reports when every mutation is invalid and runs only the baseline', async () => {
    const { workspace } = await project('context Noctil { function paper(label: String?): Int { label != null ? label.length : 0 } }');
    await writeFile(
        path.join(workspace, 'runner.mjs'),
        `import { appendFileSync } from 'node:fs';
import './generated/Noctil.ts';
appendFileSync('runs.txt', 'run ');`,
    );
    const result = await finished(spawn(workspace, ['mutate', '--only', 'Noctil.paper', '--', 'node', 'runner.mjs']));
    expect(result.code, result.stderr + result.stdout).toBe(3);
    expect(result.stderr).toContain('Every mutation was invalid. Nothing was tested.');
    expect(result.stdout).toContain('0 claimed, 0 stale claim, 2 invalid');
    expect(await readFile(path.join(workspace, 'runs.txt'), 'utf8')).toBe('run ');
});

test('counts swaps a test detects as killed and passing swaps as order untested', async () => {
    const { workspace } = await project(`context Noctil {
  function priority(n: Int): Int {
    first {
      n < 0 => 1,
      n > 2 && n < 5 => 2,
      n > 1 && n < 8 => 3,
      else => 4
    }
  }
}`);
    await writeFile(
        path.join(workspace, 'runner.mjs'),
        `import assert from 'node:assert/strict';
import { priority } from './generated/Noctil.ts';
assert.deepEqual([-1, 0, 1, 2, 3, 4, 5, 8].map(priority), [1, 4, 4, 3, 2, 2, 3, 4]);`,
    );
    const result = await finished(spawn(workspace, ['mutate', '--only', 'Noctil.priority', '--', 'node', 'runner.mjs']));
    expect(result.code, result.stderr + result.stdout).toBe(0);
    expect(verdicts(result.stdout).filter((line) => line.includes('first branch swap'))).toEqual([
        expect.stringMatching(/^lantern\.dt:4:7 Noctil\.priority first branch swap: .*: order untested$/),
        expect.stringMatching(/^lantern\.dt:5:7 Noctil\.priority first branch swap: .*: killed$/),
    ]);
    expect(result.stdout).toContain('Mutation summary: 12 killed, 0 survived, 1 order untested, 0 claimed, 0 stale claim, 0 invalid, 0 timeout, 0 error.');
});

test('tests enum and bound union claims, reports model callers, and uses one baseline for the context', async () => {
    const annotated = `context Mycel {
  enum Trail { Fresh Faded }
  union Spore { Visible { ready: Bool } Hidden }
  function accepts(trail: Trail): Bool {
    match (trail) {
      Fresh => true,
      @equivalentMutation("Incoming inspections exclude faded trails")
      Faded => false
    }
  }
  function routes(spore: Spore, permit: Bool): Bool {
    match (spore) {
      @equivalentMutation("The gate normalizes visible spores")
      Visible { ready } => ready && permit,
      Hidden => false
    }
  }
  function forwards(trail: Trail): Bool { accepts(trail) }
  value Sample {
    trail: Trail
    invariant eligible { accepts(trail) }
  }
}
context Nearby {
  function accepts(flag: Bool): Bool { flag && false }
  function forwards(flag: Bool): Bool { accepts(flag) }
}`;
    const { workspace } = await project(annotated.replace(/@equivalentMutation\("[^"]*"\)/g, ''));
    const generated = path.join(workspace, 'generated');
    const contracts = path.join(workspace, 'contracts');
    const baselineGenerated = await hashes(generated);
    const baselineContracts = await hashes(contracts);
    await writeFile(path.join(workspace, 'lantern.dt'), annotated);
    const regenerate = await finished(spawn(workspace, ['generate', 'ts']));
    expect(regenerate.code, regenerate.stderr).toBe(0);
    expect(await hashes(generated)).toEqual(baselineGenerated);
    expect(await hashes(contracts)).toEqual(baselineContracts);
    await writeFile(
        path.join(workspace, 'runner.mjs'),
        `import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { accepts, routes } from './generated/Mycel.ts';
appendFileSync('runs.txt', 'run ');
assert.equal(accepts('Fresh'), true);
if (process.argv.includes('faded')) assert.equal(accepts('Faded'), false);
assert.equal(routes({ kind: 'Visible', ready: false }, true), false);
assert.equal(routes({ kind: 'Hidden' }, true), false);`,
    );
    const run = (only: string, ...testArgs: string[]) => finished(spawn(workspace, ['mutate', '--only', only, '--', 'node', 'runner.mjs', ...testArgs]));
    const accepts = await run('Mycel.accepts');
    expect(accepts.code, accepts.stderr + accepts.stdout).toBe(0);
    expect(verdicts(accepts.stdout)).toEqual([
        expect.stringMatching(/Mycel\.accepts match arm Fresh: .*: killed$/),
        expect.stringMatching(/Mycel\.accepts match arm Faded: .*: claimed$/),
    ]);
    expect(accepts.stdout).toContain('Mutation summary: 1 killed, 0 survived, 0 order untested, 1 claimed, 0 stale claim, 0 invalid, 0 timeout, 0 error.');
    expect(accepts.stdout).toContain('### Equivalent mutation claims');
    expect(accepts.stdout).toContain('Callers in hand-written code are not listed.');
    expect(accepts.stdout).toContain('- `Mycel.accepts`, `Faded`');
    expect(accepts.stdout).toContain('Change: `"false"` → `"!(false)"`');
    expect(accepts.stdout).toContain('Reason: `"Incoming inspections exclude faded trails"`');
    expect(accepts.stdout).toContain('Verdict: **claimed**');
    expect(accepts.stdout).toContain('Model callers: `lantern.dt:18:43`, `lantern.dt:21:26`');
    expect(accepts.stdout).not.toContain(practiceHint);
    expect(await readFile(path.join(workspace, 'runs.txt'), 'utf8')).toBe('run '.repeat(3));
    await writeFile(path.join(workspace, 'runs.txt'), '');
    const context = await run('Mycel');
    expect(context.code, context.stderr + context.stdout).toBe(1);
    expect(verdicts(context.stdout)).toEqual([
        expect.stringMatching(/Mycel\.accepts match arm Fresh: .*: killed$/),
        expect.stringMatching(/Mycel\.accepts match arm Faded: .*: claimed$/),
        expect.stringMatching(/Mycel\.routes match arm Visible: .*: stale claim$/),
        expect.stringMatching(/Mycel\.routes match arm Hidden: .*: killed$/),
        expect.stringMatching(/Mycel\.routes && operand: "ready" .*: killed$/),
        expect.stringMatching(/Mycel\.routes && operand: "permit" .*: survived$/),
    ]);
    expect(context.stdout).toContain('Mutation summary: 3 killed, 1 survived, 0 order untested, 1 claimed, 1 stale claim, 0 invalid, 0 timeout, 0 error.');
    expect(context.stdout).toContain('- `Mycel.routes`, `Visible`');
    expect(context.stdout).toContain('Verdict: **stale claim**. Remove the @equivalentMutation annotation.');
    expect(context.stdout).toContain('Model callers: none');
    expect(await readFile(path.join(workspace, 'runs.txt'), 'utf8')).toBe('run '.repeat(7));
    const stale = await run('Mycel.accepts', 'faded');
    expect(stale.code, stale.stderr + stale.stdout).toBe(1);
    expect(stale.stdout).toContain('Mutation summary: 1 killed, 0 survived, 0 order untested, 0 claimed, 1 stale claim, 0 invalid, 0 timeout, 0 error.');
    expect(stale.stdout.trimEnd().split('\n').at(-1)).toBe(practiceHint);
});

test('tests a ternary and each value of a union match with field bindings', async () => {
    const { workspace } = await project();
    await writeFile(
        path.join(workspace, 'runner.mjs'),
        `
import assert from 'node:assert/strict';
import { rating } from './generated/Noctil.ts';
assert.equal(rating({ kind: 'Lit', steady: true }), 2);
assert.equal(rating({ kind: 'Lit', steady: false }), 1);
assert.equal(rating({ kind: 'Dim' }), 1);
assert.equal(rating({ kind: 'Dark' }), 1);
`,
    );
    const result = await finished(spawn(workspace, ['mutate', '--only', 'Noctil.rating', '--', 'node', 'runner.mjs']));
    expect(result.code, result.stderr + result.stdout).toBe(0);
    expect(verdicts(result.stdout)).toEqual([
        expect.stringMatching(/ternary condition: .* → "\(true\)": killed$/),
        expect.stringMatching(/ternary condition: .* → "\(false\)": killed$/),
        expect.stringMatching(/match arm Lit: "steady" → "!\(steady\)": killed$/),
        expect.stringMatching(/match arm Dim: .* → .*: killed$/),
        expect.stringMatching(/match arm Dark: .* → .*: killed$/),
    ]);
});

test('requires a passing baseline that loaded the target', async () => {
    const { workspace } = await project();
    const run = async (...command: string[]) => finished(spawn(workspace, mutationArgs(command)));
    await writeFile(path.join(workspace, 'runner.mjs'), "import './generated/index.js'; process.exitCode = 7;");
    const baseline = await run('node', 'runner.mjs');
    expect(baseline.code).toBe(3);
    expect(baseline.stderr).toContain('Mutation baseline failed: the test command exited with code 7');
    const unloaded = await run('node', '-e', 'process.exit(0)');
    expect(unloaded.code).toBe(3);
    expect(unloaded.stderr).toContain('the preload did not serve generated/Noctil.ts');
    expect(verdicts(unloaded.stdout)).toEqual([]);
    const missingCommand = await run('missing-domaintrail-test-command');
    expect(missingCommand.code).toBe(3);
    expect(missingCommand.stderr).toContain('could not start missing-domaintrail-test-command');
});

test('classifies a thrown decision invariant violation in a mutant and in the baseline', async () => {
    const { workspace } = await project(`context Noctil {
        function withinLimit(value: Int): Bool { value <= 10 }
        id MeterId: UUID
        aggregate Meter {
            id: MeterId
            value: Int
            invariant cap { withinLimit(value) }
            create command start(id: MeterId, value: Int) changes id, value
        }
    }`);
    const file = path.join(workspace, 'light.test.mjs');
    await configureSelection(workspace, 'node', ['light.test.mjs']);
    const writeTest = (value: number) =>
        writeFile(
            file,
            `import { test } from 'node:test';
import { Noctil, ok } from './generated/index.js';
const start = Noctil.decideStartMeter(({ id, value }) => ok({ Meter: { set: { id, value }, events: {} } }));
test('start a meter', () => { start({ id: 'meter', value: ${value} }); });`,
        );
    const args = ['mutate', '--only', 'Noctil.withinLimit'];
    await writeTest(10);
    const mutant = await finished(spawn(workspace, args));
    expect(verdicts(mutant.stdout)).toContainEqual(expect.stringMatching(/comparison boundary: .*: killed \(light.test.mjs\)$/));
    expect(mutant.stdout).toContain('0 error.');

    await writeTest(11);
    const baseline = await finished(spawn(workspace, args));
    expect(baseline.code).toBe(3);
    expect(baseline.stderr).toContain('Mutation baseline failed for light.test.mjs');
    expect(baseline.stderr).toContain("DomainTrail invariant violated: Noctil.Meter.start outcome 'Meter' violates cap.");
    expect(verdicts(baseline.stdout)).toEqual([]);
});

test('lists every mismatched generated file before running the baseline', async () => {
    const { workspace } = await project();
    const missing = path.join(workspace, 'generated', 'index.ts');
    const stale = path.join(workspace, 'generated', 'Noctil.ts');
    await rm(missing);
    await writeFile(stale, (await readFile(stale, 'utf8')) + '\n');
    await rm(path.join(workspace, 'contracts'), { recursive: true });
    await symlink('absent-contracts', path.join(workspace, 'contracts'));
    const result = await finished(spawn(workspace, mutationArgs(['node', '-e', 'console.log("baseline ran")'])));
    expect(result.code).toBe(3);
    expect(result.stderr).toContain('missing: generated/index.ts');
    expect(result.stderr).toContain('stale: generated/Noctil.ts');
    expect(result.stderr).toContain('linked: contracts/index.ts');
    expect(result.stderr).toContain('Run dt generate ts');
    expect(result.stdout).toBe('');
});

test('exits three when one mutation times out and the others are killed', async () => {
    const { workspace } = await project();
    await writeFile(
        path.join(workspace, 'runner.mjs'),
        `
import assert from 'node:assert/strict';
import { shines } from './generated/Noctil.ts';
assert.equal(shines('Jade', '灯🌙'), false);
assert.equal(shines('Slate', '灯🌙'), false);
if (!shines('Amber', '灯🌙')) setInterval(() => {}, 1000);
`,
    );
    const result = await finished(spawn(workspace, mutationArgs(['node', 'runner.mjs'], ['--timeout', '1'])));
    expect(result.code, result.stderr + result.stdout).toBe(3);
    expect(verdicts(result.stdout)).toEqual([expect.stringMatching(/: timeout$/), expect.stringMatching(/: killed$/), expect.stringMatching(/: killed$/)]);
    expect(result.stdout).toContain('Mutation summary: 2 killed, 0 survived, 0 order untested, 0 claimed, 0 stale claim, 0 invalid, 1 timeout, 0 error.');
});

const amberClaim = MODEL.replace('Amber => label', '@equivalentMutation("The gate handles amber") Amber => label');

test('reports a signal as an error even for a claim, continues to the next mutation, and gives errors precedence', async () => {
    const { workspace } = await project(amberClaim);
    await writeFile(
        path.join(workspace, 'runner.mjs'),
        `
import { shines } from './generated/Noctil.ts';
if (!shines('Amber', '灯🌙')) process.kill(process.pid, 'SIGTERM');
`,
    );
    const result = await finished(spawn(workspace, mutationArgs(['node', 'runner.mjs'])));
    expect(result.code).toBe(3);
    expect(verdicts(result.stdout), result.stderr + result.stdout).toEqual([
        expect.stringMatching(/: error \(the test command died from SIGTERM\)$/),
        expect.stringMatching(/: survived$/),
        expect.stringMatching(/: survived$/),
    ]);
    expect(result.stdout).toContain('Mutation summary: 0 killed, 2 survived, 0 order untested, 0 claimed, 0 stale claim, 0 invalid, 0 timeout, 1 error.');
    expect(result.stdout).toContain('Verdict: **error**');
});

test('exits zero when every mutant is killed and never counts a run that skipped the module', async () => {
    const { dir, workspace } = await project();
    const runner = path.join(workspace, 'runner.mjs');
    await writeFile(
        runner,
        `
import assert from 'node:assert/strict';
import { shines } from './generated/Noctil.ts';
assert.equal(shines('Amber', '灯🌙'), true);
assert.equal(shines('Jade', '灯🌙'), false);
assert.equal(shines('Slate', '灯🌙'), false);
`,
    );
    const killed = await finished(spawn(workspace, mutationArgs(['node', 'runner.mjs'])));
    expect(killed.code).toBe(0);
    expect(verdicts(killed.stdout)).toEqual(Array.from({ length: 3 }, () => expect.stringMatching(/: killed$/)));
    await writeFile(
        runner,
        `
import { existsSync, writeFileSync } from 'node:fs';
const ran = process.env.DT_TEST_PROBE;
if (existsSync(ran)) {
    process.exitCode = 1;
} else {
    await import('./generated/Noctil.ts');
    writeFileSync(ran, '');
}
`,
    );
    const skipped = await finished(spawn(workspace, mutationArgs(['node', 'runner.mjs']), { ...process.env, DT_TEST_PROBE: path.join(dir, 'baseline-ran') }));
    expect(skipped.code).toBe(3);
    expect(verdicts(skipped.stdout)).toEqual([
        expect.stringMatching(/: error \(the preload did not serve generated\/Noctil\.ts/),
        expect.stringMatching(/: error \(the preload did not serve generated\/Noctil\.ts/),
        expect.stringMatching(/: error \(the preload did not serve generated\/Noctil\.ts/),
    ]);
});

async function waitingProject({ baseline = false, exit = false } = {}) {
    const { dir, workspace } = await project(amberClaim);
    const probe = path.join(dir, 'running.json');
    await writeFile(
        path.join(workspace, 'runner.mjs'),
        `
import { spawn } from 'node:child_process';
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { shines } from './generated/Noctil.ts';
if (${baseline} || !shines('Amber', '灯🌙')) {
    const descendant = spawn(process.execPath, ['-e', ${JSON.stringify(`
        const { writeFileSync } = require('node:fs');
        const probe = process.env.DT_TEST_PROBE;
        writeFileSync(probe + '.descendant-ready', '');
        setTimeout(() => writeFileSync(probe + '.descendant-survived', ''), 1600);
    `)}], { stdio: 'ignore' });
    const probe = process.env.DT_TEST_PROBE;
    while (!existsSync(probe + '.descendant-ready')) await new Promise(resolve => setTimeout(resolve, 10));
    writeFileSync(probe + '.tmp', JSON.stringify({ pid: Number(process.env.DT_TEST_GROUP_PID ?? process.pid), overlay: process.env.DT_MUTATION_OVERLAY }));
    renameSync(probe + '.tmp', probe);
    if (${exit}) descendant.unref();
    else setInterval(() => {}, 1000);
}
`,
    );
    return { workspace, probe };
}

interface RunningTest {
    pid: number;
    overlay: string;
}

function killGroup(pid: number): void {
    try {
        process.kill(-pid, 'SIGKILL');
    } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error;
    }
}

const readProbe = async (probe: string): Promise<RunningTest> => JSON.parse(await readFile(probe, 'utf8'));

const shellRunner = ['bash', '-c', 'DT_TEST_GROUP_PID=$$ node runner.mjs; exit $?'];

async function denyGroupKill(workspace: string, probe: string, when: 'repeat' | 'first'): Promise<NodeJS.ProcessEnv> {
    await writeFile(
        path.join(workspace, 'kill.mjs'),
        `
import { existsSync, readFileSync } from 'node:fs';
const kill = process.kill;
const stopped = new Set();
process.kill = (pid, signal) => {
    const probe = ${JSON.stringify(probe)};
    if (pid >= 0 || signal !== 'SIGKILL' || !existsSync(probe) || JSON.parse(readFileSync(probe, 'utf8')).pid !== -pid) {
        return kill(pid, signal);
    }
    if (${when === 'first'} || stopped.has(pid)) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    const result = kill(pid, signal);
    stopped.add(pid);
    return result;
};
`,
    );
    return { ...process.env, DT_TEST_PROBE: probe, NODE_OPTIONS: '--import=./kill.mjs' };
}

async function waitFor(check: () => boolean | Promise<boolean>, timeout: number): Promise<boolean> {
    const deadline = performance.now() + timeout;
    do {
        if (await check()) return true;
        await Bun.sleep(25);
    } while (performance.now() < deadline);
    return false;
}

async function expectDescendantStopped(probe: string): Promise<void> {
    const ready = await stat(`${probe}.descendant-ready`);
    await Bun.sleep(Math.max(0, ready.mtimeMs + 1850 - Date.now()));
    expect(await Bun.file(`${probe}.descendant-survived`).exists()).toBe(false);
}

test.each(['baseline', 'mutation'] as const)('reports a %s timeout when a repeated group kill would fail with EPERM', async (phase) => {
    const baseline = phase === 'baseline';
    const { workspace, probe } = await waitingProject({ baseline });
    const env = await denyGroupKill(workspace, probe, 'repeat');
    const before = await hashes(workspace);
    const result = await finished(spawn(workspace, mutationArgs(shellRunner, ['--timeout', '1']), env));
    expect(await Bun.file(probe).exists(), result.stderr + result.stdout).toBe(true);
    const running = await readProbe(probe);
    try {
        if (baseline) {
            expect(result.code).toBe(3);
            expect(result.stderr).toContain('Mutation baseline failed: the test command timed out.');
            expect(verdicts(result.stdout)).toEqual([]);
        } else {
            expect(result.code).toBe(1);
            expect(verdicts(result.stdout)).toEqual([
                expect.stringMatching(/: timeout$/),
                expect.stringMatching(/: survived$/),
                expect.stringMatching(/: survived$/),
            ]);
            expect(result.stdout).toContain(
                'Mutation summary: 0 killed, 2 survived, 0 order untested, 0 claimed, 0 stale claim, 0 invalid, 1 timeout, 0 error.',
            );
            expect(result.stdout).toContain('Verdict: **timeout**');
        }
        await expectDescendantStopped(probe);
        await expectTempRemoved(running.overlay);
        expect(await hashes(workspace)).toEqual(before);
    } finally {
        killGroup(running.pid);
    }
});

test.each(['allowed', 'denied'] as const)('handles a live child after shell exit when the group kill is %s', async (permission) => {
    const { workspace, probe } = await waitingProject({ exit: true });
    const env = permission === 'allowed' ? { ...process.env, DT_TEST_PROBE: probe } : await denyGroupKill(workspace, probe, 'first');
    const result = await finished(spawn(workspace, mutationArgs(shellRunner), env));
    const running = await readProbe(probe);
    const descendantSurvived = Bun.file(`${probe}.descendant-survived`);
    try {
        if (permission === 'allowed') {
            expect(result.code).toBe(1);
            await expectDescendantStopped(probe);
        } else {
            expect(result.code).toBe(3);
            expect(verdicts(result.stdout)[0]).toContain("error (could not stop the test command's process group: kill EPERM)");
            expect(await waitFor(() => descendantSurvived.exists(), 3000)).toBe(true);
        }
    } finally {
        // The marker is written on the descendant’s way out. Its process group can already be gone.
        if (!(await descendantSurvived.exists())) killGroup(running.pid);
    }
});

test.each(['SIGINT', 'SIGKILL'] as const)('leaves workspace hashes unchanged after %s during a mutation', async (signal) => {
    const { workspace, probe } = await waitingProject();
    const before = await hashes(workspace);
    const child = spawn(workspace, mutationArgs(['node', 'runner.mjs']), { ...process.env, DT_TEST_PROBE: probe });
    const done = finished(child);
    let running: RunningTest | undefined;
    try {
        expect(await waitFor(() => Bun.file(probe).exists(), 10_000)).toBe(true);
        running = await readProbe(probe);
        child.kill(signal);
        const code = await child.exited;
        if (signal === 'SIGINT') {
            expect(code).toBe(130);
            await expectTempRemoved(running.overlay);
            await expectDescendantStopped(probe);
        } else {
            expect(child.signalCode).toBe('SIGKILL');
        }
        expect(await hashes(workspace)).toEqual(before);
    } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        running ??= await readProbe(probe).catch(() => undefined);
        if (running) {
            killGroup(running.pid);
            await rm(path.dirname(running.overlay), { recursive: true, force: true });
        }
        await done;
    }
});

test('prints ready verdicts and stops every active process group on SIGINT', async () => {
    const { dir, workspace } = await project(MODEL.replace('  function plain', '  function spare(flag: Bool): Bool { flag ? true : false }\n  function plain'));
    await configureSelection(workspace, 'bun', ['interrupt.test.ts']);
    await writeFile(
        path.join(workspace, 'interrupt.test.ts'),
        `import { test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { shines, spare } from './generated/Noctil.ts';
test('waits when a grouped arm changes', async () => {
    if (!spare(true) || spare(false)) writeFileSync(process.env.DT_TEST_PROBE + '.extra', '');
    const color = ['Amber', 'Jade', 'Slate'].find(color => shines(color, '灯🌙') !== (color === 'Amber'));
    if (!color) return;
    const probe = process.env.DT_TEST_PROBE + '.' + color;
    if (color === 'Amber') {
        while (!existsSync(process.env.DT_TEST_PROBE + '.Jade')) await Bun.sleep(10);
        throw new Error('Amber killed');
    }
    spawn('node', ['-e', ${JSON.stringify(`
        const { writeFileSync } = require('node:fs');
        const probe = process.argv[1];
        writeFileSync(probe + '.descendant-ready', '');
        setTimeout(() => writeFileSync(probe + '.descendant-survived', ''), 1600);
    `)}, probe], { stdio: 'inherit' }).unref();
    while (!existsSync(probe + '.descendant-ready')) await Bun.sleep(10);
    writeFileSync(probe + '.tmp', JSON.stringify({ pid: process.pid, overlay: process.env.DT_MUTATION_OVERLAY }));
    renameSync(probe + '.tmp', probe);
    await Bun.sleep(20_000);
});`,
    );
    const probe = path.join(dir, 'running');
    const probes = [`${probe}.Jade`, `${probe}.Slate`];
    const child = spawn(workspace, ['mutate', '--only', 'Noctil', '--jobs', '2'], { ...process.env, DT_TEST_PROBE: probe });
    let stdout = '';
    const readOutput = async () => {
        const decoder = new TextDecoder();
        for await (const chunk of child.stdout) stdout += decoder.decode(chunk, { stream: true });
        stdout += decoder.decode();
    };
    const done = Promise.all([child.exited, readOutput(), new Response(child.stderr).text()]);
    try {
        for (const file of probes) expect(await waitFor(() => Bun.file(file).exists(), 6000)).toBe(true);
        expect(await waitFor(() => verdicts(stdout).length > 0, 1000)).toBe(true);
        expect(verdicts(stdout)).toEqual([expect.stringMatching(/match arm Amber: .*: killed \(interrupt.test.ts\)$/)]);
        child.kill('SIGINT');
        const [code, , stderr] = await done;
        expect(code, stderr + stdout).toBe(130);
        expect(stdout).not.toContain('Mutation summary:');
        expect(await Bun.file(`${probe}.extra`).exists()).toBe(false);
        for (const file of probes) {
            await expectTempRemoved((await readProbe(file)).overlay);
            await expectDescendantStopped(file);
        }
    } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGINT');
        await done;
        for (const file of probes) {
            const running = await readProbe(file).catch(() => undefined);
            if (running) killGroup(running.pid);
        }
    }
});

const REQUIRES_MODEL = `context Noctil {
  function close(n: Int): Bool { n > 0 ? true : false }
  id OrderId: UUID
  error Refused { amount: Int }
  error NotReady
  aggregate Order {
    id: OrderId
    state Open
    state Held
    state Closed
    create command open(id: OrderId, amount: Int) -> Open
      requires positive { amount > 0 } else Refused
      changes id = id
    command close(amount: Int, ready: Bool, finish: Bool) Open | Held -> Closed
      requires positive { amount > 0 } else Refused
      requires small { amount < 100 } else Refused
      requires always { true } else NotReady
      requires supplied "Caller supplies the check" @externalCheck("Uses an external service") else NotReady
      requires ready { ready } else NotReady
      requires last { finish } else NotReady
    command hold(amount: Int) Open -> Held
      requires enough { amount > 10 } else Refused
  }
  id SiteId: UUID
  aggregate Site {
    id: SiteId
    name: String
    state Active
    state Paused
    command suspend() requires named { name != "" } else NotReady
    kind Store {
      code: String
      create command registerStore(id: SiteId, name: String, code: String) {
        outcome registered: -> Active changes id = id, name = name, code = code
      }
      on suspend {
        requires local { code != "" } else NotReady
        outcome suspended: Active -> Paused
      }
    }
    kind Center {
      docks: Int
      create command registerCenter(id: SiteId, name: String, docks: Int) {
        outcome registered: -> Active changes id = id, name = name, docks = docks
      }
      on suspend {
        requires local { docks < 50 } else NotReady
        outcome suspended: Active -> Paused
      }
    }
  }
}`;

async function requiresProject(runner: 'bun' | 'node') {
    const { workspace } = await project(REQUIRES_MODEL, runner);
    await linkTesting(workspace);
    const name = 'commands.test.mjs';
    const modelBasedFile = 'model-only.test.mjs';
    await configureSelection(workspace, runner, [name, modelBasedFile]);
    await writeFile(
        path.join(workspace, name),
        `import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as domain from './generated/Noctil.js';
import { ok } from './generated/_runtime.js';
import { Noctil as suites, register } from './contracts/index.js';
register(suites.contract({ Order: { open() { throw new Error('generated contract ran'); } } }, { declared: { Noctil: { CloseOrderCommand: { supplied: () => true } } } }));
test('rejects an invalid factory input before calling its handler', () => {
    const open = domain.decideOpenOrder(({ id }) => ok({ Open: { set: { id }, events: {} } }));
    let reads = 0;
    assert.deepEqual(open({ id: 'order', get amount() { reads++; return 0; } }), {
        ok: false, error: { type: 'Noctil.Refused', amount: 0 },
    });
    assert.equal(reads, 2); // Condition and error payload.
});
test('checks close from both source states', () => {
    const check = domain.checkCloseOrderRequiresWith({ supplied: () => true });
    assert.equal(check({ id: 'order', state: 'Open' }, { amount: 0, ready: false, finish: true }), 'positive');
    check({ id: 'order', state: 'Held' }, { amount: 1, ready: false, finish: true });
});
test('checks the applicable on case', () => {
    assert.equal(domain.checkSuspendSiteRequires({ id: 'site', kind: 'Store', state: 'Active', name: 'Site', code: '' }), 'Store_local');
});
test('checks the command namesake function', () => {
    assert.equal(domain.close(0), false);
    assert.equal(domain.close(1), true);
});
`,
    );
    await writeFile(
        path.join(workspace, modelBasedFile),
        `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelBased, pureAdapter } from 'domaintrail/testing';
import { Noctil } from './contracts/index.js';
import { checkOpenOrderRequires, checkHoldOrderRequires } from './generated/Noctil.js';
test('uses the original requirements inside generated model-based checks', async () => {
    const spec = Noctil.OrderModelSpec;
    let calls = 0;
    const extended = { ...spec, checks: {}, commands: { open: spec.commands.open, hold: spec.commands.hold } };
    const adapter = pureAdapter({ open({ id, amount }) {
        calls++;
        assert.equal(checkOpenOrderRequires({ id, amount: 0 }), 'positive');
        assert.equal(checkHoldOrderRequires({ id, state: 'Open' }, { amount: 0 }), 'enough');
        if (amount <= 0) return { ok: false, error: { type: 'Noctil.Refused', amount } };
        return { ok: true, value: { Open: { aggregate: { id, state: 'Open' }, events: {} } } };
    }, hold(before, { amount }) {
        if (amount <= 10) return { ok: false, error: { type: 'Noctil.Refused', amount } };
        return { ok: true, value: { Held: { aggregate: { ...before, state: 'Held' }, events: {} } } };
    } }, extended);
    await modelBased(extended, adapter, { runs: 30, maxCommands: 3, property: 'sequences', seed: 42 });
    assert.ok(calls > 0);
});
`,
    );
    const run = (only: string, ...args: string[]) => finished(spawn(workspace, ['mutate', '--only', only, ...args]));
    return { workspace, name, modelBasedFile, run };
}

function closeRequirementVerdicts(killDetail = '') {
    return [
        expect.stringContaining(`requires clause positive: "amount > 0" → "true": killed${killDetail}`),
        expect.stringMatching(/requires clause small: .*: survived \(no selected test violated the clause\)$/),
        expect.stringMatching(
            /requires clause ready: .*: survived \(a selected test violated the clause but passed without it. Check the assertion on the result.\)$/,
        ),
        expect.stringMatching(/requires clause last: .*: no coverage$/),
    ];
}

test.each(['bun', 'node'] as const)('%s mutates reached requires clauses and reports the baseline evidence', async (runner) => {
    const { workspace, run } = await requiresProject(runner);
    const generatedHashes = () => Promise.all(['generated', 'contracts'].map((dir) => hashes(path.join(workspace, dir))));
    const before = await generatedHashes();
    const context = await run('Noctil', '--jobs', '2');
    expect(context.code, context.stdout + context.stderr).toBe(1);
    const close = verdicts(context.stdout).filter((line) => line.includes('Noctil.Order.close'));
    expect(close).toEqual(closeRequirementVerdicts(' (commands.test.mjs)'));
    expect(verdicts(context.stdout).filter((line) => line.includes('Noctil.Order.open'))).toEqual([
        expect.stringMatching(/Noctil.Order.open requires clause positive: .*: killed \(commands.test.mjs\)$/),
    ]);
    expect(context.stdout).toContain(
        'Not tried: 1 requires clause in Noctil.Order.hold. No selected test called its generated check. A hand-written implementation may enforce the rules itself.',
    );
    expect(context.stdout.match(/Skipped generated contract and rule scenario suites/g)).toHaveLength(1);
    expect(context.stdout).toContain(ranModelBased);
    expect(context.stdout).toContain('Mutation summary: 5 killed, 3 survived, 2 no coverage');

    expect(await generatedHashes()).toEqual(before);
});

test.each(['bun', 'node'] as const)('%s uses explicit test command records for requires clauses', async (runner) => {
    const { workspace, name, modelBasedFile, run } = await requiresProject(runner);
    const explicit = runner === 'bun' ? ['bun', 'test'] : ['node', '--test'];
    const command = await run('Noctil.Order.close', '--', ...explicit, `./${name}`);
    expect(command.code, command.stdout + command.stderr).toBe(1);
    expect(verdicts(command.stdout)).toEqual(closeRequirementVerdicts());
    expect(command.stdout).toContain('Mutation summary: 1 killed, 2 survived, 1 no coverage');
    const unused = await run('Noctil.Order.hold', '--', ...explicit, `./${modelBasedFile}`);
    expect(unused.code, unused.stdout + unused.stderr).toBe(0);
    expect(unused.stdout).toContain('No mutation was tried.');
    expect(unused.stdout).toContain('Not tried: 1 requires clause in Noctil.Order.hold.');
    expect(unused.stdout).not.toContain('Mutation summary:');

    const mixedFile = 'model-and-hand-written.test.mjs';
    await writeFile(
        path.join(workspace, mixedFile),
        `import './${modelBasedFile}';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkOpenOrderRequires } from './generated/Noctil.js';
test('accepts valid factory input', () => assert.equal(checkOpenOrderRequires({ id: 'order', amount: 1 }), undefined));
`,
    );
    const suspended = await run('Noctil.Order.open', '--', ...explicit, `./${mixedFile}`);
    expect(suspended.code, suspended.stdout + suspended.stderr).toBe(1);
    expect(verdicts(suspended.stdout)).toEqual([
        expect.stringMatching(/Noctil.Order.open requires clause positive: .*: survived \(no selected test violated the clause\)$/),
    ]);
});

test.each(['bun', 'node'] as const)('%s selects requires clauses by aggregate and keeps function targets distinct', async (runner) => {
    const { run } = await requiresProject(runner);
    const aggregate = await run('Noctil.Site', '--jobs', '2');
    expect(aggregate.code, aggregate.stdout + aggregate.stderr).toBe(1);
    expect(verdicts(aggregate.stdout)).toEqual([
        expect.stringMatching(/Noctil.Site.suspend requires clause named: .*: survived \(no selected test violated the clause\)$/),
        expect.stringMatching(/Noctil.Site.suspend requires clause Store.local: .*: killed \(commands.test.mjs\)$/),
        expect.stringMatching(/Noctil.Site.suspend requires clause Center.local: .*: no coverage$/),
    ]);

    const functionOnly = await run('Noctil.close');
    expect(functionOnly.code, functionOnly.stdout + functionOnly.stderr).toBe(0);
    expect(verdicts(functionOnly.stdout)).toEqual(
        Array.from({ length: 2 }, () => expect.stringMatching(/Noctil.close ternary condition: .*: killed \(commands.test.mjs\)$/)),
    );
    expect((await run('Noctil.Site.missing')).code).toBe(3);
});

test('ignores optional transition commas removed by formatting when selecting changed commands', async () => {
    const { workspace } = await project(`context Review {
  id TaskId: UUID
  error Refused
  aggregate Task {
    id: TaskId
    state Open
    state Held
    command toggle(n: Int) Open -> Held, Held -> Open
      requires positive { n > 0 } else Refused
  }
}`);
    const base = revision(workspace);
    const formatted = await finished(spawn(workspace, ['fmt']));
    expect(formatted.code, formatted.stderr).toBe(0);
    expect(await readFile(path.join(workspace, 'lantern.dt'), 'utf8')).toMatch(/Open -> Held\n\s+Held -> Open/);
    const generated = await finished(spawn(workspace, ['generate', 'ts']));
    expect(generated.code, generated.stderr).toBe(0);

    const result = await finished(spawn(workspace, ['mutate', '--changed', base, '--', 'node', '-e', 'process.exit(9)']));
    expect(result.stdout).toContain('Selected commands: none');
    expect(result.code, result.stdout + result.stderr).toBe(0);
});

test('selects whole changed commands and reports clauses removed from surviving and deleted commands', async () => {
    const original = `context Review {
  id TaskId: UUID
  error Refused
  aggregate Task {
    id: TaskId
    state Open
    command add(n: Int) Open -> Open
      requires lower { n > 0 } else Refused
    command edit(n: Int) Open -> Open
      requires lower { n > 0 } else Refused
      requires upper { n < 10 } else Refused
    command reorder(n: Int) Open -> Open
      requires lower { n > 0 } else Refused
      requires upper { n < 10 } else Refused
    command drop(n: Int) Open -> Open
      requires last { n > 0 } else Refused
    command gone(n: Int) Open -> Open
      requires removed { n > 0 } else Refused
    command same(n: Int "old parameter") "old command" Open -> Open
      requires lower "old clause" { n > 0 } else Refused
  }
}`;
    const { workspace } = await project(original);
    const base = revision(workspace);
    const lower = 'requires lower { n > 0 } else Refused';
    const upper = 'requires upper { n < 10 } else Refused';
    await writeFile(
        path.join(workspace, 'lantern.dt'),
        original
            .replace(`command add(n: Int) Open -> Open\n      ${lower}`, `command add(n: Int) Open -> Open\n      ${lower}\n      ${upper}`)
            .replace('command edit(n: Int) Open -> Open\n      requires lower { n > 0 }', 'command edit(n: Int) Open -> Open\n      requires lower { n >= 1 }')
            .replace(
                `command reorder(n: Int) Open -> Open\n      ${lower}\n      ${upper}`,
                `command reorder(n: Int) Open -> Open\n      ${upper}\n      ${lower}`,
            )
            .replace('      requires last { n > 0 } else Refused\n', '')
            .replace('    command gone(n: Int) Open -> Open\n      requires removed { n > 0 } else Refused\n', '')
            .replaceAll('"old', '"new')
            .replace('    command same', '    /// A description\n    command same')
            .replace('{ n > 0 } else Refused\n  }', '{\n        n > 0\n      } else Refused\n  }'),
    );
    await writeFile(
        path.join(workspace, 'runner.mjs'),
        `import { checkAddTaskRequires, checkEditTaskRequires, checkReorderTaskRequires } from './generated/Review.js';
const task = { id: 'task', state: 'Open' };
for (const check of [checkAddTaskRequires, checkEditTaskRequires, checkReorderTaskRequires]) check(task, { n: 1 });
`,
    );
    const generated = await finished(spawn(workspace, ['generate', 'ts']));
    expect(generated.code, generated.stderr).toBe(0);
    const run = (...args: string[]) => finished(spawn(workspace, ['mutate', '--changed', base, ...args, '--', 'node', 'runner.mjs']));
    const result = await run();
    expect(result.code, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain('Selected commands: Review.Task.add, Review.Task.drop, Review.Task.edit, Review.Task.reorder');
    expect(result.stdout).toContain('Removed clauses: Review.Task.drop (last), Review.Task.gone (removed)');
    expect(verdicts(result.stdout).map((line) => /Review.Task.(\w+) requires clause (\w+)/.exec(line)?.slice(1))).toEqual([
        ['add', 'lower'],
        ['add', 'upper'],
        ['edit', 'lower'],
        ['edit', 'upper'],
        ['reorder', 'upper'],
        ['reorder', 'lower'],
    ]);
    const removed = await run('--only', 'Review.Task.gone');
    expect(removed.code, removed.stdout + removed.stderr).toBe(0);
    expect(removed.stdout).toContain('Removed clauses: Review.Task.gone (removed)');
    expect(verdicts(removed.stdout)).toEqual([]);
});
