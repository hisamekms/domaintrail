// What domain primitives make of the generated TypeScript, and the generator's check of their constructors' names (M011)
// (the DSL and its checks: contexts/modeling/src/domain/rules/primitives.test.ts).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { generateFromAnalysis, analyzeForGeneration, checkSales, exampleSources, only } from '../test-helpers.js';

const DECLS = `
  id OrderId: UUID
  primitive Quantity "数量": Int { value > 0 }
  primitive Price: Int { value in 0..1000000 }
  primitive Celsius: Decimal { value in -273.15..1000 }
  primitive Email: String {
    invariant format "形式" { value.matches("^[^@\\s]+@[^@\\s]+$") }
    invariant maxLength { value.length <= 254 }
  }
  id InvoiceNo: String { value.matches("^INV-\\d{8}$") }
`;

describe('domain primitives: the name check of the generator (M011)', () => {
    test('generated constructor names are checked for collisions (M011)', async () => {
        const a = await checkSales(`${DECLS} value MakeQuantity event InvalidEmail error InvalidOrderId`);
        expect(only(a, 'M011').map((d) => d.message)).toEqual([
            "Generated TypeScript name 'MakeQuantity' for value object 'MakeQuantity' collides with the constructor of 'Quantity'.",
            "Generated TypeScript name 'InvalidEmail' for event 'InvalidEmail' collides with the error of 'Email'.",
            "Generated TypeScript name 'InvalidOrderId' for error 'InvalidOrderId' collides with the error of 'OrderId'.",
        ]);
    });
});

describe('generated TypeScript for domain primitives', () => {
    let dir: string;

    beforeAll(async () => {
        dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-dp-'));
        const a = await analyzeForGeneration(await exampleSources());
        expect(a.diagnostics).toEqual([]);
        await mkdir(path.join(dir, 'generated', 'domain'), { recursive: true });
        for (const f of generateFromAnalysis(a)) await writeFile(path.join(dir, 'generated', 'domain', f.path), f.content);
        await mkdir(path.join(dir, 'src'));
    });
    afterAll(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    test('branded type, error type and constructor contract', async () => {
        const sales = await readFile(path.join(dir, 'generated', 'domain', 'Sales.ts'), 'utf8');
        expect(sales).toContain("export type Quantity = number & { readonly __domain: 'Sales.Quantity' };");
        const common = await readFile(path.join(dir, 'generated', 'domain', 'Common.ts'), 'utf8');
        expect(common).toContain(
            "    readonly type: 'Common.InvalidEmailAddress';\n    readonly value: string;\n    /** The violated invariant. */\n    readonly invariant: 'format' | 'maxLength';",
        );
        expect(common).toContain('export type MakeEmailAddress = (value: string) => Result<EmailAddress, InvalidEmailAddress>;');
        // an ID on UUID checks the form: the invariant 'uuid'
        expect(sales).toContain(
            "export interface InvalidOrderId {\n    readonly type: 'Sales.InvalidOrderId';\n    readonly value: string;\n    /** The violated invariant. */\n    readonly invariant: 'uuid';\n}",
        );
        expect(sales).toContain('export type MakeOrderId = (value: string) => Result<OrderId, InvalidOrderId>;');
        expect(sales).toContain(' * @invariant uuid: the form of a UUID (RFC 9562): 8-4-4-4-12 hexadecimal digits, in either case, of any version');
        expect(common).toContain(' * @invariant format (形式): value.matches("^[^@\\s]+@[^@\\s]+$")');
    });

    test('Int primitives, inline fields, parameters and emitted event payloads reject fractions', async () => {
        const a = await analyzeForGeneration([
            {
                path: 'q.dt',
                text: `context Q {
  id ItemId: UUID
  id EntryId: UUID
  primitive Quantity: Int { value in 1..999 }
  primitive Big: Int
  primitive Named: Int { invariant positive { value > 0 } }
  primitive External: Int { invariant even "Even" @externalCheck("handwritten") }
  value Box { single: Int optional: Int? list: Int[0..*] }
  entity Entry { id: EntryId size: Int }
  event Added { count: Int }
  event Updated { amounts: Int[0..*] }
  aggregate Item {
    id: ItemId
    owns entries: Entry[0..*]
    count: Int
    initial Ready
    state Ready { limit: Int? }
    command add(by: Int) Ready -> Ready
      changes count, limit
      emits Added?, Updated[0..*]
  }
}`,
            },
        ]);
        expect(a.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        const files = generateFromAnalysis(a);
        const source = files.find((f) => f.path === 'Q.ts')!.content;
        expect(source).toContain('@invariant integer: value is an integer');
        expect(source).toContain('@invariant integer.single: single contains only integers');
        expect(source).toContain('@invariant integer.limit: limit contains only integers');
        expect(source).toContain("readonly invariant: 'integer' | 'positive';");
        expect(source).toContain("readonly invariant: 'integer' | 'even';");
        const generated = path.join(dir, 'int');
        await mkdir(generated);
        for (const f of files) await writeFile(path.join(generated, f.path), f.content);
        const Q = await import(path.join(generated, 'Q.ts'));
        expect(Q.makeBig(1)).toEqual({ ok: true, value: 1 });
        expect(Q.makeBig(1.5)).toEqual({ ok: false, error: { type: 'Q.InvalidBig', value: 1.5, invariant: 'integer' } });
        expect(Q.checkQuantity(-1.5)).toEqual(['integer']);
        expect(Q.checkQuantity(-1)).toEqual(['valid']);
        expect(Q.checkNamed(-1.5)).toEqual(['integer']);
        expect(Q.checkNamed(-1)).toEqual(['positive']);
        const checkExternal = Q.checkExternalWith({
            even: (value: number) => {
                expect(Number.isInteger(value)).toBe(true);
                return value % 2 === 0;
            },
        });
        expect(checkExternal(1.5)).toEqual(['integer']);
        expect(checkExternal(1)).toEqual(['even']);
        expect(Q.checkBox({ single: 1, list: [2] })).toEqual([]);
        expect(Q.checkBox({ single: 1.5, optional: 2.5, list: [3, 3.5] })).toEqual(['integer.single', 'integer.optional', 'integer.list']);
        expect(Q.checkEntry({ id: 'entry', size: 1.5 })).toEqual(['integer.size']);

        const before = { state: 'Ready', id: 'item', entries: [], count: 0 };
        const transition = (by: number, count: number, limit?: number, events = {}) =>
            Q.validateItemTransition({
                command: 'add',
                before,
                params: { by },
                result: { ok: true, value: { Ready: { aggregate: { ...before, count, limit }, events } } },
            });
        expect(transition(1, 2)).toEqual({ ok: true });
        expect(transition(1.5, 2)).toMatchObject({ ok: false, violations: [{ id: 'Q.Item:add:params:integer.by', source: 'by contains only integers' }] });
        expect(transition(1, 2.5, 3.5)).toMatchObject({
            ok: false,
            violations: [{ id: 'Q.Item:invariant:integer.count', source: 'count contains only integers' }, { id: 'Q.Item:invariant:integer.limit' }],
        });
        expect(transition(1, 2, undefined, { 'Q.Added': { type: 'Q.Added', count: 2.5 }, 'Q.Updated': [{ type: 'Q.Updated', amounts: [3.5] }] })).toMatchObject(
            {
                ok: false,
                violations: [
                    { id: 'Q.Item:add:emits:Q.Added:integer.count' },
                    { id: 'Q.Item:add:emits:Q.Updated:integer.amounts', source: 'amounts contains only integers' },
                ],
            },
        );
    });
});
