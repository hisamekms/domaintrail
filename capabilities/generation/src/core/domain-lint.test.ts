import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { domainLintConfig } from './domain-lint.js';

const jsonOf = (text: string) => JSON.parse(text.slice(text.indexOf('{')));

describe('generated domain purity lint config', () => {
    test('contains the target glob, TypeScript plugin and purity rules', () => {
        const generated = domainLintConfig(['src/domain/**/*.ts']);
        expect(generated.path).toBe('oxlint.domain.json');
        const override = jsonOf(generated.content).overrides[0];
        expect(override.files).toEqual(['src/domain/**/*.ts']);
        expect(override.plugins).toEqual(['typescript']);
        expect(Object.keys(override.rules).sort()).toEqual([
            'no-restricted-globals',
            'no-restricted-imports',
            'no-restricted-properties',
            'typescript/no-unsafe-type-assertion',
        ]);
    });

    test('oxlint reports all forbidden effects and imports, while allowed imports pass', () => {
        const dir = mkdtempSync(path.join(os.tmpdir(), 'domaintrail-purity-'));
        const write = (name: string, content: string) => writeFileSync(path.join(dir, name), content);
        const run = (file: string) =>
            Bun.spawnSync(
                [
                    path.join(import.meta.dir, '../../../../node_modules/.bin/oxlint'),
                    '--config',
                    path.join(dir, '.oxlintrc.json'),
                    '--type-aware',
                    '--format',
                    'json',
                    path.join(dir, file),
                ],
                { cwd: dir },
            );
        try {
            mkdirSync(path.join(dir, 'generated/domain'), { recursive: true });
            mkdirSync(path.join(dir, 'src/domain/sub'), { recursive: true });
            mkdirSync(path.join(dir, 'src/app'), { recursive: true });
            mkdirSync(path.join(dir, 'src/infrastructure'), { recursive: true });
            symlinkSync(path.resolve(import.meta.dir, '../../../../node_modules'), path.join(dir, 'node_modules'), 'dir');
            write('domaintrail.jsonc', '{ "generate": { "ts": { "domain": "src/domain/**/*.ts" } } }');
            write('generated/domain/oxlint.domain.json', domainLintConfig(['src/domain/**/*.ts']).content);
            write('.oxlintrc.json', JSON.stringify({ extends: ['./generated/domain/oxlint.domain.json'] }));
            write(
                'tsconfig.json',
                JSON.stringify({
                    compilerOptions: { strict: true, target: 'ES2022', module: 'NodeNext', moduleResolution: 'NodeNext' },
                    include: ['src/**/*.ts'],
                }),
            );
            write(
                'src/domain/bad.ts',
                [
                    'Date.now();',
                    'new Date();',
                    'const Clock = Date; Clock.now();',
                    'Math.random();',
                    'crypto.randomUUID();',
                    'globalThis.fetch("/");',
                    'fetch("/");',
                    'process.cwd();',
                    'setTimeout(() => {}, 0);',
                    'setInterval(() => {}, 0);',
                    'clearTimeout(0);',
                    'clearInterval(0);',
                    'queueMicrotask(() => {});',
                    'setImmediate(() => {});',
                    'performance.now();',
                    'global.fetch("/");',
                    'Bun.file("x");',
                    'window.fetch("/");',
                    'self.fetch("/");',
                    'require("x");',
                    'navigator.userAgent;',
                    'location.href;',
                    'document.title;',
                    'localStorage.getItem("x");',
                    'sessionStorage.getItem("x");',
                    'indexedDB.open("x");',
                    'new XMLHttpRequest();',
                    'new WebSocket("ws://example");',
                    'new EventSource("/");',
                    'new Worker("worker.js");',
                    'Temporal.Now.instant();',
                    'Deno.cwd();',
                    "import 'node:fs';",
                    "import 'fs';",
                    "import 'bun:sqlite';",
                    "import 'lodash';",
                    "import '@foo/bar';",
                    "import '../app/service.js';",
                    "import '../infrastructure/db.js';",
                    "import './sub/../../app/service.js';",
                    "import '../../app';",
                    "import '../../application';",
                    "import '../../infra';",
                    "import '../../infrastructure';",
                    "import '../app.js';",
                    "import '../application.js';",
                    "import '../infra.js';",
                    "import '../infrastructure.js';",
                    "import '../../node_modules/lodash';",
                    'const unsafe = {} as string;',
                ].join('\n') + '\n',
            );
            write(
                'src/domain/good.ts',
                ["import 'domaintrail';", "import 'domaintrail/testing';", "import './sibling.js';", "import '../../generated/domain/index.js';"].join('\n') +
                    '\n',
            );
            write('src/domain/sibling.ts', 'export const value = 1;\n');
            const bad = run('src/domain/bad.ts');
            expect(bad.exitCode).not.toBe(0);
            const diagnostics = (
                JSON.parse(bad.stdout.toString()) as {
                    diagnostics: { code: string; labels: { span: { line: number } }[] }[];
                }
            ).diagnostics;
            const badLines = [
                'Date.now();',
                'new Date();',
                'const Clock = Date; Clock.now();',
                'Math.random();',
                'crypto.randomUUID();',
                'globalThis.fetch("/");',
                'fetch("/");',
                'process.cwd();',
                'setTimeout(() => {}, 0);',
                'setInterval(() => {}, 0);',
                'clearTimeout(0);',
                'clearInterval(0);',
                'queueMicrotask(() => {});',
                'setImmediate(() => {});',
                'performance.now();',
                'global.fetch("/");',
                'Bun.file("x");',
                'window.fetch("/");',
                'self.fetch("/");',
                'require("x");',
                'navigator.userAgent;',
                'location.href;',
                'document.title;',
                'localStorage.getItem("x");',
                'sessionStorage.getItem("x");',
                'indexedDB.open("x");',
                'new XMLHttpRequest();',
                'new WebSocket("ws://example");',
                'new EventSource("/");',
                'new Worker("worker.js");',
                'Temporal.Now.instant();',
                'Deno.cwd();',
                "import 'node:fs';",
                "import 'fs';",
                "import 'bun:sqlite';",
                "import 'lodash';",
                "import '@foo/bar';",
                "import '../app/service.js';",
                "import '../infrastructure/db.js';",
                "import './sub/../../app/service.js';",
                "import '../../app';",
                "import '../../application';",
                "import '../../infra';",
                "import '../../infrastructure';",
                "import '../app.js';",
                "import '../application.js';",
                "import '../infra.js';",
                "import '../infrastructure.js';",
                "import '../../node_modules/lodash';",
                'const unsafe = {} as string;',
            ];
            const ruleFor = (line: string) =>
                line.startsWith('import ')
                    ? 'eslint(no-restricted-imports)'
                    : line.includes('Math.random') || line.includes('performance.now')
                      ? 'eslint(no-restricted-properties)'
                      : line.includes('as string')
                        ? 'typescript(no-unsafe-type-assertion)'
                        : 'eslint(no-restricted-globals)';
            for (const [index, line] of badLines.entries()) {
                const lineDiagnostics = diagnostics.filter((entry) => entry.labels.some(({ span }) => span.line === index + 1));
                expect(lineDiagnostics.length).toBeGreaterThan(0);
                expect(lineDiagnostics.some((entry) => entry.code === ruleFor(line))).toBe(true);
            }
            expect(run('src/domain/good.ts').exitCode).toBe(0);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
