import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { checkModel } from 'domaintrail/unstable';
import { EXAMPLES } from './helpers.js';

const CLI = path.join(import.meta.dir, '../dist/dt.js');

function cliJson(root: string, ...args: string[]): unknown {
    const result = Bun.spawnSync(['node', CLI, '-r', root, ...args], { env: process.env });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return JSON.parse(result.stdout.toString());
}

test('the in-memory shop matches check diagnostics and the whole-model JSON', async () => {
    const files = Array.from(new Bun.Glob('**/*.{dt,dtes}').scanSync(EXAMPLES)).sort().reverse();
    const sources = Object.fromEntries(await Promise.all(files.map(async (file) => [file, await readFile(path.join(EXAMPLES, file), 'utf8')])));
    const config = await readFile(path.join(EXAMPLES, 'domaintrail.jsonc'), 'utf8');
    const result = await checkModel(sources, config);

    expect(cliJson(EXAMPLES, 'check', '--json')).toHaveProperty('diagnostics', result.diagnostics);
    expect(cliJson(EXAMPLES, 'show', '--all', '--format', 'json')).toEqual(result.model);
    expect(result.model?.schemaVersion).toBe(result.schemaVersion);
});

test('whole-model schema version 2 keeps grouped and single-name match cases in rule clauses', async () => {
    const source = `context Sales {
  id OrderId: UUID
  id InvoiceId: UUID
  aggregate Order {
    id: OrderId
    state Open
    state Cancelled
    initial Open
    command cancel() Open -> Cancelled
  }
  aggregate Invoice {
    id: InvoiceId
    references order: OrderId -> Order unique
    state Issued
    state Paid
    state Refunded
    initial Issued
    command pay() Issued -> Paid
    command refund() Paid -> Refunded
  }
  rule NoSettledInvoiceOnCancelledOrder "Cancelled orders cannot have settled invoices" {
    for o: Order, i: Invoice by order
    never match (i) { Paid | Refunded => o is Cancelled, Issued => false }
  }
}`;
    const result = await checkModel({ 'sales.dt': source });
    expect(result.diagnostics).toEqual([]);
    expect(result.schemaVersion).toBe(2);
    expect(result.model?.schemaVersion).toBe(2);
    const rule = result.model?.contexts[0]?.elements.find(({ element }) => element.kind === 'rule')?.element;
    const body = rule?.kind === 'rule' ? rule.rule.clauses[0]?.body : undefined;
    expect(body?.k).toBe('match');
    if (body?.k !== 'match') throw new Error('Expected a match in the rule clause body');
    expect(body.cases.map((matchCase) => matchCase.names)).toEqual([['Paid', 'Refunded'], ['Issued']]);
    for (const matchCase of body.cases) expect(matchCase).not.toHaveProperty('variant');

    const root = await mkdtemp(path.join(tmpdir(), 'domaintrail-unstable-'));
    try {
        await writeFile(path.join(root, 'sales.dt'), source);
        expect(cliJson(root, 'show', '--all', '--format', 'json')).toEqual(result.model);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('model syntax errors return JSON diagnostics and a null model', async () => {
    const result = await checkModel({ 'sales/orders #1.dt': 'context Sales {' });
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'SYNTAX', file: 'sales/orders #1.dt', line: 1, severity: 'error' }));
    expect(result.model).toBeNull();
});

test('a storming syntax error still returns the whole .dt model', async () => {
    const result = await checkModel({ 'notes.dtes': 'storming {', 'sales.dt': 'context Sales { value Item { name: String } }' });
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'SYNTAX', file: 'notes.dtes' }));
    expect(result.model?.contexts.map(({ name }) => name)).toEqual(['Sales']);
    expect(result.model).not.toHaveProperty('modelErrors');
});

test('a semantic model error is reported alongside the partially resolved model', async () => {
    const result = await checkModel({ 'sales.dt': 'context Sales { value Item { name: Missing } }' });
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'M001', file: 'sales.dt', severity: 'error' }));
    expect(result.model).toMatchObject({ show: 'all', modelErrors: 1 });
});

test('the source globs in JSONC select which in-memory files to check and show', async () => {
    const result = await checkModel(
        {
            'model/sales.dt': 'context Sales { value Item { name: String } }',
            'model/drafts/unfinished.dt': 'context Draft {',
            'outside/other.dt': 'context Other {}',
            'model/notes.txt': 'not a model',
        },
        `{
          // Read model sources only, excluding drafts.
          "sources": ["model/**", "!model/drafts/**"],
        }`,
    );
    expect(result.diagnostics).toEqual([]);
    expect(result.model?.contexts.map(({ name }) => name)).toEqual(['Sales']);
});

test('invalid model configuration rejects with a config error', async () => {
    const error: unknown = await checkModel({}, '{ "sources": ["../outside/*.dt"] }').catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty('message', "domaintrail.jsonc: 'sources' must stay inside the directory of the config file: '../outside/*.dt'");
});
