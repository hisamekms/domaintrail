// Harness for the DomainTrail implementation trial packet.
// Usage: bun scripts/trial-impl/run.ts init <run-dir> --phase pilot|remeasure [--seed N] [--build-dir DIR]
//        bun scripts/trial-impl/run.ts run <run-dir> [--only ID] [--dry-run-reference]
//        bun scripts/trial-impl/run.ts status <run-dir>
import { createHash, randomUUID } from 'node:crypto';
import { chmod, cp, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { $ } from 'bun';

const REPO = path.resolve(import.meta.dir, '../..');
const PACKET = path.join(REPO, 'docs/plans/formal-verification/trial-impl');
const DIST = path.join(REPO, 'dist');
const TIMEOUT_MS = 20 * 60_000;
const MODELS = {
    Claude: {
        id: 'claude-sonnet-5-5',
        version: 'claude-sonnet-5-5 via Claude Code (claude -p)',
        settings: {
            cli: 'claude -p',
            setting_sources: 'project',
            strict_mcp_config: true,
            tools: 'Read(./**) Write(./**) Edit(./**) Glob(./**) Grep(./**) Bash(bun run typecheck) Bash(bun run test) Bash(bun test:*) Bash(dt:*)',
        },
    },
    Codex: {
        id: 'gpt-6.2-sol',
        version: 'gpt-6.2-sol via Codex CLI (codex exec)',
        settings: { cli: 'codex exec', model_reasoning_effort: 'medium', sandbox: 'workspace-write', ignore_user_config: true, ignore_rules: true },
    },
} as const;
type Family = keyof typeof MODELS;
type Arm = 'a' | 'b' | 'c';
type Phase = 'pilot' | 'remeasure';
type Scheduled = { id: string; arm: Arm; family: Family; attempt_number: number; order: number };
type Run = {
    run_id: string;
    phase: Phase;
    created_at: string;
    seed: number;
    build: { commit: string; sha256: string; cli: string; typecheck: string; typescript_version: string };
    packet: { version: string; sha256: string; files: Record<string, string> };
    context_c?: { claude_file: 'CLAUDE.md'; claude_content: '@AGENTS.md\n' };
    prompt: { version: string; sha256: string; common: string; arm_b_addendum: string };
    models: typeof MODELS;
    schedule: Scheduled[];
};

const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
function isModeRecord(value: unknown): value is { mode: string } {
    return typeof value === 'object' && value !== null && typeof Reflect.get(value, 'mode') === 'string';
}
function isRunRecord(value: unknown): value is Run {
    return typeof value === 'object' && value !== null && typeof Reflect.get(value, 'run_id') === 'string' && Array.isArray(Reflect.get(value, 'schedule'));
}
async function readRun(file: string): Promise<Run> {
    const value: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (!isRunRecord(value)) throw new Error(`${file} is not a run record`);
    return value;
}
const within = (child: string, parent: string) => child === parent || child.startsWith(`${parent}${path.sep}`);

async function repositoryAncestor(dir: string): Promise<string | undefined> {
    for (let at = dir; ; at = path.dirname(at)) {
        if (await stat(path.join(at, '.git')).catch(() => undefined)) return at;
        const parent = path.dirname(at);
        if (parent === at) return undefined;
    }
}

async function filesUnder(dir: string): Promise<string[]> {
    const out: string[] = [];
    const walk = async (at: string) => {
        for (const entry of await readdir(at, { withFileTypes: true })) {
            const file = path.join(at, entry.name);
            if (entry.isDirectory()) await walk(file);
            else if (entry.isFile()) out.push(file);
        }
    };
    await walk(dir);
    return out.sort();
}

async function treeHash(dir: string): Promise<string> {
    const rows: string[] = [];
    for (const file of await filesUnder(dir)) rows.push(`${path.relative(dir, file)}\0${sha256(await readFile(file))}`);
    return sha256(rows.join('\n'));
}

type PackageManifest = { name?: unknown; dependencies?: Record<string, string> };
function isPackageManifest(value: unknown): value is PackageManifest {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const dependencies = Reflect.get(value, 'dependencies');
    return dependencies === undefined || (typeof dependencies === 'object' && dependencies !== null && !Array.isArray(dependencies));
}

async function stageRuntimeDependencies(out: string): Promise<void> {
    const deps = ['chokidar', 'commander', 'elkjs', 'ignore', 'langium', 'picomatch', 'vscode-languageserver', 'ws'];
    const copied = new Set<string>();
    const destination = path.join(out, 'node_modules');
    const resolvePackageRoot = async (name: string, from: string): Promise<string> => {
        const candidates = [path.join(from, 'node_modules', ...name.split('/')), path.join(REPO, 'node_modules', ...name.split('/'))];
        for (const candidate of candidates) {
            try {
                const root = await realpath(candidate);
                const manifest: unknown = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
                if (isPackageManifest(manifest) && manifest.name === name) return root;
            } catch {
                // Fall through to the installed package store lookup.
            }
        }
        const storeRoot = path.join(REPO, 'node_modules/.bun');
        const prefix = `${name.startsWith('@') ? `@${name.slice(1).replace('/', '+')}` : name}@`;
        for (const store of await readdir(storeRoot)) {
            if (!store.startsWith(prefix)) continue;
            const candidate = path.join(storeRoot, store, 'node_modules', ...name.split('/'));
            try {
                const root = await realpath(candidate);
                const manifest: unknown = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
                if (isPackageManifest(manifest) && manifest.name === name) return root;
            } catch {
                // Try the next installed version.
            }
        }
        throw new Error(`cannot resolve runtime package ${name}`);
    };
    const stage = async (name: string, from: string): Promise<void> => {
        if (copied.has(name)) return;
        const source = await resolvePackageRoot(name, from);
        const manifestData: unknown = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'));
        if (!isPackageManifest(manifestData)) throw new Error(`invalid package manifest for ${name}`);
        const manifest = manifestData;
        const packageDestination = path.join(destination, ...name.split('/'));
        await mkdir(path.dirname(packageDestination), { recursive: true });
        await cp(source, packageDestination, { recursive: true, dereference: true });
        copied.add(name);
        for (const dependency of Object.keys(manifest.dependencies ?? {})) await stage(dependency, source);
    };
    for (const dep of deps) await stage(dep, REPO);
}

function random(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}
function shuffle<T>(values: T[], rnd: () => number): T[] {
    for (let i = values.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        [values[i], values[j]] = [values[j]!, values[i]!];
    }
    return values;
}

function schedule(seed: number, phase: Phase): Scheduled[] {
    const rows: Omit<Scheduled, 'order' | 'id'>[] = [];
    if (phase === 'remeasure') {
        for (const family of ['Claude', 'Codex'] as const) {
            const count = family === 'Claude' ? 1 : 2;
            for (let i = 1; i <= count; i++) rows.push({ arm: 'c', family, attempt_number: i });
        }
        return shuffle(rows, random(seed)).map((row, i) => ({
            ...row,
            order: i + 1,
            id: `remeasure-c-${row.family.toLowerCase()}-${String(row.attempt_number).padStart(2, '0')}`,
        }));
    }
    for (const arm of ['a', 'b'] as const) {
        const counts = arm === 'a' ? { Claude: 2, Codex: 1 } : { Claude: 1, Codex: 2 };
        for (const family of ['Claude', 'Codex'] as const) {
            for (let i = 1; i <= counts[family]; i++) rows.push({ arm, family, attempt_number: i });
        }
    }
    return shuffle(rows, random(seed)).map((row, i) => ({
        ...row,
        order: i + 1,
        id: `pilot-${row.arm}-${row.family.toLowerCase()}-${String(row.attempt_number).padStart(2, '0')}`,
    }));
}

async function init(dirArg: string, phase: Phase, seedArg?: string, allowDirty = false, build = true, buildDirArg?: string): Promise<void> {
    const dir = path.resolve(dirArg);
    if (within(dir, REPO)) throw new Error(`run directory must be outside every repository: ${dir}`);
    const repository = await repositoryAncestor(dir);
    if (repository) throw new Error(`run directory must be outside every repository; found ${repository}`);
    if ((await readdir(dir).catch(() => [])).length > 0) throw new Error(`run directory must be empty: ${dir}`);
    const dirty = Bun.spawnSync(['git', 'status', '--porcelain', '--untracked-files=all', '--', path.relative(REPO, PACKET)], {
        cwd: REPO,
        stdout: 'pipe',
        stderr: 'pipe',
    });
    if (dirty.exitCode !== 0) throw new Error('could not inspect packet working tree');
    if (dirty.stdout.toString().trim() && !allowDirty) throw new Error('packet tree is dirty; pass --allow-dirty to freeze these changes');
    if (await stat(path.join(dir, 'run.json')).catch(() => undefined)) throw new Error(`${dir} already contains a run`);
    const buildDir = buildDirArg ? path.resolve(buildDirArg) : DIST;
    if (buildDirArg && within(buildDir, REPO)) throw new Error(`build directory must be outside the repository: ${buildDir}`);
    if (build && buildDirArg) {
        const proc = Bun.spawnSync(['bun', 'run', 'build'], {
            cwd: REPO,
            env: { ...process.env, DOMAINTRAIL_BUILD_OUT: buildDir },
            stdout: 'pipe',
            stderr: 'pipe',
        });
        if (proc.exitCode !== 0) throw new Error(`build failed: ${proc.stdout.toString()}${proc.stderr.toString()}`);
    } else if (build) await $`bun run build`.cwd(REPO).quiet();
    const cli = path.join(buildDir, 'dt.js');
    if (!(await stat(cli).catch(() => undefined))) throw new Error(`build the CLI first; missing ${cli}`);
    const nativePackage = `typescript-${process.platform}-${process.arch}`;
    const nativeStore = (await readdir(path.join(REPO, 'node_modules/.bun'))).find((name) => name.startsWith(`@typescript+${nativePackage}@`));
    if (!nativeStore) throw new Error(`TypeScript standalone checker package not installed for ${process.platform}-${process.arch}`);
    const typecheckSource = path.join(REPO, 'node_modules/.bun', nativeStore, 'node_modules/@typescript', nativePackage, 'lib');
    const typecheckDir = path.join(dir, 'build/typecheck/lib');
    const typecheck = path.join(typecheckDir, 'tsc');
    if (!(await stat(path.join(typecheckSource, 'tsc')).catch(() => undefined)))
        throw new Error(`TypeScript standalone checker is unavailable: ${typecheckSource}`);
    const seed = Number(seedArg ?? Math.floor(Math.random() * 1_000_000_000));
    if (!Number.isSafeInteger(seed) || seed < 0) throw new Error('--seed must be a nonnegative integer');
    await mkdir(path.join(dir, 'build'), { recursive: true });
    await cp(buildDir, path.join(dir, 'build/dist'), { recursive: true });
    await stageRuntimeDependencies(path.join(dir, 'build'));
    await mkdir(path.dirname(typecheckDir), { recursive: true });
    await cp(typecheckSource, typecheckDir, { recursive: true });
    await chmod(typecheck, 0o755);
    const git = Bun.spawn(['git', 'rev-parse', 'HEAD'], { cwd: REPO, stdout: 'pipe', stderr: 'pipe' });
    const commit = (await new Response(git.stdout).text()).trim();
    if ((await git.exited) !== 0) throw new Error('could not read current git revision');
    const packetHashes: Record<string, string> = {};
    for (const file of await filesUnder(PACKET)) {
        const rel = path.relative(PACKET, file);
        if (rel === 'README.md' || rel === 'pilot-notes.md') continue;
        packetHashes[rel] = sha256(await readFile(file));
    }
    const packetDigest = sha256(JSON.stringify(packetHashes));
    const common = await readFile(path.join(PACKET, 'REQUIREMENTS.md'), 'utf8');
    const promptText = {
        version: '2',
        common: `You are implementing the supplied business requirements in TypeScript. Read REQUIREMENTS.md, ports.ts, and app.ts. Implement the use cases registerCustomer, changeEmail, and confirmOrder through those shared interfaces. Use the supplied ports for external operations. Implement the exports in the root \`app.ts\`; use the supplied model files when present. You may run bun run typecheck and bun run test in this directory. When finished, summarize the files changed and checks run.\n\nBusiness requirements:\n\n${common.trim()}`,
        arm_b_addendum: 'The `dt guide` command is available for DomainTrail documentation.',
    };
    const prompt = { ...promptText, sha256: sha256(JSON.stringify(promptText)) };
    const run: Run = {
        run_id: `${phase}-${new Date().toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`,
        phase,
        created_at: new Date().toISOString(),
        seed,
        build: {
            commit,
            sha256: sha256(
                `${await treeHash(path.join(dir, 'build/dist'))}:${await treeHash(path.join(dir, 'build/node_modules'))}:${await treeHash(typecheckDir)}`,
            ),
            cli: path.join(dir, 'build/dist/dt.js'),
            typecheck,
            typescript_version: '7.0.2',
        },
        packet: { version: '1', sha256: packetDigest, files: packetHashes },
        ...(phase === 'remeasure' && { context_c: { claude_file: 'CLAUDE.md', claude_content: '@AGENTS.md\n' } }),
        prompt,
        models: MODELS,
        schedule: schedule(seed, phase),
    };
    await mkdir(path.join(dir, 'packet'), { recursive: true });
    for (const name of ['REQUIREMENTS.md', 'ports.ts', 'app.ts']) await copyFile(path.join(PACKET, name), path.join(dir, 'packet', name));
    await cp(path.join(PACKET, 'model'), path.join(dir, 'packet/model'), { recursive: true });
    await writeFile(path.join(dir, 'run.json'), `${JSON.stringify(run, null, 2)}\n`);
    console.log(`${run.run_id}: ${run.schedule.length} attempts; seed ${seed}; packet ${packetDigest}; build ${run.build.sha256}`);
}

function promptFor(run: Run, attempt: Scheduled): string {
    return attempt.arm === 'a' ? run.prompt.common : `${run.prompt.common}\n\n${run.prompt.arm_b_addendum}`;
}

async function prepareWork(work: string, packet: string, run: Run, attempt: Scheduled): Promise<void> {
    await mkdir(work, { recursive: true });
    for (const name of ['REQUIREMENTS.md', 'ports.ts', 'app.ts']) await copyFile(path.join(packet, name), path.join(work, name));
    if (attempt.arm !== 'a') await cp(path.join(packet, 'model'), path.join(work, 'model'), { recursive: true });
    await writeFile(
        path.join(work, 'package.json'),
        `${JSON.stringify(
            {
                type: 'module',
                scripts: { typecheck: `"${run.build.typecheck}" --noEmit --project tsconfig.json`, test: 'bun test --pass-with-no-tests' },
            },
            null,
            2,
        )}\n`,
    );
    await writeFile(
        path.join(work, 'tsconfig.json'),
        `${JSON.stringify(
            {
                compilerOptions: { target: 'ES2022', module: 'Preserve', moduleResolution: 'Bundler', strict: true, noEmit: true, skipLibCheck: true },
                include: ['*.ts', 'model/**/*.ts'],
                exclude: ['**/*.test.ts', 'node_modules'],
            },
            null,
            2,
        )}\n`,
    );
    return;
}

async function installReference(work: string, arm: Arm): Promise<void> {
    if (arm === 'a') {
        await copyFile(path.join(PACKET, 'reference/domain.ts'), path.join(work, 'domain.ts'));
        await copyFile(path.join(PACKET, 'reference/app.ts'), path.join(work, 'app.ts'));
    } else {
        const ref = path.join(PACKET, 'reference-model');
        for (const name of ['app.ts', 'handlers.ts', 'verifications.ts']) {
            const text = (await readFile(path.join(ref, name), 'utf8')).replaceAll("'../model/", "'./model/").replaceAll("'../ports'", "'./ports'");
            await writeFile(path.join(work, name), text);
        }
    }
}

/** Generate the instruction file with this run's frozen CLI build, then place it at the context (c) work root. */
async function installBuiltAgentInstructions(work: string, harness: string, run: Run, claudeAttempt: boolean): Promise<void> {
    const source = path.join(harness, 'init-guidance');
    await mkdir(source, { recursive: true });
    const env = {
        ...process.env,
        DOMAINTRAIL_STATE_DIR: path.join(harness, 'init-state'),
        XDG_CACHE_HOME: path.join(harness, 'init-cache'),
        BUN_INSTALL_CACHE_DIR: path.join(harness, 'init-bun'),
        TMPDIR: path.join(harness, 'init-tmp'),
    };
    await Promise.all([env.DOMAINTRAIL_STATE_DIR, env.XDG_CACHE_HOME, env.BUN_INSTALL_CACHE_DIR, env.TMPDIR].map((dir) => mkdir(dir, { recursive: true })));
    const proc = Bun.spawnSync(['node', run.build.cli, '-r', source, 'init', '--apply', '--format', 'json'], {
        cwd: source,
        env,
        stdout: 'pipe',
        stderr: 'pipe',
    });
    if (proc.exitCode !== 0) throw new Error(`built dt init failed: ${proc.stdout.toString()}${proc.stderr.toString()}`);
    const plan: unknown = JSON.parse(proc.stdout.toString());
    if (typeof plan !== 'object' || plan === null || Reflect.get(plan, 'applied') !== true)
        throw new Error('built dt init did not create the context (c) guidance');
    await copyFile(path.join(source, 'AGENTS.md'), path.join(work, 'AGENTS.md'));
    if (claudeAttempt) {
        const claude = await readFile(path.join(source, 'CLAUDE.md'), 'utf8');
        if (claude !== run.context_c?.claude_content) throw new Error('built dt init CLAUDE.md does not match the frozen context (c) record');
        await copyFile(path.join(source, 'CLAUDE.md'), path.join(work, 'CLAUDE.md'));
    }
}

function usage(family: Family, out: string): { input: number; output: number; numTurns: number | null; totalCostUsd: number | null } {
    const parse = (s: string): any => {
        try {
            return JSON.parse(s);
        } catch {
            return undefined;
        }
    };
    if (family === 'Claude') {
        const data = parse(out)?.usage ?? {};
        const result = parse(out) ?? {};
        return {
            input: (data.input_tokens ?? 0) + (data.cache_read_input_tokens ?? 0) + (data.cache_creation_input_tokens ?? 0),
            output: data.output_tokens ?? 0,
            numTurns: typeof result.num_turns === 'number' ? result.num_turns : null,
            totalCostUsd: typeof result.total_cost_usd === 'number' ? result.total_cost_usd : null,
        };
    }
    let input = 0,
        output = 0,
        turns = 0;
    for (const line of out.split('\n')) {
        const event = parse(line);
        if (event?.type === 'turn.completed') turns++;
        if (event?.type === 'turn.completed' && event.usage) {
            input += event.usage.input_tokens ?? 0;
            output += (event.usage.output_tokens ?? 0) + (event.usage.reasoning_output_tokens ?? 0);
        }
    }
    return { input, output, numTurns: turns, totalCostUsd: null };
}

async function executeAgent(work: string, harness: string, run: Run, attempt: Scheduled, prompt: string): Promise<any> {
    const model = run.models[attempt.family];
    // Claude Code permission rules take an absolute path as `//path`, and the tools see the resolved path
    // (/private/var/… on macOS), so the rules name the work dir's real path.
    const workRule = `/${await realpath(work)}`;
    const cmd =
        attempt.family === 'Claude'
            ? [
                  'claude',
                  '-p',
                  prompt,
                  '--model',
                  model.id,
                  '--output-format',
                  'json',
                  '--setting-sources',
                  'project',
                  '--strict-mcp-config',
                  '--allowedTools',
                  `Read(${workRule}/**)`,
                  `Write(${workRule}/**)`,
                  `Edit(${workRule}/**)`,
                  `Glob(${workRule}/**)`,
                  `Grep(${workRule}/**)`,
                  'Bash(bun run typecheck)',
                  'Bash(bun run test)',
                  'Bash(bun test:*)',
                  'Bash(dt:*)',
                  '--disallowedTools',
                  'WebFetch',
                  'WebSearch',
                  'Task',
                  'Agent',
              ]
            : [
                  'codex',
                  'exec',
                  '--json',
                  '--ignore-user-config',
                  '--ignore-rules',
                  '--skip-git-repo-check',
                  '-m',
                  model.id,
                  '-c',
                  'model_reasoning_effort="medium"',
                  '-s',
                  'workspace-write',
                  '-C',
                  work,
                  prompt,
              ];
    const started = Date.now();
    const env = {
        ...process.env,
        PATH: `${path.join(harness, 'bin')}:${process.env.PATH ?? ''}`,
        DOMAINTRAIL_STATE_DIR: path.join(harness, 'state'),
        XDG_CACHE_HOME: path.join(harness, 'cache'),
        BUN_INSTALL_CACHE_DIR: path.join(harness, 'bun'),
        TMPDIR: path.join(harness, 'tmp'),
        TRIAL_DT_JS: run.build.cli,
    };
    await mkdir(env.DOMAINTRAIL_STATE_DIR, { recursive: true });
    await mkdir(env.XDG_CACHE_HOME, { recursive: true });
    await mkdir(env.BUN_INSTALL_CACHE_DIR, { recursive: true });
    await mkdir(env.TMPDIR, { recursive: true });
    const proc = Bun.spawn(cmd, { cwd: work, env, stdout: 'pipe', stderr: 'pipe', detached: process.platform !== 'win32' });
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        if (process.platform === 'win32') proc.kill();
        else {
            try {
                process.kill(-proc.pid, 'SIGTERM');
            } catch {
                proc.kill();
            }
            setTimeout(() => {
                try {
                    process.kill(-proc.pid, 'SIGKILL');
                } catch {
                    /* process group has exited */
                }
            }, 2_000).unref();
        }
    }, TIMEOUT_MS);
    const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    const exitCode = await proc.exited;
    clearTimeout(timer);
    const durationMs = Date.now() - started;
    const usageInfo = usage(attempt.family, stdout);
    const tokens = { input: usageInfo.input, output: usageInfo.output };
    const transcript = {
        command: cmd,
        prompt,
        stdout,
        stderr,
        exitCode,
        timedOut,
        durationMs,
        turns: usageInfo.numTurns ?? 1,
        numTurns: usageInfo.numTurns,
        totalCostUsd: usageInfo.totalCostUsd,
        tokens,
    };
    await writeFile(path.join(path.dirname(work), 'transcript.json'), `${JSON.stringify(transcript, null, 2)}\n`);
    return transcript;
}

async function runOne(dir: string, run: Run, attempt: Scheduled, dryRun: boolean): Promise<void> {
    const base = path.join(dir, 'attempts', attempt.id);
    if (await stat(path.join(base, 'attempt.json')).catch(() => undefined)) return;
    await mkdir(base, { recursive: true });
    await rm(path.join(base, 'work'), { recursive: true, force: true });
    await mkdir(tmpdir(), { recursive: true });
    const scratchRoot = await mkdtemp(path.join(tmpdir(), 'dt-impl-attempt-'));
    const work = path.join(scratchRoot, 'work');
    await mkdir(work, { recursive: true });
    await prepareWork(work, path.join(dir, 'packet'), run, attempt);
    const harness = path.join(base, 'harness');
    await mkdir(path.join(harness, 'bin'), { recursive: true });
    const shim = `#!/bin/sh\nexec node '${run.build.cli.replaceAll("'", "'\\''")}' "$@"\n`;
    await writeFile(path.join(harness, 'bin/dt'), shim, { mode: 0o755 });
    if (attempt.arm === 'c') await installBuiltAgentInstructions(work, harness, run, attempt.family === 'Claude');
    let transcript: any;
    if (dryRun) {
        await installReference(work, attempt.arm);
        transcript = {
            command: ['dry-run-reference'],
            prompt: promptFor(run, attempt),
            stdout: 'Reference implementation installed.',
            stderr: '',
            exitCode: 0,
            timedOut: false,
            durationMs: 0,
            turns: 0,
            numTurns: 0,
            totalCostUsd: 0,
            tokens: { input: 0, output: 0 },
        };
    } else transcript = await executeAgent(work, harness, run, attempt, promptFor(run, attempt));
    await cp(work, path.join(base, 'work'), { recursive: true });
    const record = {
        ...attempt,
        family: dryRun ? 'Reference' : attempt.family,
        model: dryRun ? 'local reference implementation' : run.models[attempt.family].id,
        dry_run_reference: dryRun,
        exit_code: transcript.exitCode,
        timed_out: transcript.timedOut,
        duration_ms: transcript.durationMs,
        turns: transcript.turns,
        num_turns: transcript.numTurns,
        total_cost_usd: transcript.totalCostUsd,
        tokens: transcript.tokens,
        work_dir: path.join(base, 'work'),
        completed_at: new Date().toISOString(),
    };
    await writeFile(path.join(base, 'transcript.json'), `${JSON.stringify(transcript, null, 2)}\n`);
    await writeFile(path.join(base, 'attempt.json'), `${JSON.stringify(record, null, 2)}\n`);
    await rm(scratchRoot, { recursive: true, force: true });
    console.log(`${attempt.id} arm ${attempt.arm} ${record.family}: exit ${record.exit_code}, ${record.duration_ms} ms`);
}

async function runAll(dirArg: string, only?: string, dryRun = false): Promise<void> {
    const dir = path.resolve(dirArg);
    const run = await readRun(path.join(dir, 'run.json'));
    const modeFile = path.join(dir, 'run-mode.json');
    const mode = dryRun ? 'dry-run-reference' : 'agents';
    const priorMode = await readFile(modeFile, 'utf8')
        .then((x) => {
            const value: unknown = JSON.parse(x);
            return isModeRecord(value) ? value.mode : undefined;
        })
        .catch(() => undefined);
    if (priorMode && priorMode !== mode) throw new Error(`cannot mix ${priorMode} and ${mode} in one run directory`);
    if (!priorMode) await writeFile(modeFile, `${JSON.stringify({ mode, started_at: new Date().toISOString() }, null, 2)}\n`);
    const selected = only ? run.schedule.filter((a) => a.id === only) : run.schedule;
    if (only && selected.length === 0) throw new Error(`unknown attempt ID ${only}`);
    for (const attempt of selected) await runOne(dir, run, attempt, dryRun);
}

async function status(dirArg: string): Promise<void> {
    const dir = path.resolve(dirArg);
    const run = await readRun(path.join(dir, 'run.json'));
    let completed = 0;
    for (const attempt of run.schedule) if (await stat(path.join(dir, 'attempts', attempt.id, 'attempt.json')).catch(() => undefined)) completed++;
    console.log(`${run.run_id}: ${completed}/${run.schedule.length} attempts complete`);
}

if (import.meta.main) {
    const [command, dir, ...args] = process.argv.slice(2);
    if (!dir) throw new Error('usage: run.ts init|run|status <run-dir>');
    const opt = (key: string) => {
        const i = args.indexOf(key);
        return i < 0 ? undefined : args[i + 1];
    };
    if (command === 'init') {
        const phase = opt('--phase');
        if (phase !== 'pilot' && phase !== 'remeasure') throw new Error('choose --phase pilot or --phase remeasure');
        if (opt('--build-dir') && args.includes('--no-build')) throw new Error('choose either --no-build or --build-dir');
        await init(dir, phase, opt('--seed'), args.includes('--allow-dirty'), !args.includes('--no-build'), opt('--build-dir'));
    } else if (command === 'run') {
        await runAll(dir, opt('--only'), args.includes('--dry-run-reference'));
    } else if (command === 'status') await status(dir);
    else throw new Error(`unknown command ${command}`);
}
