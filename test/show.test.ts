import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { cliDeps, runCli } from '@domaintrail/dt';
import { version } from '../package.json' with { type: 'json' };
import { EXAMPLES } from './helpers.js';

const dirs: string[] = [];
afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function run(...args: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(args, { out: (l) => out.push(l), err: (l) => err.push(l) }, cliDeps());
    return { code, out, err };
}

async function showJson(dir: string, ...target: string[]) {
    const r = await run('-r', dir, 'show', ...target, '--format', 'json');
    expect(r.code).toBe(0);
    return JSON.parse(r.out.join('\n'));
}

const shop = (...args: string[]) => run('-r', EXAMPLES, 'show', ...args);

function tsIndex(out: string[]): number {
    const index = out.findIndex((line) => line === 'ts');
    expect(index).toBeGreaterThanOrEqual(0);
    return index;
}

async function workspace(files: Record<string, string>): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-show-'));
    dirs.push(dir);
    for (const [name, text] of Object.entries(files)) await writeFile(path.join(dir, name), text);
    return dir;
}

describe('dt show', () => {
    test('an element by its qualified name: fields, labels, invariants, states, commands, used by', async () => {
        const r = await shop('Sales.Order');
        expect(r.code).toBe(0);
        expect(r.err).toEqual([]);
        expect(r.out).toContain('aggregate Sales.Order "注文"  // sales/order.dt:13');
        expect(r.out).toContain('  /// 顧客からの購入依頼。確定後は明細を変更できない。'.trimStart());
        expect(r.out).toContain('  owns items: OrderItem[0..*] "明細"');
        expect(r.out).toContain('  references customer: CustomerId -> Customer "顧客" (from type)');
        expect(r.out).toContain('  note: String? "備考" (from term)');
        expect(r.out).toContain('  invariant distinctSkus "商品コードは明細ごとに一意" { items.unique(item => item.sku) }');
        expect(r.out).toContain('  state Cancelled "取消済み"  // sales/order.dt:38');
        expect(r.out).toContain('    reason: CancelReason "取消理由" (from term)');
        expect(r.out).toContain(
            '  create command place(id: OrderId "注文ID" (from type), customer: CustomerId "顧客ID" (from type)) "注文する"  // sales/order.dt:26',
        );
        expect(r.out).toContain('    emits OrderCancelled, RefundRequested when Confirmed ->');
        expect(r.out).toContain('      Confirmed -> Cancelled: emits OrderCancelled, RefundRequested');
        expect(r.out).toContain('    emits NoteChanged?');
        expect(r.out).toContain('    errors DuplicateSku, CurrencyMismatch');
        expect(r.out.slice(r.out.indexOf('used by'), tsIndex(r.out) - 1)).toEqual([
            'used by',
            '  referenced by: Billing.Invoice.order, Billing.InvoicePaid.order, Sales.OrderPlaced.orderId, Sales.OrderConfirmed.orderId, Sales.OrderCancelled.orderId, Sales.RefundRequested.orderId, Sales.NoteChanged.orderId',
            '  ID used by: Billing.Invoice.issue(order), Sales.Order.place(id)',
        ]);
    });

    test('a context described in two files (M025): shown as before, with the first description, exit 0 with a note', async () => {
        const dir = await workspace({
            'customer.dt': '/// Selling to customers.\ncontext Sales {\n  value Customer { name: String }\n}\n',
            'invoice.dt': '/// Invoices.\ncontext Sales {\n  value Invoice { total: Int }\n}\n',
        });
        const r = await run('-r', dir, 'show', 'Sales');
        expect(r.code).toBe(0);
        expect(r.out).toEqual([
            'context Sales',
            '  /// Selling to customers.',
            '  value Customer  // customer.dt:3',
            '  value Invoice  // invoice.dt:3',
            'ts: not shown while the model has errors (dt check)',
        ]);
        expect(r.err).toEqual(['note: the model has 1 error(s) (see `dt check`); shown as far as it resolves.']);
    });

    test('a short name that names one thing only', async () => {
        expect((await shop('Order')).out).toEqual((await shop('Sales.Order')).out);
        expect((await shop('Money')).out[0]).toBe('value Common.Money "金額"  // common/context.dt:15');
    });

    test('a command: its full contract, with events per outcome and the fields each outcome sets', async () => {
        const r = await shop('Order.confirm', '--full');
        expect(r.code).toBe(0);
        expect(r.out.slice(0, tsIndex(r.out) - 1)).toEqual([
            'command Sales.Order.confirm(at: Timestamp "日時" (from term)) "注文を確定する"  // sales/order.dt:52',
            '  Draft -> Confirmed',
            '  requires hasItems "明細が1件以上" { items.length > 0 } else EmptyOrder',
            '  changes confirmedAt',
            '  emits OrderConfirmed',
            '  outcomes',
            '    Draft -> Confirmed: emits OrderConfirmed',
            '      sets confirmedAt; carries id, items, customer, note',
            '  events',
            '    OrderConfirmed "注文確定" { references orderId: OrderId -> Order from emitter "注文ID" (from term), confirmedAt: Timestamp "確定日時" (from term) }  // sales/order.dt:93',
            '  errors',
            '    EmptyOrder "明細なし"  // sales/order.dt:114',
            'Dependencies · none',
        ]);
        const cancel = await shop('Sales.Order.cancel', '--full');
        expect(cancel.out).toContain('    Draft -> Cancelled: emits OrderCancelled');
        expect(cancel.out).toContain('      sets reason; carries id, items, customer, note; drops confirmedAt');
        expect(cancel.out).toContain('    NoteRequired "備考なし"  // sales/order.dt:125');
    });

    test('a command summary keeps requirements, outcomes and errors', async () => {
        const result = await shop('Sales.Order.confirm');
        expect(result.out).toContain('  requires hasItems "明細が1件以上" { items.length > 0 } else EmptyOrder');
        expect(result.out).toContain('    Draft -> Confirmed: emits OrderConfirmed');
        expect(result.out).toContain('      sets confirmedAt');
        expect(result.out).toContain('  errors EmptyOrder');
        expect(result.out).not.toContain('  events');
    });

    test('full outcome details distinguish written values from bare changes', async () => {
        const dir = await workspace({
            'accounts.dt': `context Banking {
  id AccountId: UUID
  aggregate Account {
    id: AccountId
    balance: Int
    fee: Int
    note: String?
    initial Open
    state Open
    kind Personal {
      command withdraw() {
        outcome withdrawn: Open -> Open
          changes balance, fee = before.fee + 1, note = null
          ensures { after.balance >= 0 }
      }
    }
  }
  id LedgerId: UUID
  aggregate Ledger {
    id: LedgerId
    balance: Int
    command adjust() changes balance ensures { after.balance >= 0 }
  }
}`,
        });
        const result = await run('-r', dir, 'show', 'Account.withdraw', '--full');
        expect(result.code).toBe(0);
        expect(result.err).toEqual([]);
        expect(result.out).toContain('      sets balance (value not stated), fee, note; carries id');
        const compact = await run('-r', dir, 'show', 'Account.withdraw');
        expect(compact.out).toContain('      sets balance, fee, note');
        const legacy = await run('-r', dir, 'show', 'Ledger.adjust', '--full');
        expect(legacy.code).toBe(0);
        expect(legacy.out).toContain('      sets balance (value not stated); carries id');
    });

    test('a state: its fields, invariants and the commands that enter and leave it', async () => {
        const r = await shop('Sales.Order.Confirmed');
        expect(r.code).toBe(0);
        expect(r.out.slice(0, tsIndex(r.out) - 1)).toEqual([
            'state Sales.Order.Confirmed "確定済み"  // sales/order.dt:33',
            '  /// 顧客が注文を確定した日時。キャンセル可否の判定に使う。',
            '  confirmedAt: Timestamp "確定日時" (from term)',
            '  invariant hasItems "明細が1件以上" { items.length > 0 }',
            '  common fields of Order: id, items, customer, note',
            '  entered by: confirm (Draft -> Confirmed), changeNote (Confirmed -> Confirmed)',
            '  left by: cancel (Confirmed -> Cancelled), changeNote (Confirmed -> Confirmed)',
        ]);
    });

    test('a factory policy shows the declared route and its selected event field', async () => {
        const result = await shop('BillConfirmedOrder');
        expect(result.code).toBe(0);
        expect(result.out).toContain('  binding factory: target.order = event.orderId (from emitter)');
    });

    test('application-selected policies show route guidance while dt check stays quiet', async () => {
        const source = `context Sales {
          id OrderId: UUID
          id ShipmentId: UUID
          aggregate Order { id: OrderId command request() emits Requested }
          event Requested { orderId: OrderId }
          aggregate Shipment {
            id: ShipmentId
            references order: OrderId -> Order
            command dispatch()
          }
          policy Ship when Requested -> Shipment.dispatch
        }`;
        const root = await workspace({ 'sales.dt': source });
        const plain = await run('-r', root, 'check');
        expect(plain.code).toBe(0);
        expect([...plain.out, ...plain.err].join('\n')).not.toContain('M040');
        const json = await run('-r', root, 'check', '--format', 'json');
        expect(JSON.parse(json.out.join('\n')).diagnostics).toEqual([]);
        const result = await run('-r', root, 'show', 'Ship');
        expect(result.out).toContain(
            "  Compatible routes: 'order = orderId' (field has no role). Declare `references orderId: Sales.OrderId -> Sales.Order` on event Sales.Requested. For a role targeting Sales.Order, add `from emitter` only if the field holds the emitter's own ID. Write `by application` to keep the target application-selected.",
        );
        await writeFile(path.join(root, 'sales.dt'), source.replace('orderId: OrderId', 'references orderId: OrderId -> Order from emitter'));
        const declared = await run('-r', root, 'show', 'Ship');
        expect(declared.out).toContain(
            "  Compatible routes: 'order = orderId' (declared route needs `all`). Write `by order = orderId all` to select that route. Write `by application` to keep the target application-selected.",
        );
    });

    test('a context: its elements, one line each', async () => {
        const r = await shop('Billing');
        expect(r.out.slice(0, tsIndex(r.out) - 1)).toEqual([
            'context Billing "請求"',
            '  /// 注文への請求と支払いを扱う。',
            '  terms paidAt "支払日時", invoiceId "請求書ID"',
            '  policy BillConfirmedOrder "確定した注文に請求する" when Sales.OrderConfirmed -> Invoice.issue by order  // billing/context.dt:9',
            '  policy VoidCancelledInvoice when Sales.OrderCancelled -> Invoice.void by order  // billing/context.dt:11',
            '  rule CancelOrPay "取消済みの注文に支払いを記録できない"  // billing/context.dt:13',
            '  id InvoiceId "請求書ID": UUID  // billing/invoice.dt:2',
            '  aggregate Invoice "請求書" (states Open, Voided, Paid)  // billing/invoice.dt:4',
            '  persistent event InvoicePaid "支払完了"  // billing/invoice.dt:28',
        ]);
    });

    test('without a name: the contexts and their elements', async () => {
        const r = await shop();
        expect(r.code).toBe(0);
        expect(r.out.slice(0, 7)).toEqual([
            'context Billing "請求"',
            '  aggregate Invoice',
            '  id InvoiceId',
            '  event InvoicePaid',
            '  policy BillConfirmedOrder, VoidCancelledInvoice',
            '  rule CancelOrPay',
            'shared context Common "共通"',
        ]);
        expect(r.out).toContain('shared context Common "共通"');
    });

    test('used by: who emits an event, returns an error, owns a value', async () => {
        expect((await shop('RefundRequested')).out).toContain('  emitted by: Sales.Order.cancel');
        expect((await shop('CurrencyMismatch')).out).toContain('  returned by: Sales.Order.addItem');
        expect((await shop('Money')).out).toContain('  owned by: Sales.OrderItem.unitPrice');
        expect((await shop('NoteChanged')).out).toContain('  emitted by: Sales.Order.changeNote');
    });

    test('an unknown name: did you mean, exit 1', async () => {
        const r = await shop('Ordr');
        expect(r.code).toBe(1);
        expect(r.out).toEqual([]);
        expect(r.err).toEqual(["Unknown name 'Ordr'; did you mean 'Sales.Order'?"]);
        expect((await shop('Order.confim')).err[0]).toStartWith("Unknown name 'Order.confim'; did you mean 'Sales.Order.confirm',");
    });

    test('an ambiguous name: the candidates, exit 1', async () => {
        const dir = await workspace({
            'a.dt': `context A { id XId: UUID aggregate X { id: XId state Open command close() Open -> Open } }`,
            'b.dt': `context B { id XId: UUID aggregate X { id: XId state Open } }`,
        });
        const r = await run('-r', dir, 'show', 'X');
        expect(r.code).toBe(1);
        expect(r.err).toEqual(["'X' is ambiguous: A.X, B.X. Use the full name."]);
        expect((await run('-r', dir, 'show', 'Open')).err).toEqual(["'Open' is ambiguous: A.X.Open, B.X.Open. Use the full name."]);
        expect((await run('-r', dir, 'show', 'close')).code).toBe(0);
        const json = await run('-r', dir, 'show', 'X', '--format', 'json');
        expect(json.code).toBe(1);
        expect(JSON.parse(json.out.join('\n'))).toEqual({ error: "'X' is ambiguous: A.X, B.X. Use the full name.", candidates: ['A.X', 'B.X'] });
    });

    test('fields of field sets are inline, marked with their set', async () => {
        const dir = await workspace({
            'common.dt': `shared context Common { primitive TenantId "テナントID": UUID fields Tenanted "テナント所属" { tenant: TenantId "テナント" } }`,
            'sales.dt': `context Sales {
  id OrderId: UUID
  aggregate Order with Tenanted { id: OrderId }
}`,
        });
        const r = await run('-r', dir, 'show', 'Order');
        expect(r.code).toBe(0);
        expect(r.out.slice(0, 3)).toEqual([
            'aggregate Sales.Order with Common.Tenanted  // sales.dt:3',
            '  tenant: Common.TenantId "テナント"  // with Common.Tenanted',
            '  id: OrderId',
        ]);
        expect((await run('-r', dir, 'show', 'Tenanted')).out).toContain('  taken on by (with): Sales.Order');
    });

    test('a model with semantic errors is shown as far as it resolves, exit 0 with a note', async () => {
        const dir = await workspace({
            'sales.dt': `context Sales { id OrderId: UUID aggregate Order { id: OrderId total: Mony state Draft command confirm() Draft -> Done } }`,
        });
        const r = await run('-r', dir, 'show', 'Order');
        expect(r.code).toBe(0);
        expect(r.out).toContain('  total: Mony (unresolved)');
        expect(r.out.filter((line) => line.startsWith('ts'))).toEqual(['ts: not shown while the model has errors (dt check)']);
        expect(r.err).toEqual(['note: the model has 2 error(s) (see `dt check`); shown as far as it resolves.']);
        const json = await run('-r', dir, 'show', 'Order', '--format', 'json');
        expect(json.code).toBe(0);
        const doc = JSON.parse(json.out.join('\n'));
        expect(doc).toMatchObject({ modelErrors: 2, tsOmittedReason: 'not shown while the model has errors (dt check)' });
        expect(doc).not.toHaveProperty('ts');
    });

    test('a model with syntax errors, no .dt file, a bad config', async () => {
        const broken = await workspace({ 'sales.dt': 'context Sales { aggregate }' });
        expect((await run('-r', broken, 'show')).code).toBe(1);
        const empty = await workspace({});
        expect((await run('-r', empty, 'show')).code).toBe(1);
        const badConfig = await workspace({ 'domaintrail.jsonc': '{ "sources": 1 }' });
        expect((await run('-r', badConfig, 'show')).code).toBe(2);
    });
});

describe('dt show --format json', () => {
    const json = async (...args: string[]) => {
        const r = await shop(...args, '--format', 'json');
        expect(r.code).toBe(0);
        return JSON.parse(r.out.join('\n'));
    };

    test('an element: the Typed Model with outcomes per command, and who uses it', async () => {
        const doc = await json('Sales.Order');
        expect(doc.show).toBe('element');
        expect(doc.modelErrors).toBeUndefined();
        expect(doc.element.id).toBe('Sales.Order');
        expect(doc.element.location).toEqual({ file: 'sales/order.dt', line: 13, endLine: 80 });
        expect(doc.element.fields.find((f: { name: string }) => f.name === 'note')).toMatchObject({ label: '備考', labelSource: 'term', multiplicity: '?' });
        const cancel = doc.element.commands.find((c: { name: string }) => c.name === 'cancel');
        expect(cancel.outcomes).toEqual([
            {
                from: 'Draft',
                to: 'Cancelled',
                emits: [{ event: 'Sales.OrderCancelled', multiplicity: '', lower: 1, upper: 1 }],
                sets: ['reason'],
                carries: ['id', 'items', 'customer', 'note'],
                drops: [],
            },
            {
                from: 'Confirmed',
                to: 'Cancelled',
                emits: [
                    { event: 'Sales.OrderCancelled', multiplicity: '', lower: 1, upper: 1 },
                    { event: 'Sales.RefundRequested', multiplicity: '', lower: 1, upper: 1 },
                ],
                sets: ['reason'],
                carries: ['id', 'items', 'customer', 'note'],
                drops: ['confirmedAt'],
            },
        ]);
        expect(doc.usedBy).toEqual({
            takenOnBy: [],
            ownedBy: [],
            typeOf: [],
            referencedBy: [
                'Billing.Invoice.order',
                'Billing.InvoicePaid.order',
                'Sales.OrderPlaced.orderId',
                'Sales.OrderConfirmed.orderId',
                'Sales.OrderCancelled.orderId',
                'Sales.RefundRequested.orderId',
                'Sales.NoteChanged.orderId',
            ],
            idUsedBy: ['Billing.Invoice.issue(order)', 'Sales.Order.place(id)'],
            emittedBy: [],
            returnedBy: [],
            verifiedAs: [],
            contextOf: [],
            discriminatorOf: [],
            reactedToBy: [],
        });
    });

    test('a command, a state, a context and the overview', async () => {
        const command = await json('Order.confirm');
        expect(command).toMatchObject({ show: 'command', aggregate: 'Sales.Order', command: { name: 'confirm', errors: ['Sales.EmptyOrder'] } });
        expect(command.command.requires).toEqual([{ name: 'hasItems', label: '明細が1件以上', source: 'items.length > 0', error: 'Sales.EmptyOrder' }]);
        const state = await json('Order.Draft');
        expect(state.show).toBe('state');
        expect(state.enteredBy).toContainEqual({ command: 'place', to: 'Draft' });
        expect(state.leftBy).toContainEqual({ command: 'confirm', from: 'Draft', to: 'Confirmed' });
        const context = await json('Billing');
        expect(context.context).toMatchObject({ name: 'Billing', label: '請求', shared: false });
        expect(context.context.elements[0]).toMatchObject({ id: 'Billing.BillConfirmedOrder', kind: 'policy' });
        expect(context.context.elements.find((e: { id: string }) => e.id === 'Billing.InvoiceId')).toEqual({
            id: 'Billing.InvoiceId',
            kind: 'id',
            name: 'InvoiceId',
            label: '請求書ID',
            location: { file: 'billing/invoice.dt', line: 2, endLine: 2 },
        });
        const overview = await json();
        expect(overview.show).toBe('overview');
        expect(overview.contexts.map((c: { name: string }) => c.name)).toEqual(['Billing', 'Common', 'Sales']);
    });

    test('all contexts include the resolved elements, state transitions and command contracts', async () => {
        const r = await shop('--all', '--format', 'json');
        expect(r.code).toBe(0);
        expect(r.err).toEqual([]);
        expect(r.out).toHaveLength(1);
        const doc = JSON.parse(r.out[0]);
        expect(doc).toMatchObject({ show: 'all', schemaVersion: 2, domaintrailVersion: version });
        const overview = await json('--full');
        expect(doc.contexts.map((c: (typeof overview.contexts)[number]) => c.name)).toEqual(['Billing', 'Common', 'Sales']);
        for (const [index, { elements, ...context }] of doc.contexts.entries()) {
            const { elements: summaries, ...summary } = overview.contexts[index];
            expect(context).toEqual(summary);
            expect(elements.map(({ element }: { element: { id: string } }) => element.id)).toEqual(summaries.map(({ id }: { id: string }) => id));
        }
        const order = doc.contexts[2].elements.find(({ element }: { element: { id: string } }) => element.id === 'Sales.Order');
        const { element, usedBy } = await json('Sales.Order');
        expect(order).toMatchObject({ show: 'element' });
        expect(order.element).toEqual(element);
        expect(order.usedBy).toEqual(usedBy);
        expect(order.element.invariants).toContainEqual(expect.objectContaining({ name: 'distinctSkus', source: 'items.unique(item => item.sku)' }));
        const { command } = await json('Order.confirm');
        expect(command.outcomes).toContainEqual(expect.objectContaining({ from: 'Draft', to: 'Confirmed' }));
        expect(order.element.commands).toContainEqual(command);
        const { show, aggregate, state, enteredBy, leftBy } = await json('Order.Confirmed');
        expect(state.invariants).toContainEqual(expect.objectContaining({ name: 'hasItems' }));
        expect(order.states).toContainEqual({ show, aggregate, state, enteredBy, leftBy });
    });

    test('--all requires JSON and takes no name', async () => {
        expect(await shop('--all', '--format', 'text')).toEqual({ code: 3, out: [], err: ['--all requires --format json (or --json).'] });
        expect(await shop('Order', '--all', '--json')).toEqual({ code: 3, out: [], err: ['--all cannot be combined with a name.'] });
    });

    test('--rev reads committed sources for both the whole model and a named lookup', async () => {
        const dir = await workspace({ 'shop.dt': 'context Shop { value Label { text: String } }' });
        const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
        git('init', '-q');
        git('add', 'shop.dt');
        const tree = git('write-tree');
        const commit = git(
            '-c',
            'user.name=DomainTrail Test',
            '-c',
            'user.email=dt@example.test',
            '-c',
            'commit.gpgsign=false',
            'commit-tree',
            tree,
            '-m',
            'baseline',
        );
        git('update-ref', 'HEAD', commit);
        expect(git('status', '--porcelain')).toBe('');

        const show = (...args: string[]) => run('-r', dir, 'show', ...args, '--json');
        const all = await show('--all');
        const label = await show('Label');
        expect(all.code).toBe(0);
        expect(label.code).toBe(0);
        const { ts, ...labelModel } = JSON.parse(label.out[0]);
        expect(ts.exports).toContainEqual(expect.objectContaining({ name: 'Label' }));
        const tsOmittedReason = 'not shown with --rev (working-tree generated files may differ from the revision)';
        const expectRevisionLabel = async () => {
            const fromRevision = await show('Label', '--rev', 'HEAD');
            expect(fromRevision.code).toBe(0);
            expect(JSON.parse(fromRevision.out[0])).toEqual({ ...labelModel, tsOmittedReason });
        };
        expect(await show('--all', '--rev', 'HEAD')).toEqual(all);
        await expectRevisionLabel();

        await writeFile(path.join(dir, 'shop.dt'), 'context Shop { value Renamed { text: String } }');
        expect((await run('-r', dir, 'generate', 'ts')).code).toBe(0);
        expect(JSON.parse((await show('Renamed')).out[0]).ts.upToDate).toBe(true);
        expect((await show('--all')).out).not.toEqual(all.out);
        expect((await show('Label')).code).toBe(1);
        expect(await show('--all', '--rev', 'HEAD')).toEqual(all);
        await expectRevisionLabel();
        const text = await run('-r', dir, 'show', 'Label', '--rev', 'HEAD');
        expect(text.code).toBe(0);
        expect(text.out.filter((line) => line.includes('ts:') || line.includes('out of date'))).toEqual([`ts: ${tsOmittedReason}`]);
        expect(await show('--all', '--rev', 'missing-ref')).toEqual({ code: 3, out: [], err: ["Unknown Git revision 'missing-ref'."] });
        expect(await show('Label', '--rev', 'HEAD', '--base', 'HEAD')).toEqual({ code: 3, out: [], err: ['--rev cannot be combined with --base.'] });
    });

    test('an unknown name: the error and the suggestions', async () => {
        const r = await shop('Ordr', '--format', 'json');
        expect(r.code).toBe(1);
        expect(JSON.parse(r.out.join('\n'))).toEqual({ error: "Unknown name 'Ordr'; did you mean 'Sales.Order'?", candidates: ['Sales.Order'] });
    });
});

describe('dt show function uses', () => {
    test('finds resolved calls by clause, including shared functions and one shortest path per use', async () => {
        const dir = await workspace({
            'common.dt': `shared context Common {
  function eligible(score: Int): Bool { score > 0 }
}`,
            'review.dt': `context Review {
  id RequestId: UUID
  primitive PositiveScore: Int { eligible(value) }
  value Assessment {
    score: Int
    invariant meaningful { eligible(score) }
  }
  union Submission {
    Scored {
      score: Int
      invariant reportable { eligible(score) }
    }
  }
  function meetsThreshold "Check the threshold"(score: Int): Bool { eligible(score) }
  function isAcceptable(score: Int): Bool { meetsThreshold(score) }
  function unused(score: Int): Bool { score > 10 }
  error TooLow
  aggregate Request {
    id: RequestId
    score: Int
    invariant validScore { eligible(score) }
    state Draft {
      invariant checkDraft { eligible(100 - score) }
    }
    state Accepted
    state Declined
    initial Draft
    create command open(id: RequestId, score: Int)
      -> Draft
      changes id = id, score = score
    command edit(newScore: Int) "Edit the score"
      Draft -> Draft
      requires positive { eligible(newScore) && eligible(100 - newScore) } else TooLow
      changes score = eligible(newScore) ? newScore : 1
      ensures { eligible(after.score) }
    command decide(proposed: Int) "Decide whether the proposed score qualifies this request for final approval" {
      requires canDecide { isAcceptable(100 - proposed) && meetsThreshold(score) } else TooLow
      requires withinWindow { isAcceptable(200 - score) } else TooLow
      outcome accept: Draft -> Accepted
        select { eligible(proposed) }
        changes score = eligible(proposed) ? proposed : 1
        ensures { eligible(after.score) }
      outcome decline: Draft -> Declined
        select { !eligible(proposed) }
    }
    command read(eligible: Bool, unused: Bool)
      Draft -> Draft
      requires allowed { eligible && unused } else TooLow
  }
  id RecordId: UUID
  aggregate Record {
    id: RecordId
    references request: RequestId -> Request
    score: Int
    create command open(id: RecordId, request: RequestId, score: Int)
      changes id = id, request = request, score = score
  }
  rule NoInvalidApproval "Approved requests have a score" {
    for request: Request, record: Record by request
    never (request is Accepted && !eligible(record.score))
  }
}`,
        });
        const check = await run('-r', dir, 'check');
        expect(check.err).toEqual([]);
        expect(check.code).toBe(0);
        const text = await run('-r', dir, 'show', 'Common.eligible');
        expect(text.code).toBe(0);
        expect(text.out.join('\n')).toContain('    Review.Request.edit "Edit the score" (positive)  // review.dt:33');
        expect(text.out.join('\n')).toContain('Review.meetsThreshold "Check the threshold"');
        expect(text.out.join('\n')).toContain('Review.Request.decide (canDecide) via Review.meetsThreshold');
        expect(text.out.join('\n')).not.toContain('Decide whether the proposed score');
        const full = await run('-r', dir, 'show', 'Common.eligible', '--full');
        expect(full.out.join('\n')).toContain(
            'Review.Request.decide "Decide whether the proposed score qualifies this request for final approval" (canDecide) via Review.meetsThreshold',
        );
        const result = await run('-r', dir, 'show', 'Common.eligible', '--json');
        expect(result.code).toBe(0);
        const doc = JSON.parse(result.out.join('\n'));
        expect(doc.usedBy).toEqual(
            [
                { kind: 'invariant', owner: 'Review.PositiveScore', name: 'valid', location: { file: 'review.dt', line: 3, endLine: 3 }, path: [] },
                ...[
                    ['invariant', 'Review.Assessment', 'meaningful'],
                    ['invariant', 'Review.Submission.Scored', 'reportable'],
                    ['invariant', 'Review.Request', 'validScore'],
                    ['invariant', 'Review.Request.Draft', 'checkDraft'],
                    ['requires', 'Review.Request.edit', 'positive'],
                    ['changes', 'Review.Request.edit', 'score'],
                    ['ensures', 'Review.Request.edit', 'ensures'],
                    ['select', 'Review.Request.decide', 'accept'],
                    ['changes', 'Review.Request.decide', 'accept.score'],
                    ['ensures', 'Review.Request.decide', 'accept'],
                    ['select', 'Review.Request.decide', 'decline'],
                    ['rule', 'Review.NoInvalidApproval', 'never'],
                    ['function', 'Review.meetsThreshold', 'meetsThreshold'],
                ].map(([kind, owner, name]) => ({ kind, owner, name, location: expect.objectContaining({ file: 'review.dt' }), path: [] })),
                ...[
                    ['requires', 'Review.Request.decide', 'canDecide'],
                    ['function', 'Review.isAcceptable', 'isAcceptable'],
                ].map(([kind, owner, name]) => ({
                    kind,
                    owner,
                    name,
                    location: expect.objectContaining({ file: 'review.dt' }),
                    path: ['Review.meetsThreshold'],
                })),
                {
                    kind: 'requires',
                    owner: 'Review.Request.decide',
                    name: 'withinWindow',
                    location: expect.objectContaining({ file: 'review.dt' }),
                    path: ['Review.meetsThreshold', 'Review.isAcceptable'],
                },
            ].map((use) => ({
                ...use,
                ...(use.owner === 'Review.Request.edit' && { ownerLabel: 'Edit the score' }),
                ...(use.owner === 'Review.Request.decide' && { ownerLabel: 'Decide whether the proposed score qualifies this request for final approval' }),
                ...(use.owner === 'Review.meetsThreshold' && { ownerLabel: 'Check the threshold' }),
            })),
        );
        const unused = await run('-r', dir, 'show', 'Review.unused');
        expect(unused.out).toContain('used by: nothing in the model');
        const unusedJson = await run('-r', dir, 'show', 'Review.unused', '--json');
        expect(JSON.parse(unusedJson.out.join('\n'))).toMatchObject({ usedBy: [] });
    });

    test('summarizes long lists and follows a cycle only once', async () => {
        const dir = await workspace({
            'review.dt': `context Review {
  function firstCheck(score: Int): Bool { secondCheck(score) }
  function secondCheck(score: Int): Bool { firstCheck(score) }
  id RequestId: UUID
  aggregate Request {
    id: RequestId
    score: Int
    create command open(id: RequestId, score: Int) changes id = id, score = score
${Array.from({ length: 6 }, (_, i) => `    invariant check${i + 1} { secondCheck(score) }`).join('\n')}
  }
}`,
        });
        const compact = await run('-r', dir, 'show', 'firstCheck');
        expect(compact.code).toBe(0);
        expect(compact.err.join('\n')).toContain('the model has');
        expect(compact.out).toContain('      +1 more (use --full)');
        expect(compact.out.join('\n')).not.toContain('(check6)');
        const full = await run('-r', dir, 'show', 'firstCheck', '--full');
        expect(full.code).toBe(0);
        expect(full.out.join('\n')).toContain('(check6) via Review.secondCheck');
        const r = await run('-r', dir, 'show', 'firstCheck', '--json');
        expect(JSON.parse(r.out.join('\n')).usedBy).toHaveLength(7);
    });
});

describe('dt show function details', () => {
    test('shows labeled inputs and result choices, with the body and all choices in full output', async () => {
        const dir = await workspace({
            'dispatch.dt': `context Dispatch {
  terms { expected: "予定数" }
  id ShipmentId: UUID
  aggregate Shipment "出荷" {
    id: ShipmentId
    loaded: Int
    create command prepare(id: ShipmentId, loaded: Int) changes id, loaded
  }
  enum LoadingResult {
    Incomplete "積込不足"
    Accepted "積込完了"
    Held
    Rejected
    Deferred
    Cancelled "中止"
  }
  union Reading {
    Recorded "計測済み" { count: Int }
    Pending "計測待ち"
  }
  function checkLoading "積込が完了したか判定する"(shipment: Shipment, expected: Int): LoadingResult {
    shipment.loaded == expected ? LoadingResult.Accepted : LoadingResult.Incomplete
  }
  function reported(reading: Reading "計測結果", known: Bool): Reading? { known ? reading : null }
}`,
        });
        const compact = await run('-r', dir, 'show', 'checkLoading');
        expect(compact.code).toBe(0);
        expect(compact.err).toEqual([]);
        expect(compact.out.slice(0, tsIndex(compact.out) - 1)).toEqual([
            '"積込が完了したか判定する" · Dispatch.checkLoading  // dispatch.dt:21',
            '  inputs',
            '    shipment: Shipment "出荷" (from type)',
            '    expected: Int "予定数" (from term)',
            '  results: LoadingResult',
            '    Incomplete "積込不足"',
            '    Accepted "積込完了"',
            '    Held',
            '    Rejected',
            '    Deferred',
            '    +1 more (use --full)',
            '',
            'used by: nothing in the model',
        ]);
        const full = await run('-r', dir, 'show', 'Dispatch.checkLoading', '--full');
        expect(full.out).toContain('    Cancelled "中止"');
        expect(full.out).toContain('  body: shipment.loaded == expected ? LoadingResult.Accepted : LoadingResult.Incomplete');
        expect(full.out).not.toContain('    +1 more (use --full)');
        const doc = await showJson(dir, 'Dispatch.checkLoading');
        expect(doc.function).toMatchObject({
            label: '積込が完了したか判定する',
            params: [
                { name: 'shipment', type: { target: 'aggregate' }, label: '出荷', labelSource: 'type' },
                { name: 'expected', label: '予定数', labelSource: 'term' },
            ],
        });
        expect(doc.resultChoices).toEqual([
            { name: 'Incomplete', label: '積込不足' },
            { name: 'Accepted', label: '積込完了' },
            { name: 'Held' },
            { name: 'Rejected' },
            { name: 'Deferred' },
            { name: 'Cancelled', label: '中止' },
        ]);
        const union = await run('-r', dir, 'show', 'reported');
        expect(union.err).toEqual([]);
        expect(union.out.slice(0, tsIndex(union.out) - 1)).toEqual([
            'function Dispatch.reported  // dispatch.dt:24',
            '  inputs',
            '    reading: Reading "計測結果"',
            '    known: Bool',
            '  results: Reading?',
            '    Recorded "計測済み"',
            '    Pending "計測待ち"',
            '',
            'used by: nothing in the model',
        ]);
        expect((await showJson(dir, 'reported')).resultChoices).toEqual([
            { name: 'Recorded', label: '計測済み' },
            { name: 'Pending', label: '計測待ち' },
        ]);
    });

    test('shows literal and enum values in the function, context and overview', async () => {
        const dir = await workspace({
            'review.dt': `context Review {
  function maxRevisions "Limit of revisions"(): Int { 6 }
  function initialStatus(): Common.Status { Common.Status.Pending }
  function nextLimit(): Int { maxRevisions() + 1 }
}
shared context Common { enum Status { Pending "Waiting for review" Accepted } }`,
        });
        const fixed = await run('-r', dir, 'show', 'maxRevisions');
        expect(fixed.err).toEqual([]);
        expect(fixed.out.slice(0, tsIndex(fixed.out) - 1)).toEqual([
            '"Limit of revisions" · Review.maxRevisions  // review.dt:2',
            '  inputs: none',
            '  value: 6',
            '',
            'used by',
            '  function',
            '    Review.nextLimit  // review.dt:4',
        ]);
        const status = await run('-r', dir, 'show', 'initialStatus', '--full');
        expect(status.err).toEqual([]);
        expect(status.out.slice(0, tsIndex(status.out) - 1)).toEqual([
            'function Review.initialStatus  // review.dt:3',
            '  inputs: none',
            '  value: Common.Status.Pending "Waiting for review"',
            '',
            'used by: nothing in the model',
        ]);
        const computed = await run('-r', dir, 'show', 'nextLimit', '--full');
        expect(computed.out).toContain('  results: Int');
        expect(computed.out).toContain('  body: maxRevisions() + 1');
        for (const target of [[], ['Review']]) {
            const { out } = await run('-r', dir, 'show', ...target);
            expect(out.join('\n')).toContain('  function maxRevisions "Limit of revisions" = 6');
            expect(out.join('\n')).toContain('  function initialStatus = Common.Status.Pending "Waiting for review"');
        }
        const maxRevisions = await showJson(dir, 'maxRevisions');
        const initialStatus = await showJson(dir, 'initialStatus');
        expect(maxRevisions.function.value).toEqual({ source: '6' });
        expect(initialStatus.function.value).toEqual({ source: 'Common.Status.Pending', label: 'Waiting for review' });
        expect((await showJson(dir, 'nextLimit')).function).not.toHaveProperty('value');
        expect((await showJson(dir, 'Review')).context.functions.slice(0, 2)).toEqual([maxRevisions.function, initialStatus.function]);
        expect((await showJson(dir)).contexts[1].functions.slice(0, 2)).toEqual([maxRevisions.function, initialStatus.function]);
    });

    test('shows lists as fixed values only when all items are literal or enum values without spreads', async () => {
        const dir = await workspace({
            'review.dt': `context Review {
  enum Status { Pending "Waiting for review" Accepted "Approved" }
  function fixedLimits(): Int[0..*] { [3, 6] }
  function fixedStatuses(): Status[0..*] { [Status.Pending, Review.Status.Accepted] }
  function maxRevisions(): Int { 6 }
  function calculatedLimits(): Int[0..*] { [maxRevisions()] }
  function combinedStatuses(): Status[0..*] { [... [Status.Pending], Status.Accepted] }
}`,
        });
        for (const [name, source] of [
            ['fixedLimits', '[3, 6]'],
            ['fixedStatuses', '[Status.Pending, Review.Status.Accepted]'],
        ]) {
            const shown = await run('-r', dir, 'show', name);
            expect(shown.err).toEqual([]);
            expect(shown.out).toContain(`  value: ${source}`);
            expect((await showJson(dir, name)).function.value).toEqual({ source });
        }
        for (const [name, type, body] of [
            ['calculatedLimits', 'Int[0..*]', '[maxRevisions()]'],
            ['combinedStatuses', 'Status[0..*]', '[... [Status.Pending], Status.Accepted]'],
        ]) {
            const shown = await run('-r', dir, 'show', name, '--full');
            expect(shown.err).toEqual([]);
            expect(shown.out).toContain(`  results: ${type}`);
            expect(shown.out).toContain(`  body: ${body}`);
            expect((await showJson(dir, name)).function).not.toHaveProperty('value');
        }
        const context = await run('-r', dir, 'show', 'Review');
        expect(context.out.join('\n')).toContain('  function fixedLimits = [3, 6]');
        expect(context.out.join('\n')).toContain('  function calculatedLimits(): Int[0..*]');
        const overview = await run('-r', dir, 'show');
        expect(overview.out).toContain('  function fixedStatuses = [Status.Pending, Review.Status.Accepted]');
        expect(overview.out.join('\n')).not.toContain('combinedStatuses');
    });
});

describe('dt show generated TypeScript', () => {
    const tsText = (out: string[]): string => out.slice(tsIndex(out)).join('\n');
    const json = showJson;

    test('a command shows exports and compact declarations including the policy input', async () => {
        const compact = await shop('Invoice.issue');
        const compactText = tsText(compact.out);
        expect(compactText).toMatch(/function decideIssueInvoice :\d+/);
        expect(compactText).toMatch(/type IssueInvoiceDecision :\d+/);
        expect(compactText).not.toContain('export type IssueInvoiceDecision =');
        expect(compact.out.at(-1)).toBe('Add --full for payloads, declarations and dependency detail.');
        const r = await shop('Invoice.issue', '--full');
        const text = tsText(r.out);
        expect(compactText.length).toBeLessThan(text.length);
        expect(text).toMatch(/domain .+\/Billing\.ts/);
        expect(text).toMatch(/function decideIssueInvoice :\d+/);
        expect(text).toContain('export interface IssueInvoiceParams {');
        expect(text).toContain('export type IssueInvoiceDecision =');
        expect(text).toContain('export interface IssueInvoiceInput {');
        expect(text.length).toBeLessThanOrEqual(1200);
        const { ts } = await json(EXAMPLES, 'Invoice.issue');
        const file = path.relative(process.cwd(), path.join(EXAMPLES, 'generated/domain/Billing.ts'));
        expect(text.split(file)).toHaveLength(2);
        expect(ts.exports).toContainEqual({
            kind: 'function',
            name: 'decideIssueInvoice',
            path: file,
            line: expect.any(Number),
            element: 'Billing.Invoice.issue',
        });
        expect(ts.declarations.map(({ name }: { name: string }) => name)).toEqual(['IssueInvoiceInput', 'IssueInvoiceParams', 'IssueInvoiceDecision']);
    });

    test('an aggregate groups state types, checks, commands and its test spec', async () => {
        const text = tsText((await shop('Sales.Order')).out);
        expect(text).toMatch(/aggregate: interface OrderCommon :\d+/);
        expect(text).toMatch(/state types: interface DraftOrder :\d+/);
        expect(text).toMatch(/checks: function checkOrderCommon :\d+/);
        expect(text).toMatch(/command confirm: .*type ConfirmOrderDecision :\d+, .*function decideConfirmOrder :\d+/);
        expect(text).toMatch(/const canConfirmOrder :\d+/);
        expect(text).not.toContain('ConfirmOrderUnavailable');
        expect(text).not.toContain('ConfirmOrderFromAnyState');
        expect(text).toContain('All exports in --format json.');
        const commandText = tsText((await shop('Order.confirm', '--full')).out);
        expect(commandText).toMatch(/type ConfirmOrderUnavailable :\d+, type ConfirmOrderFromAnyState :\d+/);
        expect(text).toMatch(/tests .+\/tests\/Sales\.ts/);
        expect(text).toMatch(/specs: const OrderModelSpec :\d+/);
        expect(text).not.toContain('export type');
        const { ts } = await json(EXAMPLES, 'Sales.Order');
        expect(ts.exports).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ name: 'ConfirmedOrder', element: 'Sales.Order.Confirmed' }),
                expect.objectContaining({ name: 'checkConfirmedOrder', element: 'Sales.Order.Confirmed' }),
                expect.objectContaining({ name: 'ConfirmOrderDecision', element: 'Sales.Order.confirm' }),
                expect.objectContaining({ name: 'ConfirmOrderUnavailable', element: 'Sales.Order.confirm' }),
                expect.objectContaining({ name: 'ConfirmOrderFromAnyState', element: 'Sales.Order.confirm' }),
                expect.objectContaining({ name: 'OrderModelSpec', element: 'Sales.Order', path: expect.stringMatching(/tests\/Sales\.ts$/) }),
            ]),
        );
        expect(ts).not.toHaveProperty('declarations');
    });

    test('a context groups its own exports by module and counts the other exports', async () => {
        const text = tsText((await shop('Billing')).out);
        expect(text).toMatch(/domain .+\/Billing\.ts \(52 other exports\)\n    type PersistentEvent :\d+/);
        expect(text).toMatch(
            /    type DomainEvent :\d+\n    type Aggregate :\d+\n    interface BillingPolicyHandlers :\d+\n    interface BillingCorrelations :\d+\n    const commandErrors :\d+/,
        );
        expect(text).toMatch(/    const commandRuleRefusals :\d+\n    function ruleRefused :\d+\n    const reactionCommands :\d+/);
        expect(text).toMatch(/tests .+\/Billing\.ts \(1 other export\)/);
        expect(text).toMatch(/interface Implementation :\d+/);
        expect(text).toMatch(/function arbitraries :\d+/);
        expect(text).toMatch(/function contract :\d+/);
        expect(text).not.toContain('InvoiceModelSpec');
        const { ts } = await json(EXAMPLES, 'Billing');
        expect(ts.modules).toEqual([
            { kind: 'domain', path: expect.stringMatching(/domain\/Billing\.ts$/), exportCount: 61, otherExportCount: 52 },
            { kind: 'tests', path: expect.stringMatching(/tests\/Billing\.ts$/), exportCount: 14, otherExportCount: 1 },
        ]);
        expect(ts.exports.map(({ name }: { name: string }) => name)).toEqual([
            'PersistentEvent',
            'DomainEvent',
            'Aggregate',
            'BillingPolicyHandlers',
            'BillingCorrelations',
            'commandErrors',
            'commandRuleRefusals',
            'ruleRefused',
            'reactionCommands',
            'Arbitraries',
            'DeclaredChecks',
            'Examples',
            'Generation',
            'Options',
            'Implementation',
            'arbitraries',
            'contract',
            'ScenarioItem',
            'ScenarioCommand',
            'ScenarioAggregate',
            'ScenarioAdapter',
            'scenarios',
        ]);
        for (const entry of ts.exports) {
            expect(entry.element).toBe('Billing');
            const source = (await readFile(entry.path, 'utf8')).split('\n');
            expect(source[entry.line - 1]).toStartWith(`export ${entry.kind} ${entry.name}`);
        }
    });

    test('state checks in a kinds aggregate belong to their state and command helpers belong to their command', async () => {
        const dir = await workspace({
            'delivery.dt': `context Delivery {
  id RequestId: UUID
  aggregate Request {
    id: RequestId
    state Pending { count: Int invariant positive { count > 0 } }
    state Delivered
    kind Standard {
      create command openStandard(id: RequestId, count: Int) {
        outcome opened: -> Pending changes id = id, count = count
      }
    }
    kind Express {
      create command openExpress(id: RequestId, count: Int) {
        outcome opened: -> Pending changes id = id, count = count
      }
      command deliver() { outcome delivered: Pending -> Delivered }
    }
  }
}`,
        });
        const { ts } = await json(dir, 'Request.Pending');
        expect(ts.exports).toContainEqual(expect.objectContaining({ name: 'checkPendingRequest', element: 'Delivery.Request.Pending' }));
        const { ts: aggregate } = await json(dir, 'Request');
        expect(aggregate.exports).toContainEqual(expect.objectContaining({ name: 'checkRequest', element: 'Delivery.Request' }));
        expect(aggregate.exports).toContainEqual(expect.objectContaining({ name: 'DeliverRequestNotForKind', element: 'Delivery.Request.deliver' }));
        const text = tsText((await run('-r', dir, 'show', 'Request')).out);
        expect(text).not.toContain('DeliverRequestNotForKind');
        const command = tsText((await run('-r', dir, 'show', 'Request.deliver', '--full')).out);
        expect(command).toMatch(/type DeliverRequestNotForKind :\d+/);
    });

    test('an aggregate shows its domain and tests across a split multi-package configuration', async () => {
        const dir = await workspace({
            'domaintrail.jsonc': JSON.stringify({
                generate: {
                    ts: {
                        contexts: {
                            Common: { out: 'packages/common/domain', module: '@test/common' },
                            Tasks: { out: 'packages/tasks/domain', module: '@test/tasks' },
                        },
                        tests: { runner: 'bun' },
                    },
                },
            }),
            'common.dt': 'shared context Common { primitive Title: String }',
            'tasks.dt': `context Tasks {
  id WorkId: UUID
  aggregate Work {
    id: WorkId
    title: Title
    create command open(id: WorkId, title: Title) changes id = id, title = title
  }
}`,
        });
        expect((await run('-r', dir, 'generate', 'ts')).code).toBe(0);
        const relativeRoot = path.relative(process.cwd(), dir);
        const r = await run('-r', dir, 'show', 'Work');
        expect(r.code).toBe(0);
        const text = tsText(r.out);
        expect(text).toContain(`  domain ${relativeRoot}/packages/tasks/domain/Tasks.ts`);
        expect(text).toMatch(/aggregate: interface Work :\d+/);
        expect(text).toContain(`  tests ${relativeRoot}/packages/tasks/domain/tests/Tasks.ts`);
        expect(text).toMatch(/specs: const WorkModelSpec :\d+/);
        expect(text).not.toContain('packages/common');
        expect(text).not.toContain('out of date');
    });

    test('a context function has qualified and short names, a signature, a location and its own export', async () => {
        const dir = await workspace({
            'sales.dt': `context Sales {
  value OrderItem { sku: String }
  /// More than fifty items when the order is ready.
  function isBulk(ready: Bool, items: OrderItem[0..*]): Bool? { ready ? items.length > 50 : null }
}`,
        });
        const qualified = await run('-r', dir, 'show', 'Sales.isBulk');
        expect(qualified.code).toBe(0);
        expect(qualified.out.slice(0, tsIndex(qualified.out) - 1)).toEqual([
            'function Sales.isBulk  // sales.dt:4',
            '  /// More than fifty items when the order is ready.',
            '  inputs',
            '    ready: Bool',
            '    items: OrderItem[0..*]',
            '  results: Bool?',
            '',
            'used by: nothing in the model',
        ]);
        expect(tsText(qualified.out)).toMatch(/function isBulk :\d+/);
        expect(await run('-r', dir, 'show', 'isBulk')).toEqual(qualified);
        const context = await run('-r', dir, 'show', 'Sales');
        expect(context.out).toContain('  function isBulk(ready: Bool, items: OrderItem[0..*]): Bool?  // sales.dt:4');
        expect(tsText(context.out)).not.toContain('isBulk');
        const doc = await json(dir, 'Sales.isBulk');
        expect(doc).toMatchObject({
            show: 'function',
            context: 'Sales',
            function: { name: 'isBulk', source: 'ready ? items.length > 50 : null', location: { file: 'sales.dt', line: 4 } },
            usedBy: [],
            ts: { exports: [{ kind: 'function', name: 'isBulk', element: 'Sales.isBulk' }] },
        });
        expect(doc.function).not.toHaveProperty('expr');
        expect((await json(dir, 'Sales')).context.functions).toEqual([doc.function]);
    });

    test('missing and modified modules use the current model’s locations and give one regeneration command', async () => {
        const dir = await workspace({
            'domaintrail.jsonc': JSON.stringify({ generate: { ts: { contexts: { Tasks: { out: 'contracts' } }, tests: { out: 'specs' } } } }),
            'tasks.dt': 'context Tasks { id WorkId: UUID aggregate Work { id: WorkId create command open(id: WorkId) changes id = id } }',
        });
        const relativeRoot = path.relative(process.cwd(), dir);
        const missing = (await json(dir, 'Work.open')).ts;
        expect(missing.upToDate).toBe(false);
        expect(missing.exports[0].path).toBe(path.join(relativeRoot, 'contracts/Tasks.ts'));
        expect((await run('-r', dir, 'generate', 'ts')).code).toBe(0);
        const fresh = (await json(dir, 'Work.open')).ts;
        expect(fresh).toEqual({ ...missing, upToDate: true });
        const domain = (await readFile(path.join(dir, 'contracts/Tasks.ts'), 'utf8')).split('\n');
        for (const entry of fresh.exports) expect(domain[entry.line - 1]).toStartWith(`export ${entry.kind} ${entry.name}`);
        const tests = path.join(dir, 'specs/Tasks.ts');
        await writeFile(tests, (await readFile(tests, 'utf8')) + '// changed\n');
        expect((await json(dir, 'Work.open')).ts).toEqual(missing);
        const stale = await run('-r', dir, 'show', 'Work.open');
        expect(stale.out.filter((line) => line.includes('out of date'))).toEqual([`  generated code is out of date: run dt -r ${relativeRoot} generate ts`]);
    });

    test('a config without a TS block uses the default output', async () => {
        const dir = await workspace({ 'domaintrail.jsonc': '{"generate": {}}', 'tasks.dt': 'context Tasks { value Item { name: String } }' });
        const text = await run('-r', dir, 'show', 'Item');
        expect(text.code).toBe(0);
        expect(tsText(text.out)).toMatch(/domain .+\/generated\/domain\/Tasks\.ts\n    interface Item :\d+/);
        expect((await json(dir, 'Item')).ts.upToDate).toBe(false);
        expect((await run('-r', dir, 'generate', 'ts', '--out', 'custom')).code).toBe(0);
        expect((await json(dir, 'Item')).ts.upToDate).toBe(false);
        expect((await run('-r', dir, 'generate', 'ts')).code).toBe(0);
        expect((await json(dir, 'Item')).ts.upToDate).toBe(true);
    });
});

test('show and check --explain put the rule reading beside the author’s label', async () => {
    const fixture = (name: string) => Bun.file(new URL(`../contexts/modeling/src/domain/rules/fixtures/${name}.dt`, import.meta.url)).text();
    const root = await workspace({ 'core.dt': await fixture('trial-aggregates'), 'orders.dt': await fixture('y1-rules') });
    const reading = '請求書 cannot enter 支払済み while 注文 is 請求免除済み';
    const label = '請求免除を受け付けた注文の請求書は、支払えない';
    const show = await run('-r', root, 'show', 'NoPaymentOnWaivedInvoice');
    expect(show.code).toBe(0);
    expect(show.out.join('\n')).toContain(`"${label}"  // orders.dt:3\n  Reading: ${reading}`);
    const showJson = await run('-r', root, 'show', 'NoPaymentOnWaivedInvoice', '--format', 'json');
    expect(show.out.join('\n')).toContain('function holdsNoPaymentOnWaivedInvoice');
    expect(show.out.join('\n')).toContain('const NoPaymentOnWaivedInvoiceRuleDescriptor');
    const detail = JSON.parse(showJson.out.join('\n'));
    expect(detail.element.rule.clauses[0].reading).toBe(reading);
    expect(detail.ts.exports.map(({ name }: { name: string }) => name)).toEqual([
        'holdsNoPaymentOnWaivedInvoice',
        'whenNoPaymentOnWaivedInvoice',
        'NoPaymentOnWaivedInvoiceRuleDescriptor',
    ]);

    const plain = await run('-r', root, 'check');
    expect(plain.out[0]).toBe('2 file(s) checked: 0 error(s), 0 warning(s).');
    expect(plain.out.some((line) => line.startsWith('rule '))).toBe(false);
    const explain = await run('-r', root, 'check', '--explain');
    expect(explain.code).toBe(0);
    expect(explain.out.join('\n')).toContain(`"${label}"\n  Reading: ${reading}`);
    const json = await run('-r', root, 'check', '--explain', '--format', 'json');
    expect(JSON.parse(json.out.join('\n')).rules).toContainEqual({ id: 'Billing.NoPaymentOnWaivedInvoice', label, reading });
});
