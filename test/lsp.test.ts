import { afterEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { URI } from 'langium';
import { createMessageConnection, StreamMessageReader, StreamMessageWriter, type MessageConnection } from 'vscode-jsonrpc/node';
import type { Range } from 'vscode-languageserver';
import { cliDeps, runCli } from '@domaintrail/dt';
import { formatDomain } from '@domaintrail/modeling';

const BIN = path.join(import.meta.dir, '..', 'bin', 'dt.ts');

// each test starts a server process, which takes longer on a busy machine than the default 5 s allow
setDefaultTimeout(30_000);

interface PublishedDiagnostics {
    uri: string;
    diagnostics: { range: Range; severity: number; code: string; message: string; data?: { hint?: string } }[];
}

/** A language server started with `dt lsp` over stdio, and the diagnostics it last published per file. */
class Client {
    readonly diagnostics = new Map<string, PublishedDiagnostics['diagnostics']>();
    /** The messages of `window/showMessage`. */
    readonly messages: string[] = [];
    private readonly waiters: (() => void)[] = [];

    constructor(
        readonly root: string,
        private readonly process: ChildProcess,
        readonly connection: MessageConnection,
    ) {
        connection.onNotification('textDocument/publishDiagnostics', (p: PublishedDiagnostics) => {
            this.diagnostics.set(path.relative(root, URI.parse(p.uri).fsPath), p.diagnostics);
            for (const w of this.waiters.splice(0)) w();
        });
        connection.onRequest('client/registerCapability', () => null);
        connection.onRequest('workspace/configuration', () => []);
        connection.onNotification('window/showMessage', (p: { message: string }) => void this.messages.push(p.message));
        connection.onNotification('window/logMessage', () => {});
    }

    static async start(root: string, args: string[] = [], lspArgs: string[] = []): Promise<Client> {
        const child = spawn(process.execPath, [BIN, ...args, 'lsp', ...lspArgs], { cwd: root, stdio: ['pipe', 'pipe', 'inherit'] });
        const connection = createMessageConnection(new StreamMessageReader(child.stdout!), new StreamMessageWriter(child.stdin!));
        const client = new Client(root, child, connection);
        connection.listen();
        const uri = URI.file(root).toString();
        client.initializeResult = await connection.sendRequest('initialize', {
            processId: process.pid,
            rootUri: uri,
            workspaceFolders: [{ uri, name: 'test' }],
            capabilities: { textDocument: { publishDiagnostics: {}, hover: { contentFormat: ['markdown'] }, rename: { prepareSupport: true } } },
        });
        await connection.sendNotification('initialized', {});
        return client;
    }

    initializeResult: unknown;

    uri(file: string): string {
        return URI.file(path.join(this.root, file)).toString();
    }

    /** Waits until the diagnostics published for `file` satisfy `ok`. */
    async until(file: string, ok: (d: PublishedDiagnostics['diagnostics']) => boolean): Promise<PublishedDiagnostics['diagnostics']> {
        const deadline = Date.now() + 10_000;
        while (!(this.diagnostics.has(file) && ok(this.diagnostics.get(file)!))) {
            if (Date.now() > deadline) throw new Error(`no matching diagnostics for ${file}: ${JSON.stringify(this.diagnostics.get(file))}`);
            await new Promise<void>((resolve) => {
                this.waiters.push(resolve);
                setTimeout(resolve, 200);
            });
        }
        return this.diagnostics.get(file)!;
    }

    open(file: string, text: string): Promise<void> {
        return this.connection.sendNotification('textDocument/didOpen', { textDocument: { uri: this.uri(file), languageId: 'domaintrail', version: 1, text } });
    }

    request<T>(method: string, file: string, position: { line: number; character: number }, extra: object = {}): Promise<T> {
        return this.connection.sendRequest(method, { textDocument: { uri: this.uri(file) }, position, ...extra });
    }

    async stop(): Promise<void> {
        await this.connection.sendRequest('shutdown');
        await this.connection.sendNotification('exit');
        await new Promise((resolve) => this.process.once('exit', resolve));
        this.connection.dispose();
    }
}

/** Position of the `n`th occurrence (0-based) of `needle` in `text`, plus `offset` characters. */
function at(text: string, needle: string, offset = 0, n = 0): { line: number; character: number } {
    let index = -1;
    for (let i = 0; i <= n; i++) index = text.indexOf(needle, index + 1);
    if (index < 0) throw new Error(`'${needle}' not found`);
    const before = text.slice(0, index + offset).split('\n');
    return { line: before.length - 1, character: before.at(-1)!.length };
}

const COMMON = `shared context Common {
  /// An amount in yen.
  value Money "金額" { amount: Decimal }
}
`;

const SALES = `context Sales "販売" {
  id OrderId: UUID
  aggregate Order "注文" {
    id: OrderId
    total: Money
    lines: OrderLine[0..*]
    state Draft
    state Placed
    /// An order is never free.
    invariant positive "正の金額" { total.amount > 0 }
    command place() Draft -> Placed emits OrderPlaced
  }
  value OrderLine { quantity: Int }
  event OrderPlaced { orderId: OrderId }
}
`;

const BILLING = `context Billing {
  id InvoiceId: UUID
  aggregate Invoice {
    id: InvoiceId
    references order: Sales.OrderId -> Sales.Order
    state Open
  }
}
`;

const dirs: string[] = [];
const clients: Client[] = [];
afterEach(async () => {
    for (const c of clients.splice(0)) await c.stop();
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function workspace(files: Record<string, string>): Promise<string> {
    // the real path, as the server sees the directory it runs in (/var is /private/var on macOS)
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'domaintrail-lsp-')));
    dirs.push(dir);
    for (const [name, text] of Object.entries(files)) await writeFile(path.join(dir, name), text);
    return dir;
}

async function start(files: Record<string, string>, args: string[] = []): Promise<Client> {
    const client = await Client.start(await workspace(files), args);
    clients.push(client);
    return client;
}

/** The diagnostics of `dt check --format json` for one file of the same workspace, as `line:col severity code message`. */
async function checkOutput(root: string, file: string): Promise<string[]> {
    const lines: string[] = [];
    await runCli(['-r', root, 'check', '--format', 'json'], { out: (l) => lines.push(l), err: (l) => lines.push(l) }, cliDeps());
    const { diagnostics } = JSON.parse(lines.join('\n')) as {
        diagnostics: { file: string; line: number; column: number; severity: string; code: string; message: string; hint?: string }[];
    };
    return diagnostics
        .filter((d) => d.file === file)
        .map((d) => `${d.line}:${d.column} ${d.severity} ${d.code} ${d.message}${d.hint ? `\nhint: ${d.hint}` : ''}`);
}

const asCheckLines = (d: PublishedDiagnostics['diagnostics']): string[] =>
    d.map(
        (x) =>
            `${x.range.start.line + 1}:${x.range.start.character + 1} ${x.severity === 1 ? 'error' : x.severity === 2 ? 'warning' : 'info'} ${x.code} ${x.message}`,
    );

describe('dt lsp', () => {
    test('answers initialize with the features it offers', async () => {
        const client = await start({ 'common.dt': COMMON });
        const { capabilities } = client.initializeResult as { capabilities: Record<string, unknown> };
        expect(capabilities).toMatchObject({
            definitionProvider: true,
            referencesProvider: true,
            hoverProvider: true,
            documentSymbolProvider: true,
            renameProvider: { prepareProvider: true },
            completionProvider: expect.any(Object),
            documentFormattingProvider: true,
        });
    });

    test('formats a document as dt fmt does, and leaves one with syntax errors alone', async () => {
        const optionalAccess = `context Shipping {
  value Address {
    city: String
  }
  function cityOrBlank(address: Address?): String { address ?. city ?? "" }
}
`;
        const client = await start({ 'common.dt': COMMON, 'shipping.dt': optionalAccess, 'broken.dt': 'context Broken { id X UUID }\n' });
        await client.until('broken.dt', () => true);
        const format = (file: string) =>
            client.connection.sendRequest<{ newText: string }[]>('textDocument/formatting', {
                textDocument: { uri: client.uri(file) },
                options: { tabSize: 2, insertSpaces: true },
            });
        expect((await format('common.dt')).map((e) => e.newText)).toEqual([formatDomain(COMMON)]);
        expect(formatDomain(COMMON)).not.toBe(COMMON);
        expect((await format('shipping.dt')).map((e) => e.newText)).toEqual([optionalAccess.replace('address ?. city', 'address?.city')]);
        expect(await format('broken.dt')).toEqual([]);
    });

    test('leaves a first expression without an else unformatted', async () => {
        const file = 'broken.dt';
        const client = await start({ [file]: 'context Broken { function pick(a: Bool): Int { first { a => 1 } } }' });
        await client.until(file, (diagnostics) => diagnostics.some(({ code }) => code === 'SYNTAX'));
        expect(
            await client.connection.sendRequest('textDocument/formatting', {
                textDocument: { uri: client.uri(file) },
                options: { tabSize: 2, insertSpaces: true },
            }),
        ).toEqual([]);
    });

    test('publishes the diagnostics of dt check, cross-file and rule-only ones included', async () => {
        const client = await start({
            'common.dt': COMMON,
            'sales.dt': SALES.replace('total.amount > 0', 'total.length > 0'),
            'billing.dt': BILLING.replace('-> Sales.Order', '-> Sales.Missing'),
        });
        const billing = await client.until('billing.dt', (d) => d.length > 0);
        const sales = await client.until('sales.dt', (d) => d.length > 0);
        expect(sales.map((d) => d.code)).toEqual(['M009']);
        expect(billing.map((d) => d.code)).toEqual(['M001']);
        expect(asCheckLines(sales)).toEqual(await checkOutput(client.root, 'sales.dt'));
        expect(asCheckLines(billing)).toEqual(await checkOutput(client.root, 'billing.dt'));
        expect(await client.until('common.dt', () => true)).toEqual([]);
    });

    test('publishes expression findings with the same severity and sites as dt check', async () => {
        const source = `context Sales {
  primitive Empty: Int { value in 5..2 }
  function qualifiesForReview(x: Int, unused: Int): Bool { x > 4 || x <= 4 }
}
`;
        const file = 'sales.dt';
        const client = await start({ [file]: source });
        const diagnostics = await client.until(file, (d) => d.some(({ code }) => code === 'M062'));
        expect(diagnostics.map(({ code, severity }) => [code, severity])).toEqual([
            ['M061', 1],
            ['M063', 2],
            ['M062', 2],
        ]);
        const chain = 'x > 4 || x <= 4';
        expect(diagnostics[2]?.range).toEqual({ start: at(source, chain), end: at(source, chain, chain.length) });
        expect(asCheckLines(diagnostics)).toEqual(await checkOutput(client.root, file));

        const warningOnly = source.replace('  primitive Empty: Int { value in 5..2 }\n', '');
        const root = await workspace({ [file]: warningOnly });
        const output: string[] = [];
        const code = await runCli(['-r', root, 'check'], { out: (line) => output.push(line), err: (line) => output.push(line) }, cliDeps());
        expect(code).toBe(0);
        expect(output.join('\n')).toContain('warning M062');
        expect(output.join('\n')).toContain('warning M063');
    });

    test('publishes command findings with the same codes and ranges as dt check --json', async () => {
        const file = 'rating.dt';
        const source = `context Review {
  id RatingId: UUID
  error Refused
  aggregate Rating {
    id: RatingId
    count: Int
    initial Pending
    state Pending
    state Finished
    invariant positive { count > 0 }
    create command start(id: RatingId)
      -> Pending
      changes id = id, count = 0
    command refuse(score: Int) Pending -> Finished
      requires high { score >= 80 } else Refused
      requires low { score < 80 } else Refused
    command ensure(score: Int) Pending -> Finished
      requires high { score >= 80 } else Refused
      requires redundant { score >= 79 } else Refused
      changes count = score
      ensures { after.count < 80 }
    command overlap(score: Int) {
      outcome accept: Pending -> Finished select { score >= 80 }
      outcome reject: Pending -> Pending select { score <= 80 }
    }
    command gap(score: Int) {
      outcome accept: Pending -> Finished select { score > 80 }
      outcome reject: Pending -> Pending select { score < 80 }
    }
  }
}`;
        const client = await start({ [file]: source });
        const diagnostics = await client.until(file, (d) => d.some(({ code }) => code === 'M069'));
        expect(diagnostics.map(({ code, severity }) => [code, severity])).toEqual([
            ['M065', 1],
            ['M064', 1],
            ['M067', 2],
            ['M066', 1],
            ['M068', 2],
            ['M069', 2],
        ]);
        expect(asCheckLines(diagnostics)).toEqual(await checkOutput(client.root, file));
    });

    test('publishes lifecycle paths with the same codes and ranges as dt check --json', async () => {
        const source = `context Sales {
  id OrderId: UUID
  aggregate Order {
    id: OrderId
    state Draft
    state Committed
    state Holding
    state Review
    state Shipped
    initial Draft
    create command open(id: OrderId) -> Draft changes id = id
    command authorize() Draft -> Committed
    command bypass() Draft -> Committed
    command pause() Draft -> Holding
    command hold() Holding -> Review
    command revisit() Review -> Holding
    command finish() Draft | Shipped -> Committed
    command archive() { outcome archived: Shipped -> Committed }
    rule AuthorizedCommit {
      requires Committed: authorize
    }
  }
}
`;
        const file = 'sales.dt';
        const client = await start({ [file]: source });
        const diagnostics = await client.until(file, (d) => d.some(({ code }) => code === 'M053'));
        expect(diagnostics.map(({ code }) => code)).toEqual(['M052', 'M052', 'M028', 'M028', 'M053']);
        expect(diagnostics[0]?.range).toEqual({ start: at(source, 'Holding'), end: at(source, 'Holding', 'Holding'.length) });
        expect(diagnostics[4]?.range).toEqual({ start: at(source, 'authorize', 0, 1), end: at(source, 'authorize', 'authorize'.length, 1) });
        for (const occurrence of [1, 2]) {
            expect(diagnostics[occurrence + 1]?.range).toEqual({
                start: at(source, 'Shipped', 0, occurrence),
                end: at(source, 'Shipped', 'Shipped'.length, occurrence),
            });
        }

        const lines: string[] = [];
        const code = await runCli(['-r', client.root, 'check', '--json'], { out: (line) => lines.push(line), err: (line) => lines.push(line) }, cliDeps());
        expect(code).toBe(2);
        expect(JSON.parse(lines.join('\n')).diagnostics).toEqual(
            diagnostics.map(({ code, message, range, severity }) => ({
                code,
                message,
                severity: severity === 1 ? 'error' : 'warning',
                file,
                line: range.start.line + 1,
                column: range.start.character + 1,
                endLine: range.end.line + 1,
                endColumn: range.end.character + 1,
            })),
        );
    });

    test('appends the hint of a diagnostic to its message, and carries it in data', async () => {
        const client = await start({ 'common.dt': COMMON, 'sales.dt': SALES.replace('Draft -> Placed', 'Draft -> Placd') });
        const [d] = await client.until('sales.dt', (d) => d.length > 0);
        expect(d).toMatchObject({
            code: 'M006',
            message: "Cannot resolve state 'Placd' in this aggregate.\nhint: did you mean 'Placed'?",
            data: { hint: "did you mean 'Placed'?" },
        });
        expect(asCheckLines([d])).toEqual(await checkOutput(client.root, 'sales.dt'));
    });

    test("M025: a context's second description is reported on its `///`, as dt check does", async () => {
        const client = await start({
            'common.dt': COMMON,
            'sales.dt': `/// Selling.\n${SALES}`,
            'sales2.dt': '/// More selling.\ncontext Sales {\n  value Note { text: String }\n}\n',
        });
        const second = await client.until('sales2.dt', (d) => d.length > 0);
        expect(second).toMatchObject([
            {
                range: { start: { line: 0, character: 0 } },
                severity: 1,
                code: 'M025',
                message:
                    "Context 'Sales' already has a description at sales.dt:1.\nhint: merge this description into the one at sales.dt:1, and remove it here",
                data: { hint: 'merge this description into the one at sales.dt:1, and remove it here' },
            },
        ]);
        expect(asCheckLines(second)).toEqual(await checkOutput(client.root, 'sales2.dt'));
        expect(await client.until('sales.dt', () => true)).toEqual([]);
    });

    test('a rule over the whole workspace (M010) is reported, and follows unsaved edits', async () => {
        const client = await start({ 'common.dt': COMMON, 'sales.dt': SALES, 'billing.dt': BILLING });
        await client.until('sales.dt', (d) => d.length === 0);
        // a field of one state used in an invariant of the whole aggregate
        const edited = SALES.replace('state Placed', 'state Placed { placedAt: Timestamp }').replace('total.amount > 0', 'placedAt != null');
        await client.connection.sendNotification('textDocument/didOpen', {
            textDocument: { uri: client.uri('sales.dt'), languageId: 'domaintrail', version: 1, text: edited },
        });
        const diagnostics = await client.until('sales.dt', (d) => d.length > 0);
        await writeFile(path.join(client.root, 'sales.dt'), edited);
        expect(asCheckLines(diagnostics)).toEqual(await checkOutput(client.root, 'sales.dt'));
        expect(diagnostics.map((d) => d.code)).toContain('M010');

        await client.connection.sendNotification('textDocument/didChange', {
            textDocument: { uri: client.uri('sales.dt'), version: 2 },
            contentChanges: [{ text: SALES }],
        });
        expect(await client.until('sales.dt', (d) => d.length === 0)).toEqual([]);
    });

    test('goes to definitions in other files and finds references across contexts', async () => {
        const client = await start({ 'common.dt': COMMON, 'sales.dt': SALES, 'billing.dt': BILLING });
        await client.until('billing.dt', () => true);
        const definition = await client.request<{ targetUri: string; targetSelectionRange: { start: { line: number } } }[]>(
            'textDocument/definition',
            'billing.dt',
            at(BILLING, '-> Sales.Order', '-> Sales.'.length),
        );
        expect(definition.map((d) => [d.targetUri, d.targetSelectionRange.start.line])).toEqual([[client.uri('sales.dt'), at(SALES, 'aggregate Order').line]]);

        const shared = await client.request<{ targetUri: string }[]>('textDocument/definition', 'sales.dt', at(SALES, 'Money'));
        expect(shared.map((d) => d.targetUri)).toEqual([client.uri('common.dt')]);

        const refs = await client.request<{ uri: string; range: { start: { line: number } } }[]>('textDocument/references', 'sales.dt', at(SALES, 'OrderId'), {
            context: { includeDeclaration: false },
        });
        expect(refs.map((r) => `${path.basename(URI.parse(r.uri).fsPath)}:${r.range.start.line}`).sort()).toEqual(
            [
                `billing.dt:${at(BILLING, 'Sales.OrderId').line}`,
                `sales.dt:${at(SALES, 'id: OrderId').line}`,
                `sales.dt:${at(SALES, 'orderId: OrderId').line}`,
            ].sort(),
        );
    });

    test('hovers show kind, label, description and the expression of an invariant', async () => {
        const client = await start({ 'common.dt': COMMON, 'sales.dt': SALES, 'billing.dt': BILLING });
        await client.until('sales.dt', () => true);
        const hover = (file: string, pos: { line: number; character: number }) =>
            client.request<{ contents: { value: string } } | null>('textDocument/hover', file, pos).then((h) => h?.contents.value);
        expect(await hover('billing.dt', at(BILLING, '-> Sales.Order', '-> Sales.'.length))).toBe('**aggregate `Order`** 注文 — `Sales.Order`');
        expect(await hover('sales.dt', at(SALES, 'Money'))).toBe('**value `Money`** 金額 — `Common.Money`\n\nAn amount in yen.');
        expect(await hover('sales.dt', at(SALES, 'positive'))).toBe(
            '**invariant `positive`** 正の金額 — `Sales.Order`\n\nAn order is never free.\n\n```dt\n{ total.amount > 0 }\n```',
        );
        expect(await hover('sales.dt', at(SALES, 'total:'))).toBe('**field `total: Money`** 金額 — `Sales.Order`');
    });

    test('outlines declarations', async () => {
        const client = await start({ 'common.dt': COMMON, 'sales.dt': SALES });
        await client.until('sales.dt', () => true);
        type Symbol = { name: string; children?: Symbol[] };
        const symbols = await client.connection.sendRequest<Symbol[]>('textDocument/documentSymbol', { textDocument: { uri: client.uri('sales.dt') } });
        const names = (s: Symbol[]): unknown[] => s.map((x) => (x.children ? [x.name, names(x.children)] : x.name));
        expect(names(symbols)).toEqual([
            [
                'Sales',
                [
                    'OrderId',
                    ['Order', ['id', 'total', 'lines', 'Draft', 'Placed', 'positive', 'place']],
                    ['OrderLine', ['quantity']],
                    ['OrderPlaced', ['orderId']],
                ],
            ],
        ]);
    });

    test('renames a declaration and its references in every file, keeping qualified names qualified', async () => {
        const client = await start({ 'common.dt': COMMON, 'sales.dt': SALES, 'billing.dt': BILLING });
        await client.until('billing.dt', () => true);
        const range = await client.request<{ start: { character: number }; end: { character: number } }>(
            'textDocument/prepareRename',
            'billing.dt',
            at(BILLING, '-> Sales.Order', '-> Sales.'.length),
        );
        expect(BILLING.split('\n')[at(BILLING, 'Sales.Order').line].slice(range.start.character, range.end.character)).toBe('Order');

        const edit = await client.request<{
            changes: Record<string, { range: { start: { line: number; character: number }; end: { character: number } }; newText: string }[]>;
        }>('textDocument/rename', 'billing.dt', at(BILLING, '-> Sales.Order', '-> Sales.'.length), { newName: 'PurchaseOrder' });
        const apply = (text: string, edits: (typeof edit.changes)[string] = []) => {
            const lines = text.split('\n');
            for (const e of [...edits].sort((a, b) => b.range.start.line - a.range.start.line || b.range.start.character - a.range.start.character)) {
                const l = lines[e.range.start.line];
                lines[e.range.start.line] = l.slice(0, e.range.start.character) + e.newText + l.slice(e.range.end.character);
            }
            return lines.join('\n');
        };
        expect(apply(BILLING, edit.changes[client.uri('billing.dt')])).toBe(BILLING.replace('-> Sales.Order', '-> Sales.PurchaseOrder'));
        expect(apply(SALES, edit.changes[client.uri('sales.dt')])).toBe(SALES.replace('aggregate Order', 'aggregate PurchaseOrder renamed from Order'));

        // fields are also named in expressions, which are not references: not renamed
        expect(await client.request('textDocument/prepareRename', 'sales.dt', at(SALES, 'total:'))).toBeNull();
    });

    test('correlation links navigate and rename across policy, event and emitter files', async () => {
        const sales = SALES.replace('event OrderPlaced { orderId: OrderId }', 'event OrderPlaced { references orderId: OrderId -> Order from emitter }');
        const billing = BILLING.replace(
            '    state Open',
            `    state Open
    create command issue(id: InvoiceId, order: Sales.OrderId) -> Open changes id = id, order = order
    command pay() Open -> Open emits InvoicePaid`,
        );
        const events = `context Billing {
  event InvoicePaid {
    references invoiceId: InvoiceId -> Invoice from emitter
    references originalOrder: Sales.OrderId -> Sales.Order from emitter.order
  }
}
`;
        const policies = 'context Billing { policy BillPlaced when Sales.OrderPlaced -> Invoice.issue by order = orderId }';
        const client = await start({ 'common.dt': COMMON, 'sales.dt': sales, 'billing.dt': billing, 'events.dt': events, 'policies.dt': policies });
        expect(await client.until('policies.dt', () => true)).toEqual([]);
        expect(await client.until('events.dt', () => true)).toEqual([]);
        const target = at(policies, 'by order', 3);
        const selected = at(policies, '= orderId', 2);
        const emitter = at(events, 'emitter.order', 'emitter.'.length);
        type Position = { line: number; character: number };
        type Range = { start: Position; end: Position };
        type Edits = { changes: Record<string, { range: Range; newText: string }[]> };
        const references = await client.request<{ uri: string; range: Range }[]>('textDocument/references', 'events.dt', emitter, {
            context: { includeDeclaration: true },
        });
        expect(references.map(({ uri, range }) => [uri, range.start])).toEqual(
            expect.arrayContaining([
                [client.uri('events.dt'), emitter],
                [client.uri('policies.dt'), target],
                [client.uri('billing.dt'), at(billing, 'references order', 'references '.length)],
            ]),
        );
        expect(await client.request('textDocument/prepareRename', 'policies.dt', selected)).toEqual({
            start: selected,
            end: { ...selected, character: selected.character + 'orderId'.length },
        });
        const renameRole = await client.request<Edits>('textDocument/rename', 'policies.dt', selected, { newName: 'origin' });
        expect(renameRole.changes[client.uri('sales.dt')]?.map((edit) => [edit.range.start, edit.newText])).toEqual([
            [at(sales, 'references orderId', 'references '.length), 'origin'],
        ]);
        expect(renameRole.changes[client.uri('policies.dt')]?.map((edit) => [edit.range.start, edit.newText])).toEqual([[selected, 'origin']]);
        const renameReference = await client.request<Edits>('textDocument/rename', 'events.dt', emitter, { newName: 'purchase' });
        expect(renameReference.changes[client.uri('events.dt')]?.map((edit) => [edit.range.start, edit.newText])).toEqual([[emitter, 'purchase']]);
        expect(renameReference.changes[client.uri('policies.dt')]?.map((edit) => [edit.range.start, edit.newText])).toEqual([[target, 'purchase']]);
        expect(renameReference.changes[client.uri('billing.dt')]?.map((edit) => [edit.range.start, edit.newText])).toEqual(
            expect.arrayContaining([
                [at(billing, 'references order', 'references '.length), 'purchase'],
                [at(billing, ', order = order', 2), 'purchase'],
            ]),
        );
    });

    test('correlation rename follows expression uses and match bindings, preserving shadowed names', async () => {
        const source = `context Dispatch {
  id OrderId: UUID
  id ShipmentId: UUID
  aggregate Order {
    id: OrderId
    create command place(id: OrderId) -> Open changes id = id emits OrderPlaced
    state Open
  }
  aggregate Shipment {
    id: ShipmentId
    references order: OrderId -> Order unique
    invariant hasOrder { order != id }
    invariant matched { match (this) { Active { order } => order == order } }
    create command request(id: ShipmentId, order: OrderId) -> Active
      changes id = id, order = order
      emits ShipmentRequested
      ensures { emitted.ShipmentRequested.orderRef == after.order }
    state Active
  }
  event OrderPlaced { references orderId: OrderId -> Order from emitter }
  event ShipmentRequested { references orderRef: OrderId -> Order from emitter.order }
  policy F when OrderPlaced -> Shipment.request by order = orderId
  function held(shipment: Shipment): OrderId { shipment.order }
  function unrelated(order: OrderId): Bool { order == order }
}`;
        const file = 'dispatch.dt';
        const client = await start({ [file]: source });
        // The review probe compares two different ID types and the event lacks a shipment ID. Both operand names still resolve.
        expect((await client.until(file, () => true)).map((diagnostic) => diagnostic.code)).toEqual(['M009', 'M017', 'M062']);
        type Edit = { range: { start: { line: number; character: number }; end: { line: number; character: number } }; newText: string };
        const rename = async (position: { line: number; character: number }, newName: string) => {
            const { changes } = await client.request<{ changes: Record<string, Edit[]> }>('textDocument/rename', file, position, { newName });
            const offset = ({ line, character }: { line: number; character: number }) =>
                source
                    .split('\n')
                    .slice(0, line)
                    .reduce((sum, text) => sum + text.length + 1, 0) + character;
            return changes[client.uri(file)]
                .sort((a, b) => offset(b.range.start) - offset(a.range.start))
                .reduce((text, edit) => text.slice(0, offset(edit.range.start)) + edit.newText + text.slice(offset(edit.range.end)), source);
        };
        expect(await rename(at(source, 'order != id'), 'parent')).toBe(
            source
                .replace('references order:', 'references parent:')
                .replace('order != id', 'parent != id')
                .replace('Active { order } => order == order', 'Active { parent } => parent == parent')
                .replaceAll('after.order', 'after.parent')
                .replace('changes id = id, order = order', 'changes id = id, parent = order')
                .replace('emitter.order', 'emitter.parent')
                .replace('shipment.order', 'shipment.parent')
                .replace('by order = orderId', 'by parent = orderId'),
        );
        expect(await rename(at(source, 'ShipmentRequested.orderRef', 'ShipmentRequested.'.length), 'parentRef')).toBe(
            source.replace('references orderRef:', 'references parentRef:').replace('ShipmentRequested.orderRef', 'ShipmentRequested.parentRef'),
        );
    });

    test('correlation rename refuses a member use whose receiver cannot be resolved', async () => {
        const billing = BILLING.replace('    state Open', '    state Open\n    command pay() Open -> Open ensures { missing.order == after.order }');
        const client = await start({ 'common.dt': COMMON, 'sales.dt': SALES, 'billing.dt': billing });
        await client.until('billing.dt', (diagnostics) => diagnostics.some((d) => d.code === 'M001'));
        const position = at(billing, 'references order', 'references '.length);
        expect(await client.request('textDocument/prepareRename', 'billing.dt', position)).toBeNull();
        expect(await client.request('textDocument/rename', 'billing.dt', position, { newName: 'purchase' })).toBeNull();
    });

    test('correlation rename is unavailable while an empty first expression is in the workspace', async () => {
        const client = await start({
            'common.dt': COMMON,
            'sales.dt': SALES,
            'billing.dt': BILLING,
            'draft.dt': 'context Draft { function pick(): Int { first {} } }',
        });
        await client.until('draft.dt', (diagnostics) => diagnostics.some(({ code }) => code === 'SYNTAX'));
        const position = at(BILLING, 'references order', 'references '.length);
        expect(await client.request('textDocument/prepareRename', 'billing.dt', position)).toBeNull();
        expect(await client.request('textDocument/rename', 'billing.dt', position, { newName: 'purchase' })).toBeNull();
    });

    test('hovers on a command list its emits entries; renaming a state renames it in `when` too', async () => {
        const sales = SALES.replace('emits OrderPlaced', 'emits OrderPlaced[1..*] when Draft -> Placed');
        const client = await start({ 'common.dt': COMMON, 'sales.dt': sales });
        expect(await client.until('sales.dt', () => true)).toEqual([]);
        const hover = await client.request<{ contents: { value: string } } | null>('textDocument/hover', 'sales.dt', at(sales, 'place'));
        expect(hover?.contents.value).toBe('**command `place`** — `Sales.Order:place`\n\n```dt\nemits OrderPlaced[1..*] when Draft -> Placed\n```');
        const edit = await client.request<{
            changes: Record<string, { range: { start: { line: number; character: number }; end: { character: number } }; newText: string }[]>;
        }>('textDocument/rename', 'sales.dt', at(sales, 'state Placed', 'state '.length), { newName: 'Ordered' });
        const edits = edit.changes[client.uri('sales.dt')];
        expect(edits.map((e) => [e.range.start.line, sales.split('\n')[e.range.start.line].slice(e.range.start.character, e.range.end.character)])).toEqual(
            expect.arrayContaining([
                [at(sales, 'state Placed').line, 'Placed'],
                [at(sales, 'when Draft').line, 'Placed'],
            ]),
        );
        expect(edits.filter((e) => e.range.start.line === at(sales, 'when Draft').line)).toHaveLength(2); // the transition and `when`
    });

    test('a verified type: hover with what it verifies, in the outline, renamed with its uses', async () => {
        const sales = `context Sales {
  id CustomerId: UUID
  /// Used by no other customer.
  verified AvailableEmail "未使用" of String for CustomerId? errors EmailTaken
  aggregate Customer {
    id: CustomerId
    email: String
    command changeEmail(email: AvailableEmail) changes email
  }
  error EmailTaken
}
`;
        const client = await start({ 'sales.dt': sales });
        expect(await client.until('sales.dt', () => true)).toEqual([]);
        const hover = await client.request<{ contents: { value: string } } | null>('textDocument/hover', 'sales.dt', at(sales, 'AvailableEmail'));
        expect(hover?.contents.value).toBe(
            '**verified `AvailableEmail`** 未使用 — `Sales.AvailableEmail`\n\nUsed by no other customer.\n\n```dt\nof String for CustomerId? errors EmailTaken\n```',
        );
        type Symbol = { name: string; children?: Symbol[] };
        const symbols = await client.connection.sendRequest<Symbol[]>('textDocument/documentSymbol', { textDocument: { uri: client.uri('sales.dt') } });
        expect(symbols[0].children?.map((x) => x.name)).toEqual(['CustomerId', 'AvailableEmail', 'Customer', 'EmailTaken']);
        const edit = await client.request<{ changes: Record<string, { range: { start: { line: number } } }[]> }>(
            'textDocument/rename',
            'sales.dt',
            at(sales, 'AvailableEmail'),
            {
                newName: 'FreeEmail',
            },
        );
        expect(edit.changes[client.uri('sales.dt')].map((e) => e.range.start.line).sort((a, b) => a - b)).toEqual([
            at(sales, 'AvailableEmail').line,
            at(sales, 'email: AvailableEmail').line,
        ]);
    });

    test('hovers on a command list its changes; the outline and renames are unaffected by them', async () => {
        const sales = SALES.replace('command place() Draft -> Placed', 'command place() Draft -> Placed changes total, lines');
        const client = await start({ 'common.dt': COMMON, 'sales.dt': sales });
        expect(await client.until('sales.dt', () => true)).toEqual([]);
        const hover = await client.request<{ contents: { value: string } } | null>('textDocument/hover', 'sales.dt', at(sales, 'place'));
        expect(hover?.contents.value).toBe('**command `place`** — `Sales.Order:place`\n\n```dt\nchanges total, lines\n```\n\n```dt\nemits OrderPlaced\n```');
        type Symbol = { name: string; children?: Symbol[] };
        const symbols = await client.connection.sendRequest<Symbol[]>('textDocument/documentSymbol', { textDocument: { uri: client.uri('sales.dt') } });
        expect(symbols[0].children![1].children!.map((s) => s.name)).toEqual(['id', 'total', 'lines', 'Draft', 'Placed', 'positive', 'place']);
        // the names in `changes` are fields, which are not renamed (as in expressions)
        expect(await client.request('textDocument/prepareRename', 'sales.dt', at(sales, 'changes total', 'changes '.length))).toBeNull();
        const edit = await client.request<{ changes: Record<string, unknown[]> }>(
            'textDocument/rename',
            'sales.dt',
            at(sales, 'state Placed', 'state '.length),
            { newName: 'Ordered' },
        );
        expect(edit.changes[client.uri('sales.dt')]).toHaveLength(2);
    });

    test('policy hints give the default declaration for replacement IDs and unrelated emitters', async () => {
        const sales = `context Sales {
  id OrderId: UUID
  id OtherId: UUID
  id ShipmentId: UUID
  aggregate Order { id: OrderId command replace() emits OrderReplaced }
  aggregate Other { id: OtherId command report() emits Noted }
  aggregate Shipment { id: ShipmentId references order: OrderId -> Order command cancel() }
  event OrderReplaced {
    references orderId: OrderId -> Order from emitter
    replacementFor: OrderId
  }
  event Noted { otherId: OtherId order: OrderId }
  policy CancelReplaced when OrderReplaced -> Shipment.cancel
  policy CancelNoted when Noted -> Shipment.cancel
}`;
        const client = await start({ 'sales.dt': sales });
        const diagnostics = await client.until('sales.dt', () => true);
        expect(diagnostics).toEqual([
            expect.objectContaining({
                code: 'M040',
                severity: 4,
                message:
                    "Policy 'CancelReplaced' has an application-selected target.\nhint: Compatible routes: 'order = replacementFor' (field has no role), 'order = orderId' (declared route needs `all`). Declare `references replacementFor: Sales.OrderId -> Sales.Order` on event Sales.OrderReplaced. Write `by order = orderId all` to select that route. For a role targeting Sales.Order, add `from emitter` only if the field holds the emitter's own ID. Write `by application` to keep the target application-selected.",
            }),
            expect.objectContaining({
                code: 'M040',
                severity: 4,
                message:
                    "Policy 'CancelNoted' has an application-selected target.\nhint: Compatible routes: 'order = order' (field has no role). Declare `references order: Sales.OrderId -> Sales.Order` on event Sales.Noted. Write `by application` to keep the target application-selected.",
            }),
        ]);
    });

    test('policies: hover, outline, and renaming the event or the command updates them', async () => {
        const billing = BILLING.replace('    state Open\n', '    state Open\n    create command issue(id: InvoiceId) -> Open changes id = id, order\n').replace(
            '  id InvoiceId: UUID\n',
            '  id InvoiceId: UUID\n  /// Bill what is placed.\n  policy BillPlaced "請求する" when Sales.OrderPlaced -> Invoice.issue\n',
        );
        const client = await start({ 'common.dt': COMMON, 'sales.dt': SALES, 'billing.dt': billing });
        expect(await client.until('billing.dt', () => true)).toEqual([
            expect.objectContaining({
                code: 'M040',
                severity: 4,
                message: expect.stringContaining(
                    "Declare `references orderId: Sales.OrderId -> Sales.Order` on event Sales.OrderPlaced. For a role targeting Sales.Order, add `from emitter` only if the field holds the emitter's own ID. Write `by application` to keep the target application-selected.",
                ),
            }),
        ]);
        expect(await checkOutput(client.root, 'billing.dt')).toEqual([]);
        const hover = (file: string, pos: { line: number; character: number }) =>
            client.request<{ contents: { value: string } } | null>('textDocument/hover', file, pos).then((h) => h?.contents.value);
        expect(await hover('billing.dt', at(billing, 'BillPlaced'))).toBe(
            '**policy `BillPlaced`** 請求する — `Billing.BillPlaced`\n\nBill what is placed.\n\n```dt\nwhen Sales.OrderPlaced -> Invoice.issue\n```\n\nAfter the event, the command is run — eventually, by any mechanism.',
        );
        expect(await hover('billing.dt', at(billing, 'command issue', 'command '.length))).toBe(
            '**create command `issue`** — `Billing.Invoice:issue`\n\n```dt\nchanges id, order\n```\n\nRun by policy `Billing.BillPlaced` (when Sales.OrderPlaced)',
        );
        expect(await hover('sales.dt', at(SALES, 'event OrderPlaced', 'event '.length))).toBe(
            '**event `OrderPlaced`** — `Sales.OrderPlaced`\n\nReacted to by policy `Billing.BillPlaced` (-> Invoice.issue)',
        );

        type Symbol = { name: string; children?: Symbol[] };
        const symbols = await client.connection.sendRequest<Symbol[]>('textDocument/documentSymbol', { textDocument: { uri: client.uri('billing.dt') } });
        expect(symbols[0].children!.map((s) => s.name)).toEqual(['InvoiceId', 'BillPlaced', 'Invoice']);

        type Edits = { changes: Record<string, { range: { start: { line: number; character: number }; end: { character: number } }; newText: string }[]> };
        const renamed = (text: string, file: string, edit: Edits) => {
            const lines = text.split('\n');
            for (const e of [...(edit.changes[client.uri(file)] ?? [])].sort((a, b) => b.range.start.character - a.range.start.character)) {
                const l = lines[e.range.start.line];
                lines[e.range.start.line] = l.slice(0, e.range.start.character) + e.newText + l.slice(e.range.end.character);
            }
            return lines.join('\n');
        };
        // the command, from the policy and from its declaration
        const byPolicy = await client.request<Edits>('textDocument/rename', 'billing.dt', at(billing, 'Invoice.issue', 'Invoice.'.length), { newName: 'bill' });
        expect(renamed(billing, 'billing.dt', byPolicy)).toBe(
            billing.replace('Invoice.issue', 'Invoice.bill').replace('command issue', 'command bill renamed from issue'),
        );
        const byCommand = await client.request<Edits>('textDocument/rename', 'billing.dt', at(billing, 'command issue', 'command '.length), {
            newName: 'bill',
        });
        expect(renamed(billing, 'billing.dt', byCommand)).toBe(
            billing.replace('Invoice.issue', 'Invoice.bill').replace('command issue', 'command bill renamed from issue'),
        );
        // the event (qualified in the policy) and the aggregate
        const event = await client.request<Edits>('textDocument/rename', 'sales.dt', at(SALES, 'event OrderPlaced', 'event '.length), {
            newName: 'OrderSubmitted',
        });
        expect(renamed(billing, 'billing.dt', event)).toBe(billing.replace('Sales.OrderPlaced', 'Sales.OrderSubmitted'));
        const aggregate = await client.request<Edits>('textDocument/rename', 'billing.dt', at(billing, 'aggregate Invoice', 'aggregate '.length), {
            newName: 'Bill',
        });
        expect(renamed(billing, 'billing.dt', aggregate)).toBe(
            billing.replace('-> Invoice.issue', '-> Bill.issue').replace('aggregate Invoice', 'aggregate Bill renamed from Invoice'),
        );
    });

    test('uses the config of --root and its sources', async () => {
        const dir = await workspace({});
        const root = path.join(dir, 'domain');
        await Bun.write(path.join(root, 'domaintrail.jsonc'), JSON.stringify({ sources: ['model/**/*.dt'] }));
        await Bun.write(path.join(root, 'model', 'sales.dt'), SALES.replace('total: Money', 'total: Missing'));
        await Bun.write(path.join(root, 'ignored.dt'), 'context {');
        const client = await Client.start(dir, ['-r', 'domain']);
        clients.push(client);
        const sales = await client.until(path.join('domain', 'model', 'sales.dt'), (d) => d.length > 0);
        expect(sales.map((d) => d.code)).toEqual(['M001']);
        expect(client.diagnostics.has(path.join('domain', 'ignored.dt'))).toBe(false);
    });

    test('loads the files dt check loads: those ignored by .gitignore are not', async () => {
        const dir = await workspace({ '.gitignore': 'copy/\n', 'common.dt': COMMON, 'sales.dt': SALES.replace('total: Money', 'total: Missing') });
        await Bun.write(path.join(dir, 'copy', 'common.dt'), COMMON);
        await Bun.write(path.join(dir, 'copy', 'sales.dt'), SALES);
        const client = await Client.start(dir);
        clients.push(client);
        const sales = await client.until('sales.dt', (d) => d.length > 0);
        expect(asCheckLines(sales)).toEqual(await checkOutput(dir, 'sales.dt'));
        expect(sales.map((d) => d.code)).toEqual(['M001']);
        expect(await client.until('common.dt', () => true)).toEqual([]);
        expect([...client.diagnostics.keys()].filter((f) => f.startsWith('copy'))).toEqual([]);
    });

    test('without a config file, the nearest config of an opened document becomes the workspace', async () => {
        const dir = await workspace({ 'other.dt': 'context {' });
        await Bun.write(path.join(dir, 'shop', 'domaintrail.jsonc'), JSON.stringify({ sources: ['model/**/*.dt'] }));
        await Bun.write(path.join(dir, 'shop', 'model', 'common.dt'), COMMON);
        const sales = SALES.replace('total: Money', 'total: Missing');
        await Bun.write(path.join(dir, 'shop', 'model', 'sales.dt'), sales);
        await Bun.write(path.join(dir, 'shop', 'scratch.dt'), 'context {');
        const client = await Client.start(dir);
        clients.push(client);
        // every .dt file below the workspace folder at first
        await client.until('other.dt', (d) => d.length > 0);
        await client.until(path.join('shop', 'scratch.dt'), (d) => d.length > 0);

        await client.open(path.join('shop', 'model', 'sales.dt'), sales);
        const expected = await checkOutput(path.join(dir, 'shop'), path.join('model', 'sales.dt'));
        const diagnostics = await client.until(path.join('shop', 'model', 'sales.dt'), (d) => asCheckLines(d).join() === expected.join());
        expect(diagnostics.map((d) => d.code)).toEqual(['M001']);
        // the files outside the shop's sources are cleared and no longer checked
        await client.until('other.dt', (d) => d.length === 0);
        await client.until(path.join('shop', 'scratch.dt'), (d) => d.length === 0);
        expect(await client.until(path.join('shop', 'model', 'common.dt'), (d) => d.length === 0)).toEqual([]);

        // an opened file outside the workspace gets no diagnostics
        await client.open('other.dt', 'context {');
        await client.open(path.join('shop', 'model', 'common.dt'), COMMON.replace('amount: Decimal', 'amount: Nope'));
        await client.until(path.join('shop', 'model', 'common.dt'), (d) => d.length > 0);
        expect(client.diagnostics.get('other.dt')).toEqual([]);
        expect(client.messages).toEqual([]);
    });

    test('a document under another config than the workspace one gets no diagnostics, and a warning once', async () => {
        const dir = await workspace({});
        for (const name of ['a', 'b']) {
            await Bun.write(path.join(dir, name, 'domaintrail.json'), '{}');
            await Bun.write(path.join(dir, name, 'sales.dt'), SALES.replace('total: Money', 'total: Missing'));
        }
        const client = await Client.start(dir);
        clients.push(client);
        await client.until(path.join('b', 'sales.dt'), (d) => d.length > 0);
        await client.open(path.join('a', 'sales.dt'), SALES.replace('total: Money', 'total: Missing'));
        await client.until(path.join('b', 'sales.dt'), (d) => d.length === 0);
        expect((await client.until(path.join('a', 'sales.dt'), (d) => d.length > 0)).map((d) => d.code)).toEqual(['M001']);

        await client.open(path.join('b', 'sales.dt'), 'context {');
        await client.connection.sendNotification('textDocument/didClose', { textDocument: { uri: client.uri(path.join('b', 'sales.dt')) } });
        await client.open(path.join('b', 'sales.dt'), 'context {');
        const deadline = Date.now() + 10_000;
        while (client.messages.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
        await new Promise((resolve) => setTimeout(resolve, 300)); // a second warning would have come by now
        expect(client.messages).toEqual([
            `${path.join(dir, 'b', 'sales.dt')} belongs to ${path.join(dir, 'b', 'domaintrail.json')}, not to the workspace of this session (${path.join(dir, 'a', 'domaintrail.json')}): its diagnostics are not computed. Open ${path.join(dir, 'b')} as its own project to check it.`,
        ]);
        expect(client.diagnostics.get(path.join('b', 'sales.dt'))).toEqual([]);
    });
});

const STORMING = `storming Checkout "注文" {
  /// The customer places an order.
  event OrderPlaced "注文確定" { ref Sales.OrderPlaced }
  aggregate Order { ref Sales.Order }
  actor Customer
  command Place {
    ref Sales.Order.place
    by Customer
    handledBy Order
    emits OrderPlaced
  }
  event Lost { ref Sales.Missing }
  timeline Main { OrderPlaced }
}
`;

describe('dt lsp with .dtes files', () => {
    test('publishes the diagnostics of dt check for .dtes files, S rules and the .dt refs included', async () => {
        const client = await start({ 'common.dt': COMMON, 'sales.dt': SALES, 'checkout.dtes': STORMING.replace('emits OrderPlaced', 'emits Order') });
        const diagnostics = await client.until('checkout.dtes', (d) => d.length > 0);
        expect(diagnostics.map((d) => d.code).filter((c) => c !== 'S029')).toEqual(['S003', 'S010']);
        expect(asCheckLines(diagnostics)).toEqual(await checkOutput(client.root, 'checkout.dtes'));
        expect(await client.until('sales.dt', () => true)).toEqual([]);

        await client.open('checkout.dtes', 'storming Checkout {\n  event\n');
        expect((await client.until('checkout.dtes', (d) => d[0]?.code === 'SYNTAX')).map((d) => d.code)).toEqual(['SYNTAX']);
    });

    test('formats a .dtes document as dt fmt does', async () => {
        const unformatted = 'storming Checkout {\n    event OrderPlaced {}\n}\n';
        const client = await start({ 'checkout.dtes': unformatted });
        await client.until('checkout.dtes', () => true);
        const edits = await client.connection.sendRequest<{ newText: string }[]>('textDocument/formatting', {
            textDocument: { uri: client.uri('checkout.dtes') },
            options: { tabSize: 2, insertSpaces: true },
        });
        expect(edits.map((e) => e.newText)).toEqual(['storming Checkout {\n  event OrderPlaced\n}\n']);
    });

    test('goes to local declarations and, segment by segment, to the .dt symbols of a ref', async () => {
        const client = await start({ 'common.dt': COMMON, 'sales.dt': SALES, 'checkout.dtes': STORMING });
        await client.until('checkout.dtes', () => true);
        type Link = { targetUri: string; targetSelectionRange: { start: { line: number; character: number } } };
        const definition = (pos: { line: number; character: number }) =>
            client
                .request<Link[] | null>('textDocument/definition', 'checkout.dtes', pos)
                .then((links) => (links ?? []).map((l) => [path.basename(URI.parse(l.targetUri).fsPath), l.targetSelectionRange.start]));

        expect(await definition(at(STORMING, 'handledBy Order', 'handledBy '.length))).toEqual([['checkout.dtes', at(STORMING, 'Order {', 0)]]);
        expect(await definition(at(STORMING, 'Main { OrderPlaced', 'Main { '.length))).toEqual([['checkout.dtes', at(STORMING, 'OrderPlaced "', 0)]]);
        expect(await definition(at(STORMING, 'ref Sales.Order.place', 'ref Sales.Order.'.length))).toEqual([['sales.dt', at(SALES, 'place()')]]);
        expect(await definition(at(STORMING, 'ref Sales.Order.place', 'ref Sales.'.length))).toEqual([['sales.dt', at(SALES, 'Order "', 0)]]);
        expect(await definition(at(STORMING, 'ref Sales.OrderPlaced', 'ref '.length))).toEqual([['sales.dt', at(SALES, 'Sales')]]);
        expect(await definition(at(STORMING, 'ref Sales.OrderPlaced', 'ref Sales.'.length))).toEqual([['sales.dt', at(SALES, 'OrderPlaced {')]]);
        expect(await definition(at(STORMING, 'ref Sales.Missing', 'ref Sales.'.length))).toEqual([]);
    });

    test('hovers show kind, label, description, storming and ref; the outline lists the declarations', async () => {
        const client = await start({ 'common.dt': COMMON, 'sales.dt': SALES, 'checkout.dtes': STORMING });
        await client.until('checkout.dtes', () => true);
        const hover = (pos: { line: number; character: number }) =>
            client.request<{ contents: { value: string } } | null>('textDocument/hover', 'checkout.dtes', pos).then((h) => h?.contents.value);
        const event = '**event `OrderPlaced`** 注文確定 — storming `Checkout`\n\nThe customer places an order.\n\n```dtes\nref Sales.OrderPlaced\n```';
        expect(await hover(at(STORMING, 'OrderPlaced "'))).toBe(event);
        expect(await hover(at(STORMING, 'emits OrderPlaced', 'emits '.length))).toBe(event);
        expect(await hover(at(STORMING, 'Checkout'))).toBe('**storming `Checkout`** 注文');

        type Symbol = { name: string; children?: Symbol[] };
        const symbols = await client.connection.sendRequest<Symbol[]>('textDocument/documentSymbol', { textDocument: { uri: client.uri('checkout.dtes') } });
        const names = (s: Symbol[]): unknown[] => s.map((x) => (x.children?.length ? [x.name, names(x.children)] : x.name));
        expect(names(symbols)).toEqual([['Checkout', ['OrderPlaced', 'Order', 'Customer', 'Place', 'Lost', 'Main']]]);
    });
});

test('rules appear in the outline and link their states and correlation references', async () => {
    const billing = `context Billing {
  id OrderId: UUID
  id InvoiceId: UUID
  aggregate Order { id: OrderId waived: Bool }
  aggregate Invoice {
    id: InvoiceId
    references order: OrderId -> Order unique
    state Issued
    state Paid
    initial Issued
    command pay() Issued -> Paid
  }
  rule NoPayment "Waived orders cannot be paid" {
    for o: Order, i: Invoice? by order
    never (o.waived && i becomes Paid)
  }
}
`;
    const client = await start({ 'billing.dt': billing });
    expect(await client.until('billing.dt', () => true)).toEqual([]);
    type Symbol = { name: string; children?: Symbol[] };
    const symbols = await client.connection.sendRequest<Symbol[]>('textDocument/documentSymbol', { textDocument: { uri: client.uri('billing.dt') } });
    expect(symbols[0]?.children?.find((symbol) => symbol.name === 'NoPayment')?.children?.map((p) => p.name)).toEqual(['o', 'i']);
    const hover = await client.request<{ contents: { value: string } }>('textDocument/hover', 'billing.dt', at(billing, 'rule NoPayment', 5));
    expect(hover.contents.value).toContain('never (o.waived && i becomes Paid)');
    type Link = { targetSelectionRange: { start: { line: number } } };
    const definition = (needle: string, offset: number) => client.request<Link[]>('textDocument/definition', 'billing.dt', at(billing, needle, offset));
    expect((await definition('by order', 3))[0]?.targetSelectionRange.start.line).toBe(at(billing, 'references order').line);
    expect((await definition('becomes Paid', 8))[0]?.targetSelectionRange.start.line).toBe(at(billing, 'state Paid').line);

    type Edit = { changes: Record<string, { range: { start: { line: number } }; newText: string }[]> };
    const edit = await client.request<Edit>('textDocument/rename', 'billing.dt', at(billing, 'for o', 4), { newName: 'root' });
    expect(edit.changes[client.uri('billing.dt')].map((e) => e.range.start.line).sort((a, b) => a - b)).toEqual([
        at(billing, 'for o').line,
        at(billing, 'never (o.waived').line,
    ]);
});

test('allow targets link to the participant and command and hover shows both clauses', async () => {
    const billing = `context Billing {
  id OrderId: UUID
  id InvoiceId: UUID
  aggregate Order { id: OrderId waived: Bool }
  event Waived
  aggregate Invoice {
    id: InvoiceId
    references order: OrderId -> Order unique
    state Issued
    state Paid
    initial Issued
    reaction command while() "Record payment" Issued -> Paid
  }
  policy PayOnWaiver when Waived -> Invoice.while by application
  rule PaymentOnWaiver "Accept a waived order's payment" {
    for o: Order, i: Invoice by order
    allow i.while while o.waived
    settled (!o.waived || i is Paid)
  }
}
`;
    const client = await start({ 'billing.dt': billing });
    expect(await client.until('billing.dt', () => true)).toEqual([]);
    const hover = (needle: string, offset: number) =>
        client.request<{ contents: { value: string } }>('textDocument/hover', 'billing.dt', at(billing, needle, offset)).then((h) => h.contents.value);
    expect(await hover('rule PaymentOnWaiver', 5)).toContain('allow i.while while o.waived\nsettled (!o.waived || i is Paid)');
    expect(await hover('i.while while', 2)).toContain('Record payment runs only as the reaction of `Billing.PayOnWaiver`; nobody starts it directly.');
    type Link = { targetSelectionRange: { start: { line: number } } };
    const definition = (offset: number) => client.request<Link[]>('textDocument/definition', 'billing.dt', at(billing, 'i.while while', offset));
    expect((await definition(0))[0]?.targetSelectionRange.start.line).toBe(at(billing, 'for o: Order').line);
    expect((await definition(2))[0]?.targetSelectionRange.start.line).toBe(at(billing, 'reaction command while').line);
});

test('renames all context fragments and puts the clause at the invoked declaration or the first fragment for a reference', async () => {
    const first = 'context Before { value Item }\n';
    const second = 'context Before { value Next renamed from Prior }\n';
    const uses = 'context Uses { value Container { item: Before.Item } }\n';
    const client = await start({ 'a.dt': first, 'b.dt': second, 'uses.dt': uses });
    await client.until('uses.dt', () => true);
    type Edit = { range: Range; newText: string };
    type Edits = { changes: Record<string, Edit[]> };
    const invoke = (file: string, text: string) => client.request<Edits>('textDocument/rename', file, at(text, 'Before'), { newName: 'After' });
    const direct = await invoke('b.dt', second);
    expect(direct.changes[client.uri('a.dt')].map((edit) => edit.newText)).toEqual(['After']);
    expect(direct.changes[client.uri('b.dt')].map((edit) => edit.newText)).toEqual(['After renamed from Before', 'moved', 'Before.']);
    expect(direct.changes[client.uri('uses.dt')].map((edit) => edit.newText)).toEqual(['After']);
    const byReference = await invoke('uses.dt', uses);
    expect(byReference.changes[client.uri('a.dt')].map((edit) => edit.newText)).toEqual(['After renamed from Before']);
    expect(byReference.changes[client.uri('b.dt')].map((edit) => edit.newText)).toEqual(['After', 'moved', 'Before.']);
});

test('renames a function from its resolved call and retains its recorded source', async () => {
    const source = 'context A { function old renamed from original(): Bool { true } function caller(): Bool { old() } }';
    const client = await start({ 'domain.dt': source });
    await client.until('domain.dt', () => true);
    const { changes } = await client.request<{ changes: Record<string, { range: Range; newText: string }[]> }>(
        'textDocument/rename',
        'domain.dt',
        at(source, 'old()'),
        { newName: 'newName' },
    );
    expect(changes[client.uri('domain.dt')].map((edit) => edit.newText)).toEqual(['newName', 'newName']);
});

test('offers a quick fix only for a stale clause verified against the selected base', async () => {
    const file = 'domain.dt';
    const source = 'context A { value New renamed from Old persistent event Recorded renamed from Previous }';
    const root = await workspace({ [file]: source });
    const git = (...args: string[]) =>
        execFileSync('git', ['-c', 'user.name=DomainTrail Test', '-c', 'user.email=dt@example.test', '-c', 'commit.gpgsign=false', ...args], { cwd: root });
    git('init', '-q');
    git('add', '.');
    git('commit', '-qm', 'base');
    const client = await Client.start(root, [], ['--base', 'HEAD']);
    clients.push(client);
    const diagnostics = await client.until(file, (items) => items.some((item) => item.code === 'M059'));
    expect(diagnostics.map((item) => item.code)).toEqual(['M059']);
    const actions = await client.connection.sendRequest<{ kind: string; edit: { changes: Record<string, { range: Range; newText: string }[]> } }[]>(
        'textDocument/codeAction',
        { textDocument: { uri: client.uri(file) }, range: diagnostics[0].range, context: { diagnostics } },
    );
    expect(actions).toMatchObject([
        {
            kind: 'quickfix',
            edit: {
                changes: {
                    [client.uri(file)]: [
                        {
                            range: { start: at(source, ' renamed from Old'), end: at(source, ' persistent') },
                            newText: '',
                        },
                    ],
                },
            },
        },
    ]);
});

test('renames a supported declaration from its storming reference', async () => {
    const storming = 'storming Review { event Placed { ref Sales.OrderPlaced } }';
    const client = await start({ 'common.dt': COMMON, 'sales.dt': SALES, 'review.dtes': storming });
    await client.until('review.dtes', () => true);
    const { changes } = await client.request<{ changes: Record<string, { range: Range; newText: string }[]> }>(
        'textDocument/rename',
        'review.dtes',
        at(storming, 'OrderPlaced'),
        { newName: 'OrderSubmitted' },
    );
    expect(changes[client.uri('review.dtes')].map((edit) => edit.newText)).toEqual(['OrderSubmitted']);
    expect(changes[client.uri('sales.dt')].map((edit) => edit.newText)).toEqual(
        expect.arrayContaining(['OrderSubmitted renamed from OrderPlaced', 'OrderSubmitted']),
    );
});

test('navigates to enum values and renames alternatives in grouped matches', async () => {
    const declaration = 'shared context Review { enum Action { Approve Revise Withdraw Resume } }';
    const source = `context Intake {
      enum Other { Approve Revise }
      function unrelated(a: Other): Bool { match (a) { Approve | Revise => a == Other.Approve } }
      function blocked(a: Action): Bool? { match (a) { Withdraw | Resume => null, Approve | Revise => true } }
      function rejected(a: Action): Bool { match (a) { Revise => true, Approve | Withdraw | Resume => false } }
      function answer(): Action { Action.Revise }
    }`;
    const client = await start({ 'review.dt': declaration, 'intake.dt': source });
    await client.until('intake.dt', (diagnostics) => !diagnostics.length);
    type Link = { targetUri: string; targetSelectionRange: { start: ReturnType<typeof at> } };
    type Location = { uri: string; range: { start: ReturnType<typeof at>; end: ReturnType<typeof at> } };
    type Edit = { changes: Record<string, { range: Location['range']; newText: string }[]> };
    const grouped = at(source, 'Approve | Revise => true', 'Approve | '.length);
    const decl = at(declaration, 'Revise');
    expect(await client.request<Link[]>('textDocument/definition', 'intake.dt', grouped)).toEqual([
        expect.objectContaining({ targetUri: client.uri('review.dt'), targetSelectionRange: expect.objectContaining({ start: decl }) }),
    ]);
    const uses = [grouped, at(source, 'Revise => true', 0, 1), at(source, 'Action.Revise', 'Action.'.length)];
    const references = await client.request<Location[]>('textDocument/references', 'review.dt', decl, { context: { includeDeclaration: false } });
    expect(references.map(({ uri, range }) => [uri, range.start])).toEqual(uses.map((start) => [client.uri('intake.dt'), start]));
    const edit = await client.request<Edit>('textDocument/rename', 'intake.dt', grouped, { newName: 'Rework' });
    expect(edit.changes[client.uri('intake.dt')]!.map(({ range, newText }) => [range.start, newText])).toEqual(uses.map((start) => [start, 'Rework']));
    expect(edit.changes[client.uri('review.dt')]).toEqual([
        { range: { start: decl, end: { ...decl, character: decl.character + 'Revise'.length } }, newText: 'Rework' },
    ]);
});

test('completes, finds references and renames targets of open rule questions', async () => {
    const sales = SALES.replace('  id OrderId', '  function permitted(worker: Bool): Bool { worker }\n  id OrderId');
    const tasks = 'context Work { aggregate Task { kind Assigned { command reopen() } } }';
    const questions = `context Review {
  undecided Placement "Who may place the order" { about command Sales.Order.place said "Still open." on 2027-01-02 }
  undecided Permission "Who counts as permitted" { about function Sales.permitted said "Still open." on 2027-01-02 }
  undecided DraftFields "What is needed on a draft" { about state Sales.Order.Draft said "Still open." on 2027-01-02 }
  undecided Reopening "Who may reopen a task" { about command Work.Task.Assigned.reopen said "Still open." on 2027-01-02 }
}`;
    const sources = { 'common.dt': COMMON, 'sales.dt': sales, 'tasks.dt': tasks, 'questions.dt': questions };
    const client = await start(sources);
    await client.until('questions.dt', (diagnostics) => !diagnostics.length);
    type Location = { uri: string; range: Range };
    type Edit = { changes: Record<string, { range: Range; newText: string }[]> };
    for (const [file, name, declaration, newName] of [
        ['sales.dt', 'Sales.Order.place', 'command place', 'submit'],
        ['sales.dt', 'Sales.permitted', 'function permitted', 'allowed'],
        ['sales.dt', 'Sales.Order.Draft', 'state Draft', 'Pending'],
        ['tasks.dt', 'Work.Task.Assigned.reopen', 'command reopen', 'resume'],
    ] as const) {
        const leaf = name.split('.').at(-1)!;
        const atDeclaration = at(sources[file], declaration, declaration.length - leaf.length);
        const startOfPath = at(questions, name);
        const startOfLeaf = at(questions, name, name.length - leaf.length);
        const references = await client.request<Location[]>('textDocument/references', file, atDeclaration, {
            context: { includeDeclaration: false },
        });
        expect(references.some(({ uri, range }) => uri === client.uri('questions.dt') && range.start.line === startOfPath.line)).toBe(true);
        const completion = await client.request<{ items: { label: string }[] }>('textDocument/completion', 'questions.dt', {
            ...startOfPath,
            character: startOfLeaf.character,
        });
        expect(completion.items.map(({ label }) => label)).toContain(name);
        const edit = await client.request<Edit>('textDocument/rename', 'questions.dt', startOfLeaf, { newName });
        expect(edit.changes[client.uri('questions.dt')]).toEqual([
            { range: { start: startOfLeaf, end: { ...startOfLeaf, character: startOfLeaf.character + leaf.length } }, newText: newName },
        ]);
        expect(edit.changes[client.uri(file)]).toContainEqual(expect.objectContaining({ newText: `${newName} renamed from ${leaf}` }));
    }
});
