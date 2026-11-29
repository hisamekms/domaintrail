import { expect, test } from 'bun:test';
import { resolve } from 'node:path';
import { mkdir, mkdtemp } from 'node:fs/promises';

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
