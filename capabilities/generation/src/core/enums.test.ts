import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { check, generateFromAnalysis } from '../test-helpers.js';

test('enum lists and guards are available from a context index and work across contexts', async () => {
    const a = await check({
        'common.dt': 'shared context Common { enum Action { C A "First" B } enum Empty {} }',
        'review.dt': `context Review {
          function blocked(action: Action): Bool { match (action) { C => false, A | B => true } }
        }`,
    });
    expect(a.diagnostics).toEqual([]);
    const files = generateFromAnalysis(a);
    const common = files.find((file) => file.path === 'Common.ts')!;
    expect(common.content).toContain("    | 'A' // First");

    const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-enums-'));
    try {
        for (const file of files) await writeFile(path.join(dir, file.path), file.content);
        await writeFile(
            path.join(dir, 'use.ts'),
            `import { Common, Review } from './index.js';
type Assert<T extends true> = T;
type Listed = (typeof Common.ActionValues)[number];
export type EveryElementIsAnAction = Assert<[Listed] extends [Common.Action] ? true : false>;
export type EveryActionIsListed = Assert<[Common.Action] extends [Listed] ? true : false>;
export const ordered: readonly ['C', 'A', 'B'] = Common.ActionValues;
export const empty: readonly [] = Common.EmptyValues;
// @ts-expect-error the tuple is readonly
Common.ActionValues[0] = 'C';
export function blockedFromStorage(value: unknown): boolean {
    return Common.isAction(value) && Review.blocked(value);
}
`,
        );
        const tsc = path.join(import.meta.dir, '..', '..', '..', '..', 'node_modules', '.bin', 'tsc');
        const checked = Bun.spawnSync(
            [process.execPath, tsc, '--noEmit', '--strict', '--target', 'ES2023', '--module', 'preserve', '--moduleResolution', 'bundler', 'use.ts'],
            { cwd: dir },
        );
        expect({ code: checked.exitCode, output: checked.stdout.toString() + checked.stderr.toString() }).toEqual({ code: 0, output: '' });

        const { Common, Review } = await import(path.join(dir, 'index.ts'));
        expect(Common.ActionValues).toEqual(['C', 'A', 'B']);
        expect(Common.EmptyValues).toEqual([]);
        for (const name of Common.ActionValues) {
            expect(Common.isAction(name)).toBe(true);
            expect(Common.isEmpty(name)).toBe(false);
        }
        for (const value of ['a', 'A ', 'First', 'toString', 'constructor', '__proto__', '', null, undefined, 1, {}, ['A']]) {
            expect(Common.isAction(value)).toBe(false);
            expect(Common.isEmpty(value)).toBe(false);
        }
        expect(Common.isAction('A') && Review.blocked('A')).toBe(true);
        expect(() => Review.blocked('First')).toThrow('Common.Action received "First"');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
