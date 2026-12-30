import { spawn } from 'node:child_process';
import { copyFile, lstat, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MutationTestError, type MutationTestOptions, type MutationTestResult, type MutationTests } from '../cli/ports.js';

const isMissing = (error: unknown): boolean => error instanceof Error && 'code' in error && error.code === 'ENOENT';
const inside = (root: string, file: string): boolean => {
    const relative = path.relative(root, file);
    return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

async function tempParent(workspace: string): Promise<string> {
    for (const candidate of new Set([tmpdir(), '/tmp'])) {
        const dir = await realpath(candidate).catch((error: unknown) => {
            if (!isMissing(error)) throw error;
            return undefined;
        });
        // Bun 1.4 reads a space in a preload path as the start of another option.
        if (dir && !/\s/.test(dir) && !inside(workspace, dir)) return dir;
    }
    throw new MutationTestError('dt mutate needs a system temporary directory outside the workspace with no spaces in its path.');
}

async function checkGenerated(options: MutationTestOptions, workspace: string): Promise<Map<string, string>> {
    const paths = new Map<string, string>();
    const mismatches: string[] = [];
    for (const { file, content } of options.generated) {
        const relative = path.relative(options.root, file);
        const expected = path.join(workspace, relative);
        if (!inside(workspace, expected)) throw new MutationTestError(`Generated output is outside the workspace: ${relative}`);
        const mismatch = await generatedMismatch(workspace, relative, content);
        if (mismatch) mismatches.push(`  ${mismatch}: ${relative}`);
        else paths.set(file, expected);
    }
    if (mismatches.length) {
        throw new MutationTestError(['Generated files do not match:', ...mismatches, 'Run dt generate ts before dt mutate.'].join('\n'));
    }
    return paths;
}

async function generatedMismatch(workspace: string, relative: string, content: string): Promise<'missing' | 'linked' | 'stale' | undefined> {
    const expected = path.join(workspace, relative);
    let current = workspace;
    try {
        for (const part of relative.split(path.sep)) {
            current = path.join(current, part);
            const entry = await lstat(current);
            if (entry.isSymbolicLink()) return 'linked';
            if (current === expected && !entry.isFile()) return 'stale';
            if (current !== expected && !entry.isDirectory()) return 'missing';
        }
        if (!(await readFile(expected)).equals(Buffer.from(content))) return 'stale';
    } catch (error) {
        if (isMissing(error)) return 'missing';
        throw error;
    }
}

function startTest(command: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeout?: number) {
    const [program, ...args] = command;
    const start = performance.now();
    const child = spawn(program, args, { cwd, env, detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
    let timedOut = false;
    let groupStopped = false;
    let stopError: string | undefined;
    function stop() {
        // A successful SIGKILL already stops the group. On macOS a second signal can fail with EPERM while zombies remain.
        if (child.pid === undefined || groupStopped) return;
        try {
            process.kill(-child.pid, 'SIGKILL');
            groupStopped = true;
        } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'ESRCH') {
                groupStopped = true;
            } else {
                stopError = `could not stop the test command's process group: ${error instanceof Error ? error.message : String(error)}`;
            }
        }
    }
    const timer =
        timeout === undefined
            ? undefined
            : setTimeout(() => {
                  timedOut = true;
                  stop();
              }, timeout);
    const done = new Promise<MutationTestResult>((resolve) => {
        child.once('error', (error) => resolve({ kind: 'error', message: `could not start ${program}: ${error.message}` }));
        child.once('exit', (code, signal) => {
            stop(); // reap the rest of the group even if its leader has already gone
            if (stopError) resolve({ kind: 'error', message: stopError });
            else if (timedOut) resolve({ kind: 'timeout' });
            else if (code === null) resolve({ kind: 'error', message: `the test command died from ${signal}` });
            else resolve({ kind: 'exit', code, duration: performance.now() - start });
        });
    }).finally(() => clearTimeout(timer));
    return { done, stop };
}

/** Gives one mutation command its own overlay directory and runs a fresh process group for each test invocation. */
export async function withMutationTests(options: MutationTestOptions, use: (tests: MutationTests) => Promise<number>): Promise<number> {
    if (process.platform === 'win32') throw new MutationTestError('dt mutate requires POSIX process groups.');
    const workspace = await realpath(options.root);
    const generated = await checkGenerated(options, workspace);
    const generatedTs = [...generated.values()].filter((file) => file.endsWith('.ts')).map((file) => pathToFileURL(file).href);
    const parent = await tempParent(workspace);
    let dir: string | undefined;
    let interrupted = false;
    let active: ReturnType<typeof startTest> | undefined;
    const interrupt = () => {
        interrupted = true;
        active?.stop();
    };
    process.on('SIGINT', interrupt);
    let code: number;
    try {
        dir = await mkdtemp(path.join(parent, 'domaintrail-mutate-'));
        const preload = path.join(dir, 'preload.mjs');
        await copyFile(new URL('./mutation-preload.mjs', import.meta.url), preload);
        const bun = `--preload=${preload}`;
        const node = `--import=${pathToFileURL(preload).href}`;
        const env = {
            ...process.env,
            BUN_OPTIONS: [bun, process.env.BUN_OPTIONS].filter(Boolean).join(' '),
            NODE_OPTIONS: [node, process.env.NODE_OPTIONS].filter(Boolean).join(' '),
        };
        let sequence = 0;
        code = await use({
            interrupted: () => interrupted,
            run: async (targetFile, files, timeout) => {
                const target = generated.get(targetFile);
                if (!target) throw new MutationTestError('The target module is missing from the generated output.');
                const run = sequence++;
                const marker = path.join(path.dirname(preload), `loaded-${run}`);
                const manifest = path.join(path.dirname(preload), `overlay-${run}.json`);
                const modules = files.map(({ file, content }) => [generated.get(file) ?? file, content]);
                try {
                    await writeFile(manifest, JSON.stringify({ target, marker, modules, generatedTs }), { mode: 0o600 });
                    if (interrupted) return { kind: 'error', message: 'interrupted' };
                    active = startTest(options.command, options.root, { ...env, DT_MUTATION_OVERLAY: manifest }, timeout);
                    const result = await active.done;
                    active = undefined;
                    if (result.kind !== 'exit') return result;
                    const loaded = await lstat(marker).catch((error: unknown) => {
                        if (!isMissing(error)) throw error;
                        return undefined;
                    });
                    return loaded
                        ? result
                        : {
                              kind: 'error',
                              message: `the preload did not serve ${path.relative(workspace, target)}. Use a test command that loads this generated module directly through Bun or Node`,
                          };
                } finally {
                    await Promise.all([rm(manifest, { force: true }), rm(marker, { force: true })]);
                }
            },
        });
    } finally {
        try {
            if (dir) await rm(dir, { recursive: true, force: true });
        } finally {
            process.off('SIGINT', interrupt);
        }
    }
    return interrupted ? 130 : code;
}
