import { expect, test } from 'bun:test';
import { analyzeDomain } from '../../application/analyze.js';
import { semanticIROf } from '../semantic.js';

const analyze = (body: string) => analyzeDomain([{ path: 'branches.dt', text: `context Branches { ${body} }` }]);
const errors = async (body: string) => (await analyze(body)).diagnostics.filter(({ severity }) => severity === 'error');

test.each([
    'a ? null : b ? null : x',
    'a ? x : b ? null : (null)',
    'a ? (b ? null : null) : x',
    'first { a => (null), b => null, else => x }',
    'first { a => x, b => null, else => null }',
    'match (v) { A | B => (null), C => x }',
    'match (v) { C => x, A | B => null }',
    'a ? match (v) { A => null, B | C => null } : x',
    'match (v) { A | B => first { a => null, else => null }, C => x }',
])('makes %s optional in either branch order', async (body) => {
    for (const input of ['Int', 'Int?']) {
        const analysis = await analyze(`
          enum Choice { A B C }
          function pick(a: Bool, b: Bool, v: Choice, x: ${input}): Int? { ${body} }
        `);
        expect(analysis.diagnostics.filter(({ severity }) => severity === 'error')).toEqual([]);
        const ir = semanticIROf(analysis).expressions.find(({ root }) => root === 'Branches.pick');
        expect(ir?.type).toMatchObject({ name: 'Int', cardinality: 'optional' });
    }
});

test.each([
    'a ? (null) : null',
    'first { a => null, else => (a ? null : null) }',
    'match (v) { A => (a ? null : null), B => (null) }',
    '(a ? null : null) ?? 1',
])('requires a value branch in %s', async (body) => {
    expect(await errors(`enum Choice { A B } function pick(a: Bool, v: Choice): Int? { ${body} }`)).toMatchObject([
        { code: 'M009', message: expect.stringContaining('At least one branch must give a value') },
    ]);
});

test.each([
    ['Int?', 'null'],
    ['Int?', 'accept((null))'],
    ['Int[0..*]', '[1, null]'],
    ['Int?', 'x ?? null'],
    ['Int', '1 + (null)'],
    ['Bool', 'a && null'],
    ['Int', 'null ? 1 : 0'],
    ['Int', 'first { null => 1, else => 0 }'],
    ['Bool', 'null == null'],
])('rejects a misplaced null in %s { %s }', async (returns, body) => {
    expect(
        await errors(`
        function accept(x: Int?): Int? { x }
        function pick(a: Bool, x: Int?): ${returns} { ${body} }
    `),
    ).toContainEqual(
        expect.objectContaining({
            code: 'M009',
            message: expect.stringContaining("the whole value in 'changes x = null' for an optional field"),
        }),
    );
});

test('checks the type of each present branch and enforces optional results at use sites', async () => {
    const diagnostics = await errors(`
      enum Choice { A B C }
      primitive Position: Int
      primitive Count: Int
      function take(x: Int): Int { x }
      function wrongReturn(a: Bool, n: Int): Int { a ? n : null }
      function wrongArgument(a: Bool, n: Int): Int { take(a ? n : null) }
      function wrongOperand(a: Bool, n: Int): Int { (a ? n : null) + 1 }
      function wrongTernary(a: Bool, b: Bool): Int? { a ? (b ? null : "text") : 1 }
      function wrongFirst(a: Bool, b: Bool, p: Position, n: Count): Position? { first { a => p, b => null, else => n } }
      function wrongMatch(v: Choice, p: Position, n: Int): Position? { match (v) { A => null, B => p, C => n } }
      function wrongScale(a: Bool, b: Bool, p: Decimal(2), q: Decimal(3)): Decimal(2)? { a ? p : b ? null : q }
    `);
    expect(diagnostics).toMatchObject([
        { code: 'M032', message: expect.stringContaining("body has type 'Int?'") },
        { code: 'M032', message: expect.stringContaining("is a 'Int?'") },
        { code: 'M009', message: expect.stringContaining("Operator '+' requires Int or Decimal operands, but got 'Int?'") },
        { code: 'M009', message: expect.stringContaining('both branches must have the same type') },
        { code: 'M009', message: expect.stringContaining('both branches must have the same type') },
        { code: 'M009', message: expect.stringContaining('every case must have the same type') },
        { code: 'M009', message: expect.stringContaining("body has type 'Decimal(3)?'") },
    ]);
});

test('keeps domain primitive identity and joins Decimal scales around null branches', async () => {
    const analysis = await analyze(`
      primitive Position: Int
      enum Choice { A B C }
      function positionLeft(a: Bool, x: Position): Position? { a ? x : null }
      function positionRight(a: Bool, x: Position?): Position? { a ? null : x }
      function decimalLeft(v: Choice, x: Decimal(1), y: Decimal(3)): Decimal(3)? {
        match (v) { A => x, B => null, C => y }
      }
      function decimalRight(v: Choice, x: Decimal(1), y: Decimal(3)): Decimal(3)? {
        match (v) { C => y, B => null, A => x }
      }
    `);
    expect(analysis.diagnostics).toEqual([]);
    const typeOf = (name: string) => semanticIROf(analysis).expressions.find(({ root }) => root === `Branches.${name}`)?.type;
    for (const name of ['positionLeft', 'positionRight']) expect(typeOf(name)).toMatchObject({ name: 'Branches.Position', cardinality: 'optional' });
    for (const name of ['decimalLeft', 'decimalRight']) expect(typeOf(name)).toMatchObject({ name: 'Decimal', cardinality: 'optional', scale: 3 });
});

test('a whole null assignment is allowed in creates, shorthand transitions and named outcomes', async () => {
    expect(
        await errors(`
          id WorkId: UUID
          aggregate Work {
            id: WorkId
            note: String?
            initial Open
            state Open
            state Held
            create command open(id: WorkId) -> Open changes id = id, note = null
            command clear() Open -> Open | Held changes note = (null)
            command reset() { outcome reset: Held -> Open changes note = null }
          }
          id ChannelId: UUID
          aggregate Channel {
            id: ChannelId
            state Open
            command reset()
            kind Mail {
              address: String?
              create command openMail(id: ChannelId) { outcome opened: -> Open changes id = id, address = null }
              on reset { outcome cleared: Open -> Open changes address = null }
            }
            kind Phone {
              number: String?
              create command openPhone(id: ChannelId) { outcome opened: -> Open changes id = id, number = null }
              on reset { outcome cleared: Open -> Open changes number = null }
            }
          }
        `),
    ).toEqual([]);
});

test.each([
    ['String', "give 'note' a value of its declared type, or declare it with '?' if it can be absent"],
    ['String[0..*]', "write 'changes note = []' to empty the list"],
    ['String[1..*]', "give 'note' a value that satisfies its declared type and multiplicity in each target"],
])('rejects null for a field declared %s and suggests a valid alternative', async (type, hint) => {
    const diagnostics = await errors(`
      id WorkId: UUID
      aggregate Work {
        id: WorkId
        note: ${type}
        command clear() changes note = (null)
      }
    `);
    expect(diagnostics).toMatchObject([
        {
            code: 'M021',
            message: "Cannot assign 'null' to 'note' in 'changes': the field is not optional.",
            hint,
        },
    ]);
});

test('rejects a null assignment when just one target has a required field', async () => {
    expect(
        await errors(`
          id WorkId: UUID
          aggregate Work {
            id: WorkId
            state Open { note: String? }
            state Held { note: String }
            command clear() Open -> Open | Held changes note = null
          }
        `),
    ).toMatchObject([{ code: 'M021', message: expect.stringContaining("'note' in 'changes': the field is not optional") }]);
});
