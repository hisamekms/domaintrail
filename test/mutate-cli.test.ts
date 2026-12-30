import { afterEach, expect, setDefaultTimeout, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

// A fixture can start several CLI processes before it reaches the mutation assertions.
setDefaultTimeout(15_000);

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

async function project(model = MODEL) {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'domaintrail mutation fixture-')));
    dirs.push(dir);
    const workspace = path.join(dir, 'workspace');
    await mkdir(workspace);
    await Promise.all([
        writeFile(path.join(workspace, 'lantern.dt'), model),
        writeFile(path.join(workspace, 'package.json'), '{ "type": "module" }'),
        writeFile(path.join(workspace, 'domaintrail.jsonc'), JSON.stringify({ generate: { ts: { out: 'generated', tests: { out: 'contracts' } } } })),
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
    expect(verdicts(result.stdout), result.stderr + result.stdout).toEqual([
        expect.stringMatching(/^lantern\.dt:5:7 Noctil\.shines match arm Amber: .*灯🌙.* → .*: killed$/),
        'lantern.dt:8:7 Noctil.shines match arm Jade: "Jade | Slate => false" → "Slate => false, Jade => !(false)": survived',
        'lantern.dt:8:14 Noctil.shines match arm Slate: "Jade | Slate => false" → "Jade => false, Slate => !(false)": survived',
    ]);
    expect(result.stdout.trimEnd().split('\n').at(-1)).toBe(
        'Mutation summary: 1 killed, 2 survived, 0 order untested, 0 claimed, 0 stale claim, 0 invalid, 0 timeout, 0 error.',
    );
    expect(result.code).toBe(1);
    await expectTempRemoved(await readFile(probe, 'utf8'));
    expect(await hashes(workspace)).toEqual(before);
});

test('advertises the experimental command and rejects wrong usage, missing mutations and model errors', async () => {
    const { workspace } = await project();
    const run = async (...args: string[]) => finished(spawn(workspace, args));
    expect((await run('--help')).stdout).toMatch(/^ +mutate\b[^\n]*\(experimental\)/m);
    const help = await run('mutate', '--help');
    expect(help.code).toBe(0);
    for (const text of ['--only', '--timeout', 'Verdicts', 'stale claim', 'Exit codes', 'dt mutate --only Review.canProceed']) {
        expect(help.stdout).toContain(text);
    }
    expect(help.stdout).toContain('  order untested  The tests passed after swapping two first branches. This verdict has no effect on the exit code.');
    expect((await run('mutate', '--', 'bun', 'test')).code).toBe(3);
    expect((await run('mutate', '--only', 'Noctil.shines', 'node', './test.mjs')).code).toBe(3);
    expect((await run(...mutationArgs(['node'], ['--timeout', '0']))).code).toBe(3);
    for (const target of ['Noctil.absent', 'Noctil.plain']) {
        const empty = await run('mutate', '--only', target, '--', 'node');
        expect(empty.code).toBe(3);
        expect(empty.stderr).toContain(
            `No mutations found in ${target}. Looked for && and || operands, ternary and first conditions, first branch swaps, and Bool-valued enum or union match arms.`,
        );
    }
    await writeFile(path.join(workspace, 'lantern.dt'), MODEL.replace('Jade | Slate => false', 'Jade | Slate => 9'));
    const wrong = await run(...mutationArgs(['node']));
    expect(wrong.code).toBe(2);
    expect(wrong.stderr).toContain('model has errors');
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
    ]);
    expect(result.stdout.trimEnd().split('\n').at(-1)).toBe(
        'Mutation summary: 1 killed, 0 survived, 0 order untested, 0 claimed, 0 stale claim, 1 invalid, 0 timeout, 0 error.',
    );
    expect(await hashes(workspace)).toEqual(before);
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
      n > 3 && n < 8 => 3,
      else => 4
    }
  }
}`);
    await writeFile(
        path.join(workspace, 'runner.mjs'),
        `import assert from 'node:assert/strict';
import { priority } from './generated/Noctil.ts';
assert.deepEqual([-1, 0, 3, 4, 5, 8].map(priority), [1, 4, 2, 2, 3, 4]);`,
    );
    const result = await finished(spawn(workspace, ['mutate', '--only', 'Noctil.priority', '--', 'node', 'runner.mjs']));
    expect(result.code, result.stderr + result.stdout).toBe(0);
    expect(verdicts(result.stdout).filter((line) => line.includes('first branch swap'))).toEqual([
        expect.stringMatching(/^lantern\.dt:4:7 Noctil\.priority first branch swap: .*: order untested$/),
        expect.stringMatching(/^lantern\.dt:5:7 Noctil\.priority first branch swap: .*: killed$/),
    ]);
    expect(result.stdout).toContain('Mutation summary: 7 killed, 0 survived, 1 order untested, 0 claimed, 0 stale claim, 0 invalid, 0 timeout, 0 error.');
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
    try {
        if (permission === 'allowed') {
            expect(result.code).toBe(1);
            await expectDescendantStopped(probe);
        } else {
            expect(result.code).toBe(3);
            expect(verdicts(result.stdout)[0]).toContain("error (could not stop the test command's process group: kill EPERM)");
            expect(await waitFor(() => Bun.file(`${probe}.descendant-survived`).exists(), 3000)).toBe(true);
        }
    } finally {
        killGroup(running.pid);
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
