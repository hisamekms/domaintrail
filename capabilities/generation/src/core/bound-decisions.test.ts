import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { check, generateFromAnalysis } from '../test-helpers.js';

const ROOT = path.join(import.meta.dir, '..', '..', '..', '..');
const TSC = path.join(ROOT, 'node_modules', '.bin', 'tsc');
let probeRoot = '';

const MODEL = `context Shop {
  id OrderId: UUID
  id MarkerId: UUID
  value Item { sku: String }
  error DuplicateSku { sku: String }
  error SecondFailure
  error MissingExtra { orphan: String }
  error ExternalFailure

  aggregate Order {
    id: OrderId
    items: Item[0..*]
    total: Int
    initial Draft
    state Draft
    state Done
    command addItem(item: Item "item") "add item"
      Draft -> Draft
      requires newSku "new SKU" { items.every(i => i.sku != item.sku) } else DuplicateSku
      requires alsoUnique "also unique" { items.every(i => i.sku != item.sku) } else SecondFailure
      changes items = [...before.items, item]
    command missingSource()
      Draft -> Done
      requires impossible { false } else MissingExtra
    command external()
      Draft -> Done
      requires supplied "caller supplies the check" else ExternalFailure
    command choose() {
      outcome accepted: Draft -> Done select { total > 0 }
        changes total = 1
      outcome rejected: Draft -> Draft select { total <= 0 }
        changes total = 0
    }
    command increase() {
      outcome increased: Draft -> Draft
        changes total = before.total
        ensures { after.total > before.total }
    }
  }

  aggregate Marker {
    id: MarkerId
    create command start(id: MarkerId) changes id
  }
}
`;

const fn = (code: string, name: string): string => {
    const start = code.indexOf(`export function ${name}(`);
    expect(start).toBeGreaterThanOrEqual(0);
    return code.slice(start, code.indexOf('\n}\n', start) + 2);
};

async function probe(name: string, source: string) {
    const root = path.join(probeRoot, 'probes', name);
    const generatedDir = path.join(root, 'generated');
    await mkdir(generatedDir, { recursive: true });
    const analysis = await check({ [`${name}.dt`]: source.replaceAll(';', '\n') });
    expect(analysis.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const generated = generateFromAnalysis(analysis);
    const contextFile = generated.find((file) => !file.path.includes('/') && file.path !== 'index.ts' && file.path !== '_runtime.ts')!;
    for (const file of generated) await writeFile(path.join(generatedDir, file.path), file.content);
    await writeFile(path.join(root, 'strict.ts'), `import * as C from './generated/${contextFile.path}';\nvoid C;\n`);
    const result = Bun.spawnSync(
        [
            process.execPath,
            TSC,
            '--noEmit',
            '--strict',
            '--exactOptionalPropertyTypes',
            '--allowImportingTsExtensions',
            '--target',
            'ES2023',
            '--module',
            'preserve',
            '--moduleResolution',
            'bundler',
            '--lib',
            'ES2023,DOM',
            'strict.ts',
        ],
        { cwd: root },
    );
    expect(result.stdout.toString() + result.stderr.toString()).toBe('');
    expect(result.exitCode).toBe(0);
    return { root, generated, module: await import(path.join(generatedDir, contextFile.path)) };
}

describe('bound command constructors', () => {
    let dir: string;
    let code: string;
    let index: string;

    beforeAll(async () => {
        dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-bound-decisions-'));
        probeRoot = dir;
        const analysis = await check({ 'shop.dt': MODEL });
        expect(analysis.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        const generated = generateFromAnalysis(analysis);
        code = generated.find((file) => file.path === 'Shop.ts')!.content;
        index = generated.find((file) => file.path === 'index.ts')!.content;
        await mkdir(path.join(dir, 'generated'));
        for (const file of generated) await writeFile(path.join(dir, 'generated', file.path), file.content);
        await mkdir(path.join(dir, 'src'));
        await writeFile(path.join(dir, 'src', 'typecheck.ts'), TYPECHECK);
    });

    test('generated index exports public runtime helpers but keeps generic decisions internal', () => {
        expect(index).toContain('export * as Shop from');
        expect(index).not.toMatch(/\b(decideNamed|decideByKind|ChoiceVerifier|Verify|DecideByKind|CommandOf)\b/);
        expect(index).not.toMatch(/export \{[^}]*\bdecide\b/);
    });

    afterAll(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    test('emits the exact shop-like addItem constructor and builds DuplicateSku.sku from params.item.sku', () => {
        expect(fn(code, 'decideAddItemOrder')).toBe(
            [
                'export function decideAddItemOrder(decision: AddItemOrderDecision): AddItemOrderCommand {',
                "    const targets = { 'Draft': 'Draft' } as const;",
                '    const requirements = bindDecision<AddItemOrderCommand, NonNullable<ReturnType<typeof checkAddItemOrderRequires>>>(checkAddItemOrderRequires,',
                '        (failure, _order, params) => {',
                '            switch (failure) {',
                "                case 'newSku':",
                "                    return err({ type: 'Shop.DuplicateSku', sku: params.item.sku } satisfies DuplicateSku);",
                "                case 'alsoUnique':",
                "                    return err({ type: 'Shop.SecondFailure' } satisfies SecondFailure);",
                '            }',
                "            throw new Error('Unreachable requirement failure');",
                '        },',
                '    );',
                '    return decide<AddItemOrderDecision, AddItemOrderCommand>(',
                '        OrderShape,',
                '        decision,',
                '        targets,',
                '        {',
                '            ensures: checkAddItemOrderEnsures,',
                '            ...requirements,',
                '        },',
                '    );',
                '}',
            ].join('\n'),
        );
    });

    test('requires extras.rejects when an error field has no source', () => {
        expect(fn(code, 'decideMissingSourceOrder')).toContain(
            'decision: MissingSourceOrderDecision, extras: { readonly rejects: { readonly impossible: (order: Order) => MissingExtra } }',
        );
    });

    test('requires extras.checks when a requirement has no expression', () => {
        expect(fn(code, 'decideExternalOrder')).toContain('extras: { readonly checks: ExternalOrderDeclaredRequires }');
    });

    test('passes applicable choices and postconditions for named outcomes', () => {
        const body = fn(code, 'decideChooseOrder');
        expect(body).toContain('applicable:');
        expect(body).toContain('choices: checkChooseOrderChoice({})');
        expect(body).toContain('ensures: checkChooseOrderEnsures');
    });

    test('emits kind on-case constructors with their requirement check and postconditions', async () => {
        const result = await checkSalesKinds();
        const generated = generateFromAnalysis(result).find((file) => file.path === 'Sales.ts')!.content;
        const body = fn(generated, 'decideSuspendSite');
        expect(body).toContain('decideByKind<SuspendSiteDecision, SuspendSiteCommand>()');
        expect(body).toContain('checkSuspendSiteRequires');
        expect(body).toContain('Center_fewDocks');
        expect(body).toContain('ensures: checkSuspendSiteEnsures');
    });

    test('emits a create constructor without extras or ensures when no check is generated', () => {
        const body = fn(code, 'decideStartMarker');
        expect(body.split('\n')[0]).toBe('export function decideStartMarker(decision: StartMarkerDecision): StartMarkerCommand {');
        expect(body).not.toContain('extras');
        expect(body).not.toContain('ensures:');
    });

    test('strict tsc rejects omitted required checks and rejects, and accepts supplied values', () => {
        const result = Bun.spawnSync(
            [
                process.execPath,
                TSC,
                '--noEmit',
                '--strict',
                '--target',
                'ES2023',
                '--module',
                'preserve',
                '--moduleResolution',
                'bundler',
                '--lib',
                'ES2023,DOM',
                'src/typecheck.ts',
            ],
            { cwd: dir },
        );
        expect(result.stdout.toString() + result.stderr.toString()).toBe('');
        expect(result.exitCode).toBe(0);
    });

    test('requirements run before handlers, in declaration order, and a passing requirement calls the handler once', async () => {
        const Shop = await import(path.join(dir, 'generated', 'Shop.ts'));
        const runtime = await import(path.join(dir, 'generated', '_runtime.ts'));
        const order = { state: 'Draft', id: 'order-1', items: [{ sku: 'same' }], total: 1 };
        let calls = 0;
        const handler = () => {
            calls += 1;
            return runtime.ok({ added: { set: { items: [{ sku: 'new' }] }, events: {} } });
        };
        const add = Shop.decideAddItemOrder({ Draft: handler });
        expect(add(order, { item: { sku: 'same' } })).toEqual({ ok: false, error: { type: 'Shop.DuplicateSku', sku: 'same' } });
        expect(calls).toBe(0);
        expect(add(order, { item: { sku: 'new' } }).ok).toBe(true);
        expect(calls).toBe(1);

        const blocked = Shop.decideMissingSourceOrder(
            { Draft: handler },
            { rejects: { impossible: () => ({ type: 'Shop.MissingExtra', orphan: 'from caller' }) } },
        );
        expect(blocked(order)).toEqual({ ok: false, error: { type: 'Shop.MissingExtra', orphan: 'from caller' } });
        expect(calls).toBe(1);
    });

    test('uses caller checks, throws on postcondition violations, and throws on choice violations', async () => {
        const Shop = await import(path.join(dir, 'generated', 'Shop.ts'));
        const runtime = await import(path.join(dir, 'generated', '_runtime.ts'));
        const order = { state: 'Draft', id: 'order-1', items: [], total: 1 };
        let calls = 0;
        let checks = 0;
        const external = Shop.decideExternalOrder(
            {
                Draft: () => {
                    calls += 1;
                    return runtime.ok({ Done: { set: {}, events: {} } });
                },
            },
            {
                checks: {
                    supplied: () => {
                        checks += 1;
                        return false;
                    },
                },
            },
        );
        expect(external(order)).toEqual({ ok: false, error: { type: 'Shop.ExternalFailure' } });
        expect(calls).toBe(0);
        expect(checks).toBe(1);
        const accepted = Shop.decideExternalOrder(
            {
                Draft: () => {
                    calls += 1;
                    return runtime.ok({ Done: { set: {}, events: {} } });
                },
            },
            {
                checks: {
                    supplied: () => {
                        checks += 1;
                        return true;
                    },
                },
            },
        );
        expect(accepted(order).ok).toBe(true);
        expect(checks).toBe(2);
        expect(calls).toBe(1);

        const increase = Shop.decideIncreaseOrder({ Draft: () => runtime.ok({ increased: { set: { total: 1 }, events: {} } }) });
        expect(() => increase(order)).toThrow('DomainTrail postcondition violated');
        const choose = Shop.decideChooseOrder({ Draft: () => runtime.ok({ rejected: { set: { total: 0 }, events: {} } }) });
        expect(() => choose(order)).toThrow('choice contract violated');
    });

    test('reviewer probe p1: payload sources must match required field types and presence', async () => {
        const source = `context Shop {
          id OrderId: UUID
          value Item { sku: String }
          enum Reason { A, B }
          error WrongType { reason: String }
          error OptMissing { note: String }
          error OtherState { confirmedAt: Timestamp }
          error OptNested { sku: String }
          error OptionalOmitted { note: String? }
          aggregate Order { id: OrderId; items: Item[0..*]; initial Draft; state Draft; state Confirmed { confirmedAt: Timestamp }
            command c1(reason: Reason) Draft -> Draft requires r1 { items.length > 0 } else WrongType
            command c2(note: String?) Draft -> Draft requires r2 { items.length > 0 } else OptMissing
            command c3() Draft -> Draft requires r3 { items.length > 0 } else OtherState
            command c4(item: Item?) Draft -> Draft requires r4 { items.length > 0 } else OptNested
            command c5() Draft -> Draft requires r5 { items.length > 0 } else OptionalOmitted
          }
        }`;
        const p = await probe('p1', source);
        for (const name of ['C1Order', 'C2Order', 'C3Order', 'C4Order'])
            expect(
                fn(p.generated.find((file) => !file.path.includes('/') && file.path !== 'index.ts' && file.path !== '_runtime.ts')!.content, `decide${name}`),
            ).toContain('extras: { readonly rejects:');
        const file = p.generated.find((f) => !f.path.includes('/') && f.path !== 'index.ts' && f.path !== '_runtime.ts')!.content;
        expect(file).toContain('readonly r1: (order: Order, params: C1OrderParams) => WrongType');
        expect(file).toContain('readonly r4: (order: Order, params: C4OrderParams) => OptNested');
        expect(fn(file, 'decideC5Order')).not.toContain('extras:');
        const rt = await import(path.join(p.root, 'generated', '_runtime.ts'));
        const order = { state: 'Draft', id: 'o', items: [] };
        let calls = 0;
        const c1 = (p.module as any).decideC1Order(
            () => {
                calls += 1;
                return rt.ok({ Draft: { set: {}, events: {} } });
            },
            { rejects: { r1: () => ({ type: 'Shop.WrongType', reason: 'supplied' }) } },
        );
        expect(c1(order, { reason: 'A' })).toEqual({ ok: false, error: { type: 'Shop.WrongType', reason: 'supplied' } });
        expect(calls).toBe(0);
    });

    test('reviewer probe p2: kind case errors use narrowed kind fields while common errors use common fields', async () => {
        const source = `context Sales { id SiteId: UUID; event Registered { siteId: SiteId }; event Suspended { siteId: SiteId }; error DocksInUse { dockCount: Int }; error CodeErr { storeCode: String }; error NameErr { name: String }
          aggregate Site { id: SiteId; name: String; state Active; state Paused
            command suspend() requires named { name != "" } else NameErr
            kind Store { storeCode: String; create command registerStore(id: SiteId, name: String, storeCode: String) { outcome registered: -> Active changes id = id, name = name, storeCode = storeCode emits Registered }; on suspend { requires code { storeCode != "" } else CodeErr; outcome suspended: Active -> Paused emits Suspended } }
            kind Center { dockCount: Int; create command registerCenter(id: SiteId, name: String, dockCount: Int) { outcome registered: -> Active changes id = id, name = name, dockCount = dockCount emits Registered }; on suspend { requires fewDocks { dockCount < 50 } else DocksInUse; outcome suspended: Active -> Paused emits Suspended } }
          }
        }`;
        const p = await probe('p2', source);
        const generated = p.generated.find((f) => !f.path.includes('/') && f.path !== 'index.ts' && f.path !== '_runtime.ts')!.content;
        expect(generated).toContain('storeCode: site.storeCode');
        expect(generated).toContain('dockCount: site.dockCount');
        expect(generated).toContain('name: site.name');
    });

    test('reviewer probe p3: kind factory postconditions are wired and reject a wrong kind', async () => {
        const source = `context Sales { id SiteId: UUID; aggregate Site { id: SiteId; state Active; kind Store { create command registerStore(id: SiteId) { outcome registered: -> Active changes id } }; kind Center { create command registerCenter(id: SiteId) { outcome registered: -> Active changes id } } } }`;
        const p = await probe('p3', source);
        const generated = p.generated.find((f) => !f.path.includes('/') && f.path !== 'index.ts' && f.path !== '_runtime.ts')!.content;
        expect(fn(generated, 'decideRegisterStoreSite')).toContain('ensures: checkRegisterStoreSiteEnsures');
        const rt = await import(path.join(p.root, 'generated', '_runtime.ts'));
        const create = p.module.decideRegisterStoreSite(() => rt.ok({ registered: { set: { id: 's' }, events: {} } }));
        expect(() => create({ id: 's' })).toThrow('DomainTrail postcondition violated');
    });

    test('reviewer probe p4: nested all with a shadowed lambda parameter is not reduced to distinct keys', async () => {
        const source = `context L { value Item { code: String }; value Basket { items: Item[0..*]; invariant a3 { items.every(a => items.every(a => a.code == a.code)) } } }`;
        const p = await probe('p4', source);
        expect(p.generated.find((f) => !f.path.includes('/') && f.path !== 'index.ts' && f.path !== '_runtime.ts')!.content).not.toContain('new Set');
        expect(p.module.checkBasket({ items: [{ code: 'x' }, { code: 'y' }] })).toEqual([]);
    });

    test('reviewer probe p6: stateless non-factory reject callbacks receive aggregate and params', async () => {
        const source = `context S { id CounterId: UUID; error TooBig { limit: Int; step: Int }; error Neg { step: Int }; error Unb { other: String }; aggregate Counter { id: CounterId; limit: Int; value: Int; command bump(step: Int) requires small { value + step <= limit } else TooBig; requires pos { step > 0 } else Neg; changes value; command bump2(step: Int) requires pos2 { step > 0 } else Unb; changes value } }`;
        const p = await probe('p6', source);
        const generated = p.generated.find((f) => !f.path.includes('/') && f.path !== 'index.ts' && f.path !== '_runtime.ts')!.content;
        expect(fn(generated, 'decideBumpCounter')).toContain('limit: counter.limit, step: params.step');
        expect(fn(generated, 'decideBump2Counter')).toContain('counter: Counter, params: Bump2CounterParams');
        const rt = await import(path.join(p.root, 'generated', '_runtime.ts'));
        const counter = { id: 'c', limit: 5, value: 1 };
        const bump = (p.module as any).decideBumpCounter((x: any, params: any) => rt.ok({ Counter: { set: { value: x.value + params.step }, events: {} } }));
        expect(bump(counter, { step: 5 })).toEqual({ ok: false, error: { type: 'S.TooBig', limit: 5, step: 5 } });
        const bump2 = (p.module as any).decideBump2Counter(() => rt.ok({ Counter: { set: {}, events: {} } }), {
            rejects: { pos2: (x: any, params: any) => ({ type: 'S.Unb', other: `${x.id}:${params.step}` }) },
        });
        expect(bump2(counter, { step: -1 })).toEqual({ ok: false, error: { type: 'S.Unb', other: 'c:-1' } });
    });

    test('wrong-state invocation throws the availability contract before a requirement can fail', async () => {
        const Shop = await import(path.join(dir, 'generated', 'Shop.ts'));
        const runtime = await import(path.join(dir, 'generated', '_runtime.ts'));
        const add = Shop.decideAddItemOrder({ Draft: () => runtime.ok({ added: { set: {}, events: {} } }) });
        expect(() => add({ state: 'Cancelled', id: 'o', items: [{ sku: 'same' }], total: 0 }, { item: { sku: 'same' } })).toThrow(
            'DomainTrail command contract violated',
        );
    });
});

const TYPECHECK = `import * as Shop from '../generated/Shop.js';
declare const externalDecision: Shop.ExternalOrderDecision;
declare const missingDecision: Shop.MissingSourceOrderDecision;
// @ts-expect-error external requirement checks are required
Shop.decideExternalOrder(externalDecision);
Shop.decideExternalOrder(externalDecision, { checks: { supplied: () => true } });
// @ts-expect-error rejects are required when an error field cannot be built
Shop.decideMissingSourceOrder(missingDecision);
Shop.decideMissingSourceOrder(missingDecision, { rejects: { impossible: (order) => ({ type: 'Shop.MissingExtra', orphan: order.id }) } });
`;

async function checkSalesKinds() {
    const result = await check({
        'sales.dt': `context Sales {
  id SiteId: UUID
  event Registered { siteId: SiteId }
  event Suspended { siteId: SiteId }
  error DocksInUse
  aggregate Site {
    id: SiteId
    name: String
    state Active
    state Paused
    command suspend()
    kind Store {
      storeCode: String
      closingTime: String
      create command registerStore(id: SiteId, name: String, storeCode: String, closingTime: String) { outcome registered: -> Active changes id = id, name = name, storeCode = storeCode, closingTime = closingTime emits Registered }
      on suspend { outcome suspended: Active -> Paused emits Suspended }
    }
    kind Center {
      dockCount: Int
      create command registerCenter(id: SiteId, name: String, dockCount: Int) { outcome registered: -> Active changes id = id, name = name, dockCount = dockCount emits Registered }
      on suspend { requires fewDocks { dockCount < 50 } else DocksInUse outcome suspended: Active -> Paused emits Suspended }
    }
  }
}`,
    });
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    return result;
}
