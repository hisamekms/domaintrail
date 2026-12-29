// Builds the npm package into dist/: the Live View page (dist/web), the CLI bundled for Node (dist/dt.js),
// `domaintrail/testing` for generated contract tests, `domaintrail/unstable` for filesystem-free model checks, and the
// knowledge store's Worker template that users deploy (dist/knowledge-worker: worker.js, wrangler.jsonc, migrations/,
// README.md, and page/, the Worker's read-only page built from apps/web/published; ADR 0031).
// The CLI's dependencies (the root package.json's `dependencies`) stay external and are installed with the package;
// the workspace packages (@domaintrail/*, private) and the page's own dependencies are bundled. fast-check, which
// `domaintrail/testing` imports, is the user's project's (an optional peer dependency).
import { existsSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import { bundleUnstable, UNSTABLE_ENTRY } from './unstable-bundle.js';

const ROOT = path.join(import.meta.dir, '..');
const DIST = path.resolve(process.env.DOMAINTRAIL_BUILD_OUT ?? path.join(ROOT, 'dist'));
// a package and its subpaths (`langium/lsp`, `elkjs/lib/elk-api.js`)
const EXTERNAL = Object.keys(pkg.dependencies).flatMap((name) => [name, `${name}/*`]);

async function build(config: Bun.BuildConfig): Promise<void> {
    const result = await Bun.build(config);
    if (!result.success) {
        for (const log of result.logs) console.error(log);
        process.exit(1);
    }
}

await rm(DIST, { recursive: true, force: true });

await build({
    entrypoints: [path.join(ROOT, 'apps', 'web', 'index.html')],
    outdir: path.join(DIST, 'web'),
    minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
});

await build({
    entrypoints: [path.join(ROOT, 'bin', 'dt.ts')],
    outdir: DIST,
    naming: '[name].js',
    target: 'node',
    format: 'esm',
    external: EXTERNAL,
    banner: '#!/usr/bin/env node',
});
await chmod(path.join(DIST, 'dt.js'), 0o755);
await cp(path.join(ROOT, 'apps', 'dt', 'src', 'wiring', 'mutation-preload.mjs'), path.join(DIST, 'mutation-preload.mjs'));

await build({
    entrypoints: [path.join(ROOT, 'testing', 'index.ts')],
    outdir: DIST,
    naming: 'testing.js',
    target: 'node',
    format: 'esm',
    external: ['fast-check'],
});
await Bun.write(path.join(DIST, 'unstable.js'), await bundleUnstable());

const testingEntry = 'testing/index';
const modelTypes = 'contexts/modeling/src/domain/model';
const kernelTypes = 'shared/kernel/src/generated/Kernel';
const declarationSources = [
    testingEntry,
    UNSTABLE_ENTRY,
    'apps/dt/src/cli/show',
    modelTypes,
    'contexts/modeling/src/generated/Modeling',
    'contexts/modeling/src/generated/_runtime',
    kernelTypes,
    'shared/kernel/src/generated/_runtime',
];

// CI has intermittently missed declarations for import-only sources even though tsc exited successfully.
// Make every shipped source a root and disable parallel compilation to remove both variables from the emit.
const types = await mkdtemp(path.join(tmpdir(), 'domaintrail-types-'));
try {
    const tsc = Bun.spawnSync(
        [
            process.execPath,
            path.join(ROOT, 'node_modules', '.bin', 'tsc'),
            '--ignoreConfig',
            '--singleThreaded',
            '--declaration',
            '--emitDeclarationOnly',
            '--strict',
            '--skipLibCheck',
            '--resolveJsonModule',
            '--target',
            'ES2023',
            '--module',
            'preserve',
            '--moduleResolution',
            'bundler',
            '--types',
            'bun',
            '--rootDir',
            ROOT,
            '--outDir',
            types,
            ...declarationSources.map((source) => path.join(ROOT, `${source}.ts`)),
        ],
        { cwd: ROOT },
    );
    const tscOutput = [tsc.stdout.toString().trimEnd(), tsc.stderr.toString().trimEnd()].filter(Boolean).join('\n') || '(no output)';
    if (tsc.exitCode !== 0) throw new Error(`tsc failed (exit ${tsc.exitCode}):\n${tscOutput}`);

    const missing = declarationSources.map((source) => `${source}.d.ts`).filter((file) => !existsSync(path.join(types, file)));
    if (missing.length > 0)
        throw new Error(`tsc exited 0 but did not emit these declarations under ${types}:\n${missing.join('\n')}\ntsc output:\n${tscOutput}`);

    // Keep the declaration tree's relative imports. The private workspace packages it refers to are represented by
    // their emitted model declarations in the published package.
    const typeAliases = {
        '@domaintrail/modeling': modelTypes,
        '@domaintrail/kernel': kernelTypes,
    };
    const unstableTypes = path.join(DIST, 'unstable-types');
    for (const source of declarationSources) {
        const emitted = path.join(types, `${source}.d.ts`);
        let declaration = await readFile(emitted, 'utf8');
        if (source === testingEntry) {
            // Consumers of equivalent do not need the optional peer, including when they check declarations.
            declaration = declaration.replace(
                /^import type \* as fc from ['"]fast-check['"];$/m,
                '// @ts-ignore -- fast-check is an optional peer for generated contract tests.\n$&',
            );
            await writeFile(path.join(DIST, 'testing.d.ts'), declaration);
            continue;
        }

        for (const [specifier, target] of Object.entries(typeAliases)) {
            const relative = path.posix.relative(path.posix.dirname(source), target);
            const module = relative.startsWith('.') ? relative : `./${relative}`;
            declaration = declaration.replaceAll(`"${specifier}"`, `"${module}.js"`).replaceAll(`'${specifier}'`, `'${module}.js'`);
        }
        const output = path.join(unstableTypes, `${source}.d.ts`);
        await mkdir(path.dirname(output), { recursive: true });
        await writeFile(output, declaration);
    }
    await writeFile(path.join(DIST, 'unstable.d.ts'), `export { checkModel, type CheckModelResult } from './unstable-types/${UNSTABLE_ENTRY}.js';\n`);
} finally {
    await rm(types, { recursive: true, force: true });
}

// the knowledge store's Worker: bundled whole (with the knowledge context's decisions) for workerd, beside the files of
// its template; the user's `wrangler deploy` takes worker.js as it is
const WORKER = path.join(ROOT, 'apps', 'knowledge-worker');
await build({
    entrypoints: [path.join(WORKER, 'src', 'worker.ts')],
    outdir: path.join(DIST, 'knowledge-worker'),
    naming: 'worker.js',
    target: 'browser',
    format: 'esm',
    banner: `// The knowledge store's Worker of DomainTrail ${pkg.version} (ADR 0031), built from apps/knowledge-worker. Do not edit.`,
});
await cp(path.join(WORKER, 'template'), path.join(DIST, 'knowledge-worker'), { recursive: true });

// the Worker's read-only page (ADR 0031, section 11): a second entry of the Live View's code (its canvas and knowledge
// panels, read-only), served by the Worker as static assets, so that worker.js stays the API alone
await build({
    entrypoints: [path.join(ROOT, 'apps', 'web', 'published', 'index.html')],
    outdir: path.join(DIST, 'knowledge-worker', 'page'),
    minify: true,
    define: { 'process.env.NODE_ENV': '"production"' },
});
