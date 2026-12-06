import { describe, expect, test } from 'bun:test';
import { checkSales, codes, only, element } from '../../test-helpers.js';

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

const withOrder = (invariants: string) =>
    checkSales(`${DECLS}
  aggregate Order {
    id: OrderId
    quantity: Quantity
    maxQuantity: Quantity
    price: Price
    rawCount: Int
    email: Email?
    notes: String[0..*]
    title: String
    temperature: Celsius
    ${invariants}
  }`);

describe('domain primitive declarations', () => {
    test('primitives, IDs with invariants and the anonymous constraint form are valid', async () => {
        const a = await withOrder('');
        expect(codes(a)).toEqual([]);
        const m = a.model!;
        expect(element(m, 'Sales.Quantity')).toMatchObject({
            kind: 'primitive',
            base: 'Int',
            label: '数量',
            invariants: [{ name: 'valid', source: 'value > 0' }],
        });
        expect(element(m, 'Sales.Email').invariants.map((i) => [i.name, i.label])).toEqual([
            ['format', '形式'],
            ['maxLength', undefined],
        ]);
        expect(element(m, 'Sales.InvoiceNo')).toMatchObject({ kind: 'id', invariants: [{ source: 'value.matches("^INV-\\d{8}$")' }] });
    });

    test('invariants see only `value`, typed as the base primitive', async () => {
        const a = await checkSales(`
  primitive A: Int { value.length > 0 }
  primitive B: String { value > 0 }
  primitive C: Int { value }
  primitive D: Int { other > 0 }
  primitive E: Decimal { value in 0..1.5 }`);
        expect(a.diagnostics.map((d) => `${d.code} ${d.message}`)).toEqual([
            "M009 '.length' is the size of a list or a string, not of 'Int'.",
            "M009 Operator '>' cannot be applied to 'String' and 'Int'.",
            "M008 The constraint of 'C' must be a Bool expression, but has type 'Int'.",
            "M001 Cannot resolve name 'other'.",
        ]);
    });

    test('regular expressions are taken literally and checked', async () => {
        const a = await checkSales(String.raw`primitive Code: String { value.matches("\d+\"x") } primitive Bad: String { value.matches("([a-z") }`);
        const [d, ...rest] = only(a, 'M009');
        expect(rest).toEqual([]); // "\d+\"x" is a valid pattern: backslashes are not string escapes
        expect(d.message).toContain('Invalid regular expression'); // wording depends on the JS engine
        expect(d.message).toContain('([a-z');
    });

    test('M049: an escaped backslash before an escape letter is a warning (a pattern written with JSON escaping)', async () => {
        const a = await checkSales(String.raw`
  primitive Email: String { value.matches("^[^@\\s]+@[^@\\s]+\\.\\w+$") }
  primitive Path: String { value.matches("^C:\\\\[a-z]+$") }
  primitive Fine: String { value.matches("^[^@\s]+\\.\d+[\\]s\\\\$") }`);
        const ds = only(a, 'M049');
        expect(ds.map((d) => [d.severity, d.message])).toEqual([
            [
                'warning',
                String.raw`Pattern "^[^@\\s]+@[^@\\s]+\\.\\w+$" matches a backslash followed by a letter at '\\s', '\\w': backslashes in a pattern are not string escapes, so '\\' is a backslash.`,
            ],
        ]);
        expect(ds[0]!.hint).toBe(String.raw`write '\s', '\w' with one backslash; to match a backslash and then the letter, write '[\\]' before it`);
        expect(codes(a).filter((c) => c !== 'M049')).toEqual([]);
    });

    test("M002: an Int primitive cannot declare the generated 'integer' invariant", async () => {
        const a = await checkSales('primitive Quantity: Int { invariant integer { value > 0 } }');
        expect(only(a, 'M002').map((d) => d.message)).toEqual(["Invariant 'integer' of 'Quantity' clashes with the invariant generated for its base 'Int'."]);
    });

    test("M002: an ID or primitive on UUID cannot declare an invariant named 'uuid', the generated one", async () => {
        const a = await checkSales(`
  id OrderId: UUID { invariant uuid { value.length == 36 } }
  primitive Token: UUID { invariant uuid { value.length == 36 } }
  primitive Code: String { invariant uuid { value.length == 36 } }
  id OtherId: UUID { invariant v7 { value.matches("^.{14}7") } }`);
        expect(only(a, 'M002').map((d) => [d.message, d.hint])).toEqual([
            [
                "Invariant 'uuid' of 'OrderId' clashes with the invariant generated for its base 'UUID'.",
                "rename the invariant: 'uuid' is the generated check that the value is a UUID",
            ],
            [
                "Invariant 'uuid' of 'Token' clashes with the invariant generated for its base 'UUID'.",
                "rename the invariant: 'uuid' is the generated check that the value is a UUID",
            ],
        ]);
        expect(codes(a).filter((c) => c !== 'M002')).toEqual([]);
    });

    test('primitives cannot be owned, referenced or used as identity', async () => {
        const a = await checkSales(`${DECLS}
  aggregate X { id: Quantity owns q: Quantity references o: Quantity -> Order }
  aggregate Order { id: OrderId }`);
        expect(codes(a).sort()).toEqual(['M004', 'M005', 'M013']);
    });
});

describe('domain primitives in other invariants', () => {
    test('compare with literals and with the same domain primitive', async () => {
        const a = await withOrder('invariant ok { !(quantity > 0 && quantity <= maxQuantity && quantity in 1..10 && email != null) || email.length > 3 }');
        expect(codes(a)).toEqual([]);
    });

    test.each([
        ['quantity > price', "Operator '>' cannot be applied to 'Quantity' and 'Price'."],
        ['quantity > rawCount', "Operator '>' cannot be applied to 'Quantity' and 'Int'."],
        ['quantity == "1"', "Operator '==' cannot be applied to 'Quantity' and 'String'."],
        ['quantity in 0..rawCount', "Range 'Int..Int' cannot be applied to 'Quantity'."],
        ['email == null || email == notes.length', "Operator '==' cannot be applied to 'Email' and 'Int'."],
        ['notes.length <= price && price > rawCount', "Operator '>' cannot be applied to 'Price' and 'Int'."],
    ])('M009 %s', async (expr, message) => {
        const a = await withOrder(`invariant i { ${expr} }`);
        expect(only(a, 'M009').map((d) => d.message)).toEqual([message]);
    });

    test('Int and Decimal domain primitives compare with the numbers count() and length() compute, on either side', async () => {
        const exprs = [
            'notes.length >= quantity',
            'quantity == notes.length',
            'price != title.length',
            '(notes.length) < (price)',
            'quantity in 0..notes.length',
            'notes.length in quantity..maxQuantity',
            'title.length <= temperature',
            'email == null || email.length <= quantity',
        ];
        const a = await withOrder(exprs.map((x, i) => `invariant i${i} { ${x} }`).join('\n    '));
        expect(codes(a)).toEqual([]);
    });

    test('field labels fall back to the primitive label', async () => {
        const m = (await withOrder('')).model!;
        expect(element(m, 'Sales.Order').fields.find((f) => f.name === 'quantity')).toMatchObject({ label: '数量', labelSource: 'type' });
    });
});
