import { expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

test('the generated purity rules report no domain violations', () => {
    const root = path.resolve(import.meta.dir, '..');
    const candidates = [path.join(root, 'node_modules/.bin/oxlint'), path.resolve(import.meta.dir, '../../../node_modules/.bin/oxlint')];
    const oxlint = candidates.find(existsSync);
    if (!oxlint) throw new Error(`oxlint executable not found; tried ${candidates.join(', ')}`);
    const result = Bun.spawnSync([oxlint, '--config', path.join(root, '.oxlintrc.json'), path.join(root, 'src/domain'), '--deny-warnings'], { cwd: root });
    expect(result.exitCode).toBe(0);
    // oxlint prints a summary line when stdout is not a terminal (CI); no finding (file:line:col) may appear
    expect(result.stdout.toString() + result.stderr.toString()).not.toMatch(/\.ts:\d+:\d+/);

    const temp = mkdtempSync(path.join(os.tmpdir(), 'domaintrail-shop-purity-'));
    try {
        mkdirSync(path.join(temp, 'generated/domain'), { recursive: true });
        mkdirSync(path.join(temp, 'src/domain'), { recursive: true });
        copyFileSync(path.join(root, '.oxlintrc.json'), path.join(temp, '.oxlintrc.json'));
        copyFileSync(path.join(root, 'generated/domain/oxlint.domain.json'), path.join(temp, 'generated/domain/oxlint.domain.json'));
        writeFileSync(path.join(temp, 'src/domain/bad.ts'), 'export const response = fetch("/");\n');
        const bad = Bun.spawnSync([oxlint, '--config', path.join(temp, '.oxlintrc.json'), path.join(temp, 'src/domain/bad.ts')], { cwd: temp });
        expect(bad.exitCode).not.toBe(0);
        expect(bad.stdout.toString() + bad.stderr.toString()).toContain('no-restricted-globals');
    } finally {
        rmSync(temp, { recursive: true, force: true });
    }
});
