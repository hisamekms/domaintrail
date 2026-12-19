import { builtinModules } from 'node:module';
import * as path from 'node:path';

const ROOT = path.join(import.meta.dir, '..');
export const UNSTABLE_ENTRY = 'apps/dt/src/unstable';

const browserFallbacks: Bun.BunPlugin = {
    name: 'unstable-browser-fallbacks',
    setup(builder) {
        // Chevrotain uses Lodash's portable fallbacks for buffers and typed arrays.
        builder.onLoad({ filter: /[\\/]lodash-es[\\/](?:isBuffer|_nodeUtil|_root)\.js$/ }, ({ path }) => {
            const body = path.endsWith('isBuffer.js') ? '() => false' : path.endsWith('_root.js') ? 'globalThis' : 'undefined';
            return { loader: 'js', contents: `export default ${body};` };
        });
        builder.onLoad({ filter: /[\\/]vscode-uri[\\/]lib[\\/]esm[\\/]index\.mjs$/ }, async ({ path }) => ({
            loader: 'js',
            contents: (await Bun.file(path).text())
                .replace(/"object"==typeof process\)[\w$]+="win32"===process\.platform;else if\(/, '')
                // Resolve relative URI paths from the virtual POSIX root.
                .replace('process.cwd()', '"/"'),
        }));
        builder.onLoad({ filter: /[\\/]langium[\\/]lib[\\/]utils[\\/](?:uri-utils|promise-utils)\.js$/ }, async ({ path }) => ({
            loader: 'js',
            contents: (await Bun.file(path).text())
                .replace("typeof process === 'object' && process?.platform === 'win32'", 'false')
                .replace(
                    /if \(typeof setImmediate === 'undefined'\) \{\s*setTimeout\(resolve, 0\);\s*\}\s*else \{\s*setImmediate\(resolve\);\s*\}/,
                    'setTimeout(resolve, 0);',
                ),
        }));
        builder.onLoad({ filter: /[\\/]picomatch[\\/]lib[\\/]utils\.js$/ }, async ({ path }) => ({
            loader: 'js',
            contents: (await Bun.file(path).text()).replace(
                /if \(typeof process !== 'undefined' && process\.platform\) \{\s*return process\.platform === 'win32';\s*\}/,
                '',
            ),
        }));
        builder.onLoad({ filter: /[\\/]contexts[\\/]modeling[\\/]src[\\/]infrastructure[\\/]syntax[\\/]trial-arm\.ts$/ }, async ({ path }) => ({
            loader: 'ts',
            // The library uses the adopted syntax. The CLI can still select a trial arm.
            contents: (await Bun.file(path).text()).replace("typeof process === 'undefined' ? undefined : process.env['DOMAINTRAIL_TRIAL_ARM']", 'undefined'),
        }));
    },
};

export async function bundleUnstable(): Promise<Bun.BuildArtifact> {
    const {
        outputs: [bundle],
    } = await Bun.build({
        entrypoints: [path.join(ROOT, `${UNSTABLE_ENTRY}.ts`)],
        target: 'browser',
        format: 'esm',
        naming: 'unstable.js',
        env: 'disable',
        minify: { syntax: true },
        // Leave builtins visible to the import check instead of letting Bun polyfill them.
        external: [...builtinModules, 'node:*', 'bun:*'],
        plugins: [browserFallbacks],
    });
    const imports = new Bun.Transpiler({ loader: 'js' }).scanImports(await bundle.text());
    if (imports.length) throw new Error(`The unstable bundle must be self-contained. Found imports ${imports.map(({ path }) => path).join(', ')}`);
    return bundle;
}
