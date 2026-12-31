import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, glob, lstat, mkdtemp, open, readFile, realpath, rm, stat, writeFile, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MutationTestError, type MutationTestInvocation, type MutationTestOptions, type MutationTestResult, type MutationTests } from '../cli/ports.js';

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

// Only instrument verified generator output, and fail if the expected generator layout changes.
async function instrumentGeneratedTests(
    files: MutationTestOptions['generated'],
    generated: ReadonlyMap<string, string>,
    preload: string,
): Promise<[string, string][]> {
    const modules: [string, string][] = [];
    const specifier = JSON.stringify(pathToFileURL(preload).href);
    for (const { file, content, module, context, exports } of files) {
        if (module !== 'tests') continue;
        const mismatch = (where: string) => new MutationTestError(`Cannot instrument generated tests in ${file}: expected ${where}.`);
        let source: string;
        if (context !== undefined) {
            const suiteReturn = /^    return testing\.suite\(/gm;
            const expectedSuites = exports?.filter(({ kind, name }) => kind === 'function' && (name === 'contract' || name === 'scenarios')).length;
            if (!expectedSuites || [...content.matchAll(suiteReturn)].length !== expectedSuites) throw mismatch('the contract and scenario suite returns');
            const lines = content.split('\n');
            for (const { name, kind, line } of exports ?? []) {
                if (kind !== 'const' || !name.endsWith('ModelSpec')) continue;
                const declaration = lines[line - 1];
                if (!declaration?.startsWith(`export const ${name}: testing.ModelBasedSpec<`) || !declaration.endsWith(' = {'))
                    throw mismatch(`the declaration of ${name}`);
                lines[line - 1] += '\n    ...$dtGeneratedModelSpecMarker(testing.modelBased),';
            }
            source =
                `import { generatedModelSpecMarker as $dtGeneratedModelSpecMarker, markGeneratedSuite as $dtMarkGeneratedSuite } from ${specifier};
const $dtSuite = (...args: Parameters<typeof testing.suite>) => $dtMarkGeneratedSuite(testing.suite(...args));
` + lines.join('\n').replaceAll(suiteReturn, '    return $dtSuite(');
        } else if (path.basename(file) === '_register.ts') {
            const skipBranch = '            else if (c.skip) {';
            if (!content.includes(skipBranch)) throw mismatch('the register adapter skip branch');
            source =
                `import { skipGeneratedCase as $dtSkipGeneratedCase } from ${specifier};\n` +
                content.replace(skipBranch, '            else if ($dtSkipGeneratedCase(c)) test.skip(c.name, () => c.run());\n            else if (c.skip) {');
        } else continue;
        const copy = path.join(path.dirname(preload), `tests-${modules.length}.ts`);
        await writeFile(copy, source, { mode: 0o600 });
        modules.push([generated.get(file) ?? file, copy]);
    }
    return modules;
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

async function workspaceTestPath(workspace: string, file: string): Promise<string> {
    const absolute = path.resolve(workspace, file);
    if (inside(workspace, absolute)) {
        const resolved = await realpath(absolute);
        if (inside(workspace, resolved)) return resolved;
    }
    throw new MutationTestError(`Test file resolves outside the workspace: ${file}`);
}

async function discoverTestFiles(workspace: string, patterns: readonly string[]): Promise<string[]> {
    const files: string[] = [];
    for await (const file of glob([...patterns], { cwd: workspace })) {
        const absolute = await workspaceTestPath(workspace, file);
        if ((await stat(absolute)).isFile()) files.push(file);
    }
    if (!files.length) throw new MutationTestError("No test files match 'mutate.tests'.");
    return files.sort();
}

// The API accepts literal paths. The adapter already isolates each file in a process, so keep Node's runner in that process too.
const NODE_TEST_FILE = `
import { run } from 'node:test';
import { tap } from 'node:test/reporters';
run({ files: [process.argv[2]], isolation: 'none' })
    .on('test:summary', ({ success }) => { if (!success) process.exitCode = 1; })
    .compose(tap)
    .pipe(process.stdout);
`;

async function testCommand(invocation: MutationTestInvocation, workspace: string, nodeRunner: string, timeout?: number): Promise<readonly string[]> {
    if (invocation.kind === 'command') return invocation.command;
    const file = await workspaceTestPath(workspace, invocation.file);
    if (!(await stat(file)).isFile()) throw new MutationTestError(`Test path is no longer a file: ${invocation.file}`);
    // The default file limit depends on the baseline duration, so let that first run measure slow tests.
    return invocation.runner === 'bun' ? ['bun', 'test', '--timeout', String(Math.ceil(timeout ?? 2 ** 31 - 1)), file] : ['node', nodeRunner, file];
}

async function readTestOutput(log: FileHandle): Promise<string> {
    const { size } = await log.stat();
    const length = Math.min(size, 64 * 1024);
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await log.read(buffer, 0, length, size - length);
    return (length < size ? '[earlier test output truncated]\n' : '') + buffer.toString('utf8', 0, bytesRead).trimEnd();
}

function startTest(command: readonly string[], cwd: string, env: NodeJS.ProcessEnv, timeout?: number, log?: FileHandle) {
    const [program, ...args] = command;
    const start = performance.now();
    // A file descriptor avoids buffering output in memory or waiting for descendants to close a pipe.
    const output = log?.fd ?? 'inherit';
    const child = spawn(program, args, { cwd, env, detached: true, stdio: ['ignore', output, output] });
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
    return { done, stop, overlapped: false };
}

/** Each invocation shares its overlay and has its own records and process group. */
export async function withMutationTests(options: MutationTestOptions, use: (tests: MutationTests) => Promise<number>): Promise<number> {
    if (process.platform === 'win32') throw new MutationTestError('dt mutate requires POSIX process groups.');
    const workspace = await realpath(options.root);
    const generated = await checkGenerated(options, workspace);
    const testFiles = options.selection ? await discoverTestFiles(workspace, options.selection.tests) : [];
    const generatedTs = [...generated.values()].filter((file) => file.endsWith('.ts')).map((file) => pathToFileURL(file).href);
    const parent = await tempParent(workspace);
    let dir: string | undefined;
    let interrupted = false;
    const activityByTest = {
        skippedSuites: new Set<string | undefined>(),
        modelBasedRuns: new Set<string | undefined>(),
        standaloneExclusions: new Set<string | undefined>(),
    };
    const modelBasedBaselines = new Set<string | undefined>();
    const active = new Set<ReturnType<typeof startTest>>();
    let pendingRetries = 0;
    let activity = Promise.withResolvers<void>();
    const notify = () => {
        activity.resolve();
        activity = Promise.withResolvers<void>();
    };
    const interrupt = () => {
        interrupted = true;
        for (const invocation of active) invocation.stop();
        notify();
    };
    process.on('SIGINT', interrupt);
    let code: number;
    try {
        dir = await mkdtemp(path.join(parent, 'domaintrail-mutate-'));
        const preload = path.join(dir, 'preload.mjs');
        const nodeRunner = path.join(dir, 'node-test.mjs');
        await copyFile(new URL('./mutation-preload.mjs', import.meta.url), preload);
        const testModules = await instrumentGeneratedTests(options.generated, generated, preload);
        if (options.selection?.runner === 'node') await writeFile(nodeRunner, NODE_TEST_FILE);
        const bun = `--preload=${preload}`;
        const node = `--import=${pathToFileURL(preload).href}`;
        const env = {
            ...process.env,
            BUN_OPTIONS: [bun, process.env.BUN_OPTIONS].filter(Boolean).join(' '),
            NODE_OPTIONS: [node, process.env.NODE_OPTIONS].filter(Boolean).join(' '),
        };
        code = await use({
            interrupted: () => interrupted,
            testFiles,
            generatedTestActivity: () => activityByTest,
            async withOverlay(files, instrumented, use) {
                const overlay = await mkdtemp(path.join(path.dirname(preload), 'overlay-'));
                try {
                    const hooks = instrumented
                        ? `import { getActiveMutation as $dtGetActiveMutation, recordCall as $dtRecordCall, recordRequirement as $dtRecordRequirement } from ${JSON.stringify(pathToFileURL(preload).href)};\n`
                        : '';
                    const modules: [string, string][] = [];
                    for (const { file, content } of files) {
                        const copy = path.join(overlay, `${modules.length}.ts`);
                        await writeFile(copy, hooks + content, { mode: 0o600 });
                        modules.push([generated.get(file) ?? file, copy]);
                    }
                    const overlaid = [...modules, ...testModules];
                    return await use((invocation, timeout, variant) => run(invocation, timeout, variant, overlaid, !instrumented));
                } finally {
                    await rm(overlay, { recursive: true, force: true });
                }
            },
        });

        async function run(
            invocation: MutationTestInvocation,
            timeout: number | undefined,
            variant: string | undefined,
            modules: readonly [string, string][],
            standalone: boolean,
        ): Promise<MutationTestResult> {
            const testFile = invocation.kind === 'file' ? invocation.file : undefined;
            if (standalone && modelBasedBaselines.has(testFile)) {
                activityByTest.standaloneExclusions.add(testFile);
                return { kind: 'excluded' };
            }
            const targetFile = invocation.kind === 'command' ? invocation.target : undefined;
            const target = targetFile === undefined ? undefined : generated.get(targetFile);
            if (targetFile !== undefined && !target) throw new MutationTestError('The target module is missing from the generated output.');
            const baseline = invocation.recordCalls === true;
            let retry = false;
            async function attempt(alone: boolean): Promise<MutationTestResult> {
                const run = path.join(path.dirname(preload), randomUUID());
                const marker = target && `${run}.loaded`;
                const calls = baseline ? `${run}.calls` : undefined;
                const manifest = `${run}.json`;
                const skippedSuites = `${run}.skipped`;
                const modelBasedRuns = `${run}.model-based`;
                const incompatibleTesting = `${run}.incompatible-testing`;
                const output = invocation.kind === 'file' ? `${run}.log` : undefined;
                let log: FileHandle | undefined;
                async function runTest(): Promise<MutationTestResult> {
                    const command = await testCommand(invocation, workspace, nodeRunner, timeout);
                    if (calls) await writeFile(calls, '', { mode: 0o600 });
                    await writeFile(
                        manifest,
                        JSON.stringify({ target, marker, calls, skippedSuites, modelBasedRuns, incompatibleTesting, standalone, modules, generatedTs }),
                        { mode: 0o600 },
                    );
                    if (output) log = await open(output, 'w+', 0o600);
                    // Wait at the point of spawning so preparation and cleanup do not count as test processes.
                    while (!interrupted && (alone ? active.size : pendingRetries)) await activity.promise;
                    if (interrupted) return { kind: 'error', message: 'interrupted' };
                    const child = startTest(command, options.root, { ...env, DT_MUTATION_OVERLAY: manifest, DT_MUTATION_VARIANT: variant ?? '' }, timeout, log);
                    child.overlapped = active.size > 0;
                    for (const other of active) other.overlapped = true;
                    active.add(child);
                    const result = await child.done;
                    if (
                        !alone &&
                        !interrupted &&
                        child.overlapped &&
                        (result.kind === 'timeout' || (baseline && result.kind === 'exit' && result.code !== 0))
                    ) {
                        retry = true;
                        pendingRetries++;
                    }
                    active.delete(child);
                    notify();
                    const exists = (file: string) =>
                        stat(file).catch((error: unknown) => {
                            if (!isMissing(error)) throw error;
                        });
                    const [suitesSkipped, ranModelBased, incompatible] = await Promise.all([skippedSuites, modelBasedRuns, incompatibleTesting].map(exists));
                    if (suitesSkipped) activityByTest.skippedSuites.add(testFile);
                    if (incompatible) {
                        return { kind: 'error', message: 'update the workspace domaintrail/testing to support suspending generated model-based checks' };
                    }
                    if (ranModelBased) {
                        if (standalone) {
                            activityByTest.standaloneExclusions.add(testFile);
                            return { kind: 'excluded' };
                        }
                        activityByTest.modelBasedRuns.add(testFile);
                        if (variant === undefined) modelBasedBaselines.add(testFile);
                    }
                    if (result.kind !== 'exit') return result;
                    if (marker && target) {
                        const loaded = await lstat(marker).catch((error: unknown) => {
                            if (!isMissing(error)) throw error;
                            return undefined;
                        });
                        if (!loaded) {
                            return {
                                kind: 'error',
                                message: `the preload did not serve ${path.relative(workspace, target)}. Use a test command that loads this generated module directly through Bun or Node`,
                            };
                        }
                    }
                    if (calls && result.code === 0) return { ...result, reached: [...new Set((await readFile(calls, 'utf8')).split('\n').filter(Boolean))] };
                    return result;
                }
                try {
                    const result = await runTest().catch((error: unknown): MutationTestResult => {
                        if (error instanceof MutationTestError) return { kind: 'error', message: error.message };
                        if (invocation.kind === 'file' && isMissing(error)) return { kind: 'error', message: 'a test file or its overlay disappeared' };
                        throw error;
                    });
                    const showOutput = result.kind === 'error' || (baseline && (result.kind !== 'exit' || result.code !== 0));
                    return log && showOutput && !interrupted ? { ...result, output: await readTestOutput(log) } : result;
                } finally {
                    await log?.close();
                    await Promise.all(
                        [manifest, marker, calls, skippedSuites, modelBasedRuns, incompatibleTesting, output]
                            .filter((file) => file !== undefined)
                            .map((file) => rm(file, { force: true })),
                    );
                }
            }
            try {
                const first = await attempt(false);
                if (!retry || interrupted) return first;
                const second = await attempt(true);
                return baseline && second.kind === 'exit' && second.code === 0 ? { ...second, failedAlongside: true, output: first.output } : second;
            } finally {
                if (retry) {
                    pendingRetries--;
                    notify();
                }
            }
        }
    } finally {
        try {
            if (dir) await rm(dir, { recursive: true, force: true });
        } finally {
            process.off('SIGINT', interrupt);
        }
    }
    return interrupted ? 130 : code;
}
