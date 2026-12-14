import { expect, test } from 'bun:test';
import { fileURLToPath } from 'node:url';
import { bundleUnstable } from '../../scripts/unstable-bundle.js';

test('the published unstable entry bundles and runs without Node globals', async () => {
    const entry = fileURLToPath(import.meta.resolve('domaintrail/unstable'));
    const bundle = await (await bundleUnstable()).text();
    expect(await Bun.file(entry).text()).toBe(bundle);
    expect(bundle).not.toMatch(/\(\s*(?:void\s+0|undefined)\s*\)\s*(?:\.|\[)/);
    const lint = Bun.spawnSync([
        fileURLToPath(new URL('../../node_modules/.bin/oxlint', import.meta.url)),
        '--no-ignore',
        '--disable-nested-config',
        '--config',
        fileURLToPath(new URL('./unstable.oxlintrc.json', import.meta.url)),
        entry,
    ]);
    expect(lint.exitCode, lint.stdout.toString() + lint.stderr.toString()).toBe(0);

    const result = Bun.spawnSync(
        [
            'node',
            '--experimental-vm-modules',
            '--input-type=module',
            '-e',
            `
            import { readFileSync } from 'node:fs';
            import { createContext, SourceTextModule } from 'node:vm';
            const context = createContext({ console, setTimeout, clearTimeout, queueMicrotask }, {
                codeGeneration: { strings: false, wasm: false },
            });
            for (const name of ['process', 'Buffer', 'require', 'Bun', 'global', 'setImmediate']) {
                Object.defineProperty(context, name, {
                    get() { throw new Error('Unexpected Node global: ' + name); },
                });
            }
            const module = new SourceTextModule(readFileSync(0, 'utf8'), { context });
            await module.link(() => { throw new Error('Unexpected import'); });
            await module.evaluate();
            const { model, diagnostics } = await module.namespace.checkModel({
                'shop.dt': 'context Shop { value Item { name: String } }',
            });
            if (model?.contexts[0]?.name !== 'Shop' || diagnostics.length) throw new Error('Model analysis failed');
            `,
        ],
        { stdin: Buffer.from(bundle), env: process.env },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(0);
});
