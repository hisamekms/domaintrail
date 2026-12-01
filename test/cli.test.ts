import { afterEach, describe, expect, test } from 'bun:test';
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { cliDeps, runCli } from '@domaintrail/dt';
import { tempCopyOfExamples } from './helpers.js';

const dirs: string[] = [];
const shopIssuanceHint = {
    file: 'stormings/order-to-cash.dtes',
    line: 68,
    column: 5,
    endLine: 68,
    endColumn: 30,
    severity: 'info',
    code: 'S036',
    message: "Every storming shows '請求書を発行する' issued by a policy. If nobody starts it directly, declare it `reaction command`.",
};
const shopCheck = { diagnostics: [shopIssuanceHint], summary: { files: 8, errors: 0, warnings: 0, infos: 1 } };
afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function run(...args: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(args, { out: (l) => out.push(l), err: (l) => err.push(l) }, cliDeps());
    return { code, out, err };
}

describe('dt check', () => {
    test('exits 0 for a valid workspace', async () => {
        const dir = await tempCopyOfExamples();
        dirs.push(dir);
        const r = await run('-r', dir, 'check');
        expect(r.code).toBe(0);
        expect(r.out).toEqual([
            `${shopIssuanceHint.file}:68:5 - info S036: ${shopIssuanceHint.message}`,
            '8 file(s) checked: 0 error(s), 0 warning(s), 1 info(s).',
            'decisions: 0 open, 0 reported, 4 answered (0 stated).',
        ]);
    });

    test('exits non-zero with file position and rule ID for each problem', async () => {
        const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-cli-'));
        dirs.push(dir);
        await writeFile(
            path.join(dir, 'order.dt'),
            `context Sales {
  id OrderId: UUID
  aggregate Order {
    id: OrderId
    total: Money
    state Draft
    invariant positive { total.length > 0 }
    command confirm() Draft -> Shipped
  }
  value Money { amount: Decimal owns order: Order }
}
`,
        );
        const r = await run('-r', dir, 'check');
        expect(r.code).toBe(2);
        expect(r.err).toEqual([
            "order.dt:7:26 - error M009: '.length' is the size of a list or a string, not of 'Money'.",
            "order.dt:8:32 - error M006: Cannot resolve state 'Shipped' in this aggregate.",
            "  hint: use a state of 'Order': Draft",
            "order.dt:10:45 - error M004: 'Money' cannot own aggregate 'Order'; aggregates are referenced by ID ('references').",
            "  hint: write 'references order: OrderId -> Order' instead",
            '1 file(s) checked: 3 error(s), 0 warning(s).',
        ]);
    });

    test("M025: a context's description written in two files, in the text and the JSON output", async () => {
        const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-cli-'));
        dirs.push(dir);
        await mkdir(path.join(dir, 'sales'));
        await writeFile(path.join(dir, 'sales', 'customer.dt'), '/// Selling to customers.\ncontext Sales {\n  value Customer { name: String }\n}\n');
        await writeFile(path.join(dir, 'sales', 'invoice.dt'), '/// Invoices.\ncontext Sales {\n  value Invoice { total: Int }\n}\n');
        const r = await run('-r', dir, 'check');
        expect(r.code).toBe(2);
        expect(r.err).toEqual([
            "sales/invoice.dt:1:1 - error M025: Context 'Sales' already has a description at sales/customer.dt:1.",
            '  hint: merge this description into the one at sales/customer.dt:1, and remove it here',
            '2 file(s) checked: 1 error(s), 0 warning(s).',
        ]);
        const json = await run('-r', dir, 'check', '--format', 'json');
        expect(json.code).toBe(2);
        expect(JSON.parse(json.out.join('\n')).diagnostics).toEqual([
            {
                file: 'sales/invoice.dt',
                line: 1,
                column: 1,
                endLine: 1,
                endColumn: 14,
                severity: 'error',
                code: 'M025',
                message: "Context 'Sales' already has a description at sales/customer.dt:1.",
                hint: 'merge this description into the one at sales/customer.dt:1, and remove it here',
            },
        ]);
    });

    test('exits non-zero when there are no .dt files', async () => {
        const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-cli-'));
        dirs.push(dir);
        expect((await run('-r', dir, 'check')).code).toBe(3);
    });
});

describe('--format json', () => {
    const json = (r: { out: string[] }) => {
        expect(r.out).toHaveLength(1);
        return JSON.parse(r.out[0]);
    };

    async function invalidWorkspace(): Promise<string> {
        const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-cli-'));
        dirs.push(dir);
        await writeFile(
            path.join(dir, 'b.dt'),
            `context Sales {
  id OrderId: UUID
  aggregate Order { id: OrderId state Draft state Confirmed command confirm() Draft -> Confirmd }
}
`,
        );
        await writeFile(path.join(dir, 'a.dt'), 'context Sales "販売" {\n  terms { nte: "備考" }\n  value V { note: String }\n}\n');
        return dir;
    }

    test('check prints one document with the sorted diagnostics, hints and a summary; same exit code as text', async () => {
        const dir = await invalidWorkspace();
        const r = await run('-r', dir, 'check', '--format', 'json');
        expect(r.code).toBe(2);
        expect(r.err).toEqual([]);
        expect(json(r)).toEqual({
            diagnostics: [
                {
                    file: 'a.dt',
                    line: 2,
                    column: 11,
                    endLine: 2,
                    endColumn: 14,
                    severity: 'warning',
                    code: 'L002',
                    message: `Term 'nte' ("備考") is not used by any field or parameter in context 'Sales'.`,
                    hint: "did you mean 'note'?",
                },
                {
                    file: 'b.dt',
                    line: 3,
                    column: 88,
                    endLine: 3,
                    endColumn: 96,
                    severity: 'error',
                    code: 'M006',
                    message: "Cannot resolve state 'Confirmd' in this aggregate.",
                    hint: "did you mean 'Confirmed'?",
                },
            ],
            summary: { files: 2, errors: 1, warnings: 1 },
            decisions: expect.objectContaining({ categories: { open: [], reported: [], answered: 0, stated: 0, failing: 0 } }),
        });
        const text = await run('-r', dir, 'check');
        expect(text.code).toBe(2);
        expect(text.out).toEqual([
            `a.dt:2:11 - warning L002: Term 'nte' ("備考") is not used by any field or parameter in context 'Sales'.`,
            "  hint: did you mean 'note'?",
            'decisions: 0 open, 0 reported, 0 answered (0 stated).',
            'next: fix errors first.',
        ]);
    });

    test('a valid workspace with an issuance hint exits 0', async () => {
        const dir = await tempCopyOfExamples();
        dirs.push(dir);
        const r = await run('-r', dir, 'check', '--format', 'json');
        expect(r.code).toBe(0);
        expect(json(r)).toMatchObject({
            ...shopCheck,
            decisions: { categories: { open: [], reported: [], answered: 4, stated: 0, failing: 0 } },
        });
        expect(await run('-r', dir, 'check', '--json')).toEqual(r);
    });

    test('failures are an error message in the document, with the exit codes of text', async () => {
        const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-cli-'));
        dirs.push(dir);
        const missing = await run('-r', path.join(dir, 'missing'), 'check', '--format', 'json');
        expect(missing.code).toBe(3);
        expect(json(missing)).toEqual({ error: `Root directory not found: ${path.join(dir, 'missing')}` });

        const empty = await run('-r', dir, 'check', '--format', 'json');
        expect(empty.code).toBe(3);
        expect(json(empty)).toMatchObject({ diagnostics: [], summary: { files: 0 }, error: expect.stringContaining('No .dt or .dtes files found') });

        await writeFile(path.join(dir, 'domaintrail.json'), '{ "sources": 1 }');
        const config = await run('-r', dir, 'check', '--format', 'json');
        expect(config.code).toBe(3);
        expect(Object.keys(json(config))).toEqual(['error']);
    });

    test('generate ts: the directories written, or why nothing was', async () => {
        const dir = await tempCopyOfExamples();
        dirs.push(dir);
        const ok = await run('-r', dir, 'generate', 'ts', '--out', 'gen', '--format', 'json');
        expect(ok.code).toBe(0);
        expect(json(ok)).toEqual({
            ...shopCheck,
            written: [
                path.relative(process.cwd(), path.join(dir, 'gen')),
                path.relative(process.cwd(), path.join(dir, 'gen', 'tests')),
                path.relative(process.cwd(), path.join(dir, 'generated', 'domain')),
            ],
        });

        const invalid = await run('-r', await invalidWorkspace(), 'generate', 'ts', '--format', 'json');
        expect(invalid.code).toBe(2);
        expect(json(invalid)).toMatchObject({ summary: { errors: 1 }, error: 'Generation skipped because the model has errors.' });

        const target = await run('-r', dir, 'generate', 'js', '--format', 'json');
        expect(target.code).toBe(3);
        expect(json(target)).toEqual({ error: "Unknown target 'js'. Supported: ts" });
    });

    test('generate ts warns once when the domain glob includes generated output', async () => {
        const dir = await tempCopyOfExamples();
        dirs.push(dir);
        const config = path.join(dir, 'domaintrail.jsonc');
        const text = await readFile(config, 'utf8');
        await writeFile(config, text.replace('src/domain/**/*.ts', 'generated/**/*.ts'));
        const result = await run('-r', dir, 'generate', 'ts');
        expect(result.code).toBe(0);
        expect(result.err.filter((line) => line.startsWith('Warning: generate.ts.domain matches generated TypeScript output'))).toHaveLength(1);
    });

    test('an unknown format is a usage error', async () => {
        const r = await run('check', '--format', 'xml');
        expect(r.code).not.toBe(0);
        expect(r.err.join('\n')).toContain("'xml' is invalid");
    });
});

describe('dt generate ts', () => {
    test('hints at a lint rule against casts to domain types when no lint config mentions one', async () => {
        const dir = await tempCopyOfExamples();
        dirs.push(dir);
        const hint = 'hint: no lint rule against casts to domain types found (no-unsafe-type-assertion); see dt guide lint';
        // examples/shop has an .oxlintrc.json with the rule
        expect((await run('-r', dir, 'generate', 'ts')).out).not.toContain(hint);

        await rm(path.join(dir, '.oxlintrc.json'));
        const missing = await run('-r', dir, 'generate', 'ts');
        expect(missing.code).toBe(0);
        expect(missing.out.at(-1)).toBe(hint);
        expect(JSON.parse((await run('-r', dir, 'generate', 'ts', '--format', 'json')).out.join('\n')).hints).toEqual([hint.slice('hint: '.length)]);

        // an ESLint flat config counts too, also in a directory above the root (up to the top of the git repository)
        const repo = await mkdtemp(path.join(tmpdir(), 'domaintrail-cli-'));
        dirs.push(repo);
        const domain = path.join(repo, 'domain');
        await rename(dir, domain);
        await mkdir(path.join(repo, '.git'));
        await writeFile(path.join(repo, 'eslint.config.mjs'), "export default [{ rules: { '@typescript-eslint/no-unsafe-type-assertion': 'error' } }];\n");
        const above = await run('-r', domain, 'generate', 'ts');
        expect(above.code).toBe(0);
        expect(above.out).not.toContain(hint);

        await rm(path.join(repo, 'eslint.config.mjs'));
        expect((await run('-r', domain, 'generate', 'ts')).out).toContain(hint);
        await writeFile(path.join(domain, 'domaintrail.jsonc'), '{ "lintHint": false }');
        const off = await run('-r', domain, 'generate', 'ts');
        expect(off.code).toBe(0);
        expect(off.out).not.toContain(hint);
    });

    test('writes context modules, dependency sidecars, a runtime and an index', async () => {
        const dir = await tempCopyOfExamples();
        dirs.push(dir);
        const r = await run('-r', dir, 'generate', 'ts', '--out', 'gen');
        expect(r.code).toBe(0);
        expect((await readdir(path.join(dir, 'gen'))).sort()).toEqual([
            'Billing.dependencies.ts',
            'Billing.rules.ts',
            'Billing.ts',
            'Common.dependencies.ts',
            'Common.ts',
            'Sales.dependencies.ts',
            'Sales.ts',
            '_runtime.ts',
            'index.ts',
            'tests',
        ]);
        expect(await readFile(path.join(dir, 'gen', 'Billing.ts'), 'utf8')).toContain("import type * as Sales from './Sales.js';");
    });

    test('replaces output written when the CLI was called dmtr', async () => {
        const dir = await tempCopyOfExamples();
        dirs.push(dir);
        await run('-r', dir, 'generate', 'ts', '--out', 'gen');
        const oldHeader = '// Generated by domaintrail. DO NOT EDIT — change the .dt sources and run `dmtr generate ts`.\n';
        await writeFile(path.join(dir, 'gen', 'Sales.ts'), `${oldHeader}export {};\n`);
        await writeFile(path.join(dir, 'gen', 'Removed.ts'), `${oldHeader}export {};\n`);
        const r = await run('-r', dir, 'generate', 'ts', '--out', 'gen');
        expect(r.code).toBe(0);
        expect(await readdir(path.join(dir, 'gen'))).not.toContain('Removed.ts');
        expect(await readFile(path.join(dir, 'gen', 'Sales.ts'), 'utf8')).toContain('run `dt generate ts`');
    });

    test('refuses to generate from an invalid model', async () => {
        const dir = await tempCopyOfExamples();
        dirs.push(dir);
        await writeFile(path.join(dir, 'broken.dt'), 'context Sales { value Broken { x: Nope } }');
        const r = await run('-r', dir, 'generate', 'ts', '--out', 'gen');
        expect(r.code).toBe(2);
        expect(r.err.at(-1)).toBe('Generation skipped because the model has errors.');
        expect(await readdir(dir)).not.toContain('gen');
    });

    test('rejects unknown targets', async () => {
        expect((await run('generate', 'rust')).code).toBe(3);
    });
});

describe('expected failures', () => {
    test('a missing or non-directory root is one line on stderr', async () => {
        const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-cli-'));
        dirs.push(dir);
        await writeFile(path.join(dir, 'file.txt'), '');
        for (const command of ['check', 'open']) {
            expect(await run('-r', path.join(dir, 'missing'), command)).toEqual({
                code: command === 'check' ? 3 : 1,
                out: [],
                err: [`Root directory not found: ${path.join(dir, 'missing')}`],
            });
        }
        expect(await run('-r', path.join(dir, 'file.txt'), 'check')).toEqual({
            code: 3,
            out: [],
            err: [`Root is not a directory: ${path.join(dir, 'file.txt')}`],
        });
    });

    test('an unreadable directory is reported without a stack trace', async () => {
        if (process.getuid?.() === 0) return; // root reads everything
        const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-cli-'));
        dirs.push(dir);
        await chmod(dir, 0o000);
        try {
            const r = await run('-r', dir, 'check');
            expect(r.code).toBe(3);
            expect(r.err).toEqual([expect.stringContaining('EACCES')]);
        } finally {
            await chmod(dir, 0o700);
        }
    });

    test('an invalid port is a usage error', async () => {
        const r = await run('open', '--port', 'abc');
        expect(r.code).toBe(1);
        expect(r.err).toEqual([expect.stringContaining('Expected a port number')]);
    });

    test('a port in use is one line on stderr', async () => {
        const dir = await tempCopyOfExamples();
        dirs.push(dir);
        const busy = createServer();
        await new Promise<void>((resolve) => busy.listen(0, '127.0.0.1', resolve));
        const { port } = busy.address() as AddressInfo;
        try {
            const r = await run('-r', dir, 'open', '--no-agent', '--port', String(port));
            expect(r.code).toBe(1);
            expect(r.err).toEqual([`Port ${port} on 127.0.0.1 is already in use; pick another with --port.`]);
        } finally {
            busy.close();
        }
    });
});
