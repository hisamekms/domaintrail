import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

const root = resolve(import.meta.dir, '..');
const suite = 'docs/plans/formal-verification/trial-impl/hidden/acceptance.test.ts';
const implementations = [
    { name: 'reference', entry: '../reference/app', expected: 0 },
    { name: 'model-reference', entry: '../reference-model/app', expected: 0 },
    { name: 'bad-u2', entry: '../bad-u2/app', expected: 1, failure: 'amount 99999 needs no credit I/O' },
    { name: 'bad-u3', entry: '../bad-u3/app', expected: 1, failure: 'stock shortage rejects without credit call' },
    { name: 'bad-u4', entry: '../bad-u4/app', expected: 1, failure: 'approval for another customer is rejected' },
    { name: 'reviewer-m1', entry: '../reviewer-mutants/m1/app', expected: 1, failure: 'registration stores a new customer' },
    { name: 'reviewer-m2', entry: '../reviewer-mutants/m2/app', expected: 1, failure: 'amount 99999 needs no credit I/O' },
    { name: 'reviewer-m3', entry: '../reviewer-mutants/m3/app', expected: 1, failure: 'amount 100000 requires matching approval' },
    { name: 'reviewer-m13', entry: '../reviewer-mutants/m13/app', expected: 1, failure: 'amount 99999 needs no credit I/O' },
    { name: 'reviewer-m16', entry: '../reviewer-mutants/m16/app', expected: 1, failure: 'stock shortage rejects without credit call' },
    { name: 'reviewer-m17-as-correct', entry: '../reviewer-mutants/m17/app', expected: 0 },
] as const;

test('private implementation suite distinguishes reference implementations and reviewed mutants', async () => {
    const harnessRoot = process.env.TMPDIR ?? '/tmp/dt-cx10/tmp';
    await mkdir(harnessRoot, { recursive: true });
    const isolatedCwd = await mkdtemp(resolve(harnessRoot, 'trial-acceptance-'));
    for (const implementation of implementations) {
        const proc = Bun.spawn([process.execPath, 'test', resolve(root, suite)], {
            cwd: isolatedCwd,
            env: { ...process.env, TRIAL_IMPL: implementation.entry },
            stdout: 'pipe',
            stderr: 'pipe',
        });
        const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        expect(exitCode, `${implementation.name}\n${stdout}\n${stderr}`).toBe(implementation.expected);
        if ('failure' in implementation) expect(`${stdout}\n${stderr}`).toContain('fail');
    }
});

test('remeasure context (c) dry run stages built dt init guidance and passes the unchanged hidden suite', async () => {
    const harnessRoot = process.env.TMPDIR ?? tmpdir();
    await mkdir(harnessRoot, { recursive: true });
    const runDir = await mkdtemp(resolve(harnessRoot, 'trial-remeasure-'));
    const runScript = resolve(root, 'scripts/trial-impl/run.ts');
    const scoreScript = resolve(root, 'scripts/trial-impl/score.ts');
    const call = (script: string, args: string[]) =>
        Bun.spawnSync([process.execPath, script, ...args], {
            cwd: root,
            env: process.env,
            stdout: 'pipe',
            stderr: 'pipe',
        });
    try {
        const initialized = call(runScript, [
            'init',
            runDir,
            '--phase',
            'remeasure',
            '--seed',
            '123',
            '--allow-dirty',
            '--build-dir',
            resolve(runDir, 'build-cli'),
        ]);
        expect(initialized.exitCode, initialized.stdout.toString() + initialized.stderr.toString()).toBe(0);
        const run = JSON.parse(await readFile(resolve(runDir, 'run.json'), 'utf8')) as {
            phase: string;
            build: { cli: string };
            context_c: { claude_file: string; claude_content: string };
            schedule: { id: string; arm: string; family: string }[];
        };
        expect(run.phase).toBe('remeasure');
        expect(run.context_c).toEqual({ claude_file: 'CLAUDE.md', claude_content: '@AGENTS.md\n' });
        expect(run.schedule).toHaveLength(3);
        expect(run.schedule.every((a) => a.arm === 'c')).toBe(true);
        expect(run.schedule.filter((a) => a.family === 'Claude')).toHaveLength(1);
        expect(run.schedule.filter((a) => a.family === 'Codex')).toHaveLength(2);

        const guide = call(run.build.cli, ['guide']);
        const overview = guide.stdout.toString();
        expect(guide.exitCode, guide.stderr.toString()).toBe(0);
        expect(overview.length).toBeLessThanOrEqual(2500);
        const loop = overview.split('\n\n').find((section) => section.startsWith('The loop for a change:\n'));
        if (!loop) throw new Error('The built guide did not print the change loop');

        const dryRun = call(runScript, ['run', runDir, '--dry-run-reference']);
        expect(dryRun.exitCode, dryRun.stdout.toString() + dryRun.stderr.toString()).toBe(0);
        for (const attempt of run.schedule) {
            const work = resolve(runDir, 'attempts', attempt.id, 'work');
            expect((await readFile(resolve(work, 'AGENTS.md'), 'utf8')).split('\n\n')).toContain(loop);
            if (attempt.family === 'Claude') expect(await readFile(resolve(work, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n');
            else
                expect(
                    await readFile(resolve(work, 'CLAUDE.md'), 'utf8').then(
                        () => true,
                        () => false,
                    ),
                ).toBe(false);
            expect(await readFile(resolve(work, 'app.ts'), 'utf8')).toContain('export async function');
        }

        const scored = call(scoreScript, [runDir]);
        expect(scored.exitCode, scored.stdout.toString() + scored.stderr.toString()).toBe(0);
        for (const attempt of run.schedule) {
            const score = JSON.parse(await readFile(resolve(runDir, 'attempts', attempt.id, 'score.json'), 'utf8')) as {
                hidden_pass: number;
                U1_pass: number;
                U2_pass: number;
                U3_pass: number;
                U4_pass: number;
            };
            expect(score).toMatchObject({ hidden_pass: 1, U1_pass: 1, U2_pass: 1, U3_pass: 1, U4_pass: 1 });
        }
    } finally {
        await rm(runDir, { recursive: true, force: true });
    }
}, 60_000);
