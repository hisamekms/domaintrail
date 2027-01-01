import { expect, test } from 'bun:test';
import fc from 'fast-check';
import { check, checkSales, codes, only } from '../../test-helpers.js';

const warnings = async (params: string, expression: string) => {
    const result = await checkSales(`function decide(${params}): Bool { ${expression} }`);
    expect(codes(result)).toEqual([]);
    return only(result, 'M062');
};

test.each([
    ['s: Int', 's >= 80 || s < 80', true],
    ['x: Int', 'x > 1 && x < 2', false],
    ['x: Int', 'x in 10..1', false],
    ['x: Int', 'x + 1 <= 5 && x > 4', false],
    ['x: Int', 'x - 1 >= 8 && x < 9', false],
    ['x: Decimal', 'x > 0.1000000000000000001 && x < 0.1000000000000000000', false],
    ['x: Decimal', 'x >= 1.25 || x < 1.250', true],
    ['x: Decimal(1)', 'x > 0 && x < 0.1', false],
    ['a: Int, b: Int', 'a <= b || b < a', true],
    ['a: Int, b: Int', 'a < b && b <= a', false],
    ['a: Bool', 'a || !a', true],
    ['a: Bool, b: Bool', 'a && b && a != b', false],
    ['a: String', 'a == "red" && a == "blue"', false],
    ['a: String', 'a.length >= 0', true],
    ['a: Int[0..*]', 'a.length < 0', false],
    ['a: Int?', 'a != 3 || a == 3', true],
    ['a: Int?', 'a != null || a != 3', true],
    ['a: Int?', '(a ?? 3) == 3 || a != 3', true],
    ['a: Int?', 'a == null && a == 3', false],
    ['a: Int', 'a * 2 == a * 2', true],
    ['a: String', 'a.matches("a") || !a.matches("a")', true],
] as const)('%s: reports one constant expression for %s', async (params, expression, value) => {
    const diagnostics = await warnings(params, expression);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ severity: 'warning', message: expect.stringContaining(`always ${value}`) });
});

test.each([
    ['x: Decimal', 'x > 1 && x < 2'],
    ['x: Int', 'x >= 2 || x < 1'],
    ['x: Int', 'x > 1 || x < 1'],
    ['x: Int?', 'x != 3'],
    ['x: Int?', '(x ?? 0) == 3'],
    ['x: String', 'x.matches("a") && !x.matches("b")'],
    ['x: Int, y: Int', 'x * 2 == y * 2'],
    ['x: Int', 'x + 1 > 9007199254740990 && x < 9007199254740992'],
    ['', 'true'],
    ['', 'false'],
] as const)('%s: leaves %s alone', async (params, expression) => {
    expect(await warnings(params, expression)).toEqual([]);
});

test('explains a redundant short-circuit operand and points to it', async () => {
    const [diagnostic, ...rest] = await warnings('x: Int', 'x > 4 && x > 2');
    expect(rest).toEqual([]);
    expect(diagnostic?.message).toBe("Condition 'x > 2' is always true here. The preceding test 'x > 4' already ensures it.");
    expect(diagnostic!.end.column - diagnostic!.start.column).toBe('x > 2'.length);
});

test.each([
    ['x in 10..1 && p && q', 'x in 10..1'],
    ['x > 5 && p && x < 3 && q', 'x < 3'],
    ['p && (x > 5 && x < 3)', 'x < 3'],
    ['x >= 0 || p || x < 0 || q', 'x < 0'],
    ['!(x > 4 || x <= 4)', 'x <= 4'],
] as const)('points to the smallest cause in %s', async (expression, cause) => {
    const params = 'x: Int, p: Bool, q: Bool';
    const prefix = `function decide(${params}): Bool { `;
    const diagnostics = await warnings(params, expression);
    expect(diagnostics).toHaveLength(1);
    const column = prefix.length + expression.indexOf(cause) + 1;
    expect(diagnostics[0]?.start).toEqual({ line: 2, column });
    expect(diagnostics[0]?.end).toEqual({ line: 2, column: column + cause.length });
});

test('reports shadowed first tests and leaves M009 to report repeated or literal tests', async () => {
    const result = await checkSales(`
      function rate(s: Int): Int {
        first { s >= 60 => 1, s >= 90 => 2, s >= 60 => 3, false => 4, else => 0 }
      }
      function byTest(s: Int): Int { s > 3 ? (s > 2 ? 1 : 2) : 0 }
    `);
    expect(codes(result)).toEqual([]);
    expect(only(result, 'M009')).toHaveLength(2);
    expect(only(result, 'M062').map((d) => d.message)).toEqual([
        "Condition 's >= 90' is always false here. 's >= 60' comes first and already covers it.",
        expect.stringContaining("'s > 2' is always true"),
    ]);
});

test('reports intrinsic function constants once and still checks calls with specialized arguments', async () => {
    const result = await checkSales(`
      function direct(x: Int): Bool { covers(x) }
      function invert(x: Int): Bool { !covers(x) }
      function nested(x: Int): Bool { !direct(x) }
      function testCall(x: Int): Int { covers(x) ? 1 : 2 }
      function conjunction(x: Int, p: Bool): Bool { covers(x) && p }
      function disjunction(x: Int, p: Bool): Bool { covers(x) || p }
      function duplicateCall(x: Int): Bool { covers(x) && covers(x) }
      function nullary(): Bool { true }
      function invertedNullary(): Bool { !nullary() }
      function covers(s: Int): Bool { s >= 80 || s < 80 }
      function positive(x: Int): Bool { x > 0 }
      function specialized(): Bool { positive(5) }
      function guarded(x: Int): Bool { x > 0 && positive(x) }
    `);
    expect(codes(result)).toEqual([]);
    const diagnostics = only(result, 'M062');
    expect(diagnostics.map(({ message }) => message)).toEqual([
        "Condition 's >= 80 || s < 80' is always true here. 's >= 80' or 's < 80' always holds.",
        expect.stringContaining("Condition 'positive(5)' is always true here."),
        "Condition 'positive(x)' is always true here. The preceding test 'x > 0' already ensures it.",
    ]);
    expect(diagnostics[0]!.end.column - diagnostics[0]!.start.column).toBe('s < 80'.length);
    expect(diagnostics[1]!.end.column - diagnostics[1]!.start.column).toBe('positive(5)'.length);
});

test('keeps a contradiction independent of a constant callee', async () => {
    const result = await checkSales(`
      function covers(s: Int): Bool { s >= 80 || s < 80 }
      function conflicts(x: Int, p: Bool): Bool { covers(x) && x > 5 && p && x < 3 }
    `);
    expect(codes(result)).toEqual([]);
    expect(only(result, 'M062').map(({ message }) => message)).toEqual([
        "Condition 's >= 80 || s < 80' is always true here. 's >= 80' or 's < 80' always holds.",
        "Condition 'covers(x) && x > 5 && p && x < 3' is always false here. 'x > 5' and 'x < 3' cannot both hold.",
    ]);
});

test.each([
    ['Int', '10', 'n > limit() && n < 5', 'n >= 5', 'n >= limit()'],
    ['Decimal', '10.25', 'n > limit() && n < 10.24', 'n >= 10.24', 'n >= limit()'],
    ['Action', 'Action.Revise', 'n == limit() && n == Action.Approve', 'n != Action.Approve', 'n == limit()'],
] as const)('uses a named %s constant in function bodies, first tests and invariants', async (type, constant, conflict, earlier, shadowed) => {
    const result = await checkSales(`
      enum Action { Revise Approve Reject }
      function limit(): ${type} { ${constant} }
      function contradicts(n: ${type}): Bool { ${conflict} }
      function calls(n: ${type}): Bool { contradicts(n) }
      function classify(n: ${type}): Int { first { ${earlier} => 1, ${shadowed} => 2, else => 3 } }
      value Request {
        n: ${type}
        invariant possible { !(${conflict}) }
      }
    `);
    expect(codes(result)).toEqual([]);
    expect(only(result, 'M062').map(({ message }) => message)).toEqual([
        expect.stringContaining(`Condition '${conflict}' is always false here.`),
        `Condition '${shadowed}' is always false here. '${earlier}' comes first and already covers it.`,
        expect.stringContaining(`Condition '!(${conflict})' is always true here.`),
    ]);
});

test('uses only the needed type constraint in each reason', async () => {
    const result = await checkSales(`
      primitive Q: Int { value in 1..9 }
      function bounded(q: Q, o: Q?): Bool { q > 9 || o != null && o >= 1 }
    `);
    expect(codes(result)).toEqual([]);
    expect(only(result, 'M062').map(({ message }) => message)).toEqual([
        "Condition 'q > 9' is always false here. It conflicts with constraint 'value in 1..9' of 'Q'.",
        "Condition 'o >= 1' is always true here. Constraint 'value in 1..9' of 'Q' already ensures it.",
    ]);
});

test('explains a constant match by its cases', async () => {
    const result = await checkSales(`
      enum Choice { A B }
      function same(c: Choice): Bool { match (c) { A => true, B => true } }
    `);
    expect(codes(result)).toEqual([]);
    expect(only(result, 'M062').map(({ message }) => message)).toEqual([
        "Condition 'match (c) { A => true, B => true }' is always true here. Every case gives true.",
    ]);
});

test('follows function arguments, preserves null checks needed for narrowing, and skips bare nullary calls', async () => {
    const result = await checkSales(`
      value Info { count: Int }
      function present(x: Info?): Bool { x != null }
      function pass(x: Info?): Bool { present(x) && x != null && x.count > 0 }
      function duplicate(x: Info?): Bool { present(x) && x != null }
      function nonNull(x: Int?): Bool { x != null }
      function redundant(x: Int?): Bool { nonNull(x) && x != null && x == 3 }
      function safe(x: Info?): Bool { !present(x) && x?.count != 3 }
      function always(): Bool { true }
      function call(): Bool { always() }
      function noWarning(x: Info?): Bool { x?.count == 3 }
    `);
    expect(codes(result)).toEqual([]);
    expect(only(result, 'M062').map((d) => d.message)).toEqual([
        expect.stringContaining("'x != null' is always true"),
        expect.stringContaining("'x != null' is always true"),
        expect.stringContaining("'x?.count != 3' is always true"),
    ]);
});

test('preserves nonzero guards needed for decimal division', async () => {
    const result = await checkSales(`
      primitive Quantity: Int { value > 0 }
      function perItem(total: Decimal(2), q: Quantity): Bool { q != 0 && total / q <= 10.00 }
      function positive(d: Decimal(2)): Bool { d > 0.00 }
      function divided(total: Decimal(2), d: Decimal(2)): Bool { positive(d) && 0.00 < d && total / d <= 10.00 }
      function byTest(total: Decimal(2), d: Decimal(2)): Bool {
        first { !positive(d) => false, d == 0.00 => false, else => total / d <= 10.00 }
      }
      function redundant(d: Decimal(2)): Bool { positive(d) && d != 0.00 }
    `);
    expect(codes(result)).toEqual([]);
    expect(only(result, 'M062').map((d) => d.message)).toEqual([expect.stringContaining("'d != 0.00' is always true")]);
});

test('preserves compound presence guards and reports only their redundant parts', async () => {
    const result = await checkSales(`
      value Info { count: Int }
      function both(x: Info?, y: Info?): Bool { x != null && y != null }
      function eitherMissing(x: Info?, y: Info?): Bool {
        first { !both(x, y) => false, x == null || y == null => false, else => x.count > y.count }
      }
      function bothPresent(x: Info?, y: Info?): Bool { both(x, y) && (x != null && y != null) && x.count > y.count }
      function mixedAnd(x: Info?, y: Info?): Bool {
        both(x, y) && (x != null && y != null && x.count == x.count) && x.count > y.count
      }
      function mixedOr(x: Info?, y: Info?, ready: Bool): Bool {
        first { !(both(x, y) && ready) => false, x == null || (y == null || !ready) => false, else => x.count > y.count }
      }
    `);
    expect(codes(result)).toEqual([]);
    expect(only(result, 'M062').map((d) => d.message)).toEqual([
        expect.stringContaining("'x.count == x.count' is always true"),
        expect.stringContaining("'!ready' is always false"),
    ]);
});

test('uses the same aggregate field in a requirement and its called function', async () => {
    const result = await checkSales(`
      id StockId: UUID
      error Insufficient
      aggregate Stock {
        id: StockId
        units: Int
        command dispatch()
          requires enough { available(this) && units > 0 } else Insufficient
          changes units
      }
      function available(stock: Stock): Bool { stock.units >= 2 }
    `);
    expect(codes(result)).toEqual([]);
    expect(only(result, 'M062').map((d) => d.message)).toEqual([expect.stringContaining("'units > 0' is always true")]);
});

test('reports unsatisfiable constraints on primitives, IDs, values, entities, aggregates, states and kinds', async () => {
    const result = await checkSales(`
      primitive Reversed: Int { value in 10..1 }
      id BrokenId: Int { invariant lower { value > 0 } invariant upper { value <= 0 } }
      primitive Positive: Int { value > 0 }
      value Broken { n: Positive invariant bound { n <= 0 } }
      value CanBeAbsent { n: Positive? invariant bound { n == null } }
      value DecimalRange { n: Decimal invariant range { n > 1 && n < 2 } }
      id ChildId: UUID
      entity Child { id: ChildId n: Int invariant one { n == 1 } invariant two { n == 2 } }
      id OrderId: UUID
      aggregate Order {
        id: OrderId n: Int owns child: Child
        invariant lower { n >= 1 }
        state Open { invariant upper { n < 1 } }
      }
      id BasketId: UUID
      aggregate Basket {
        id: BasketId n: Int
        invariant impossible { n != n }
      }
      id PayId: UUID
      aggregate Pay {
        id: PayId n: Int
        invariant lower { n >= 1 }
        kind Retail { invariant upper { n < 1 } }
      }
    `);
    expect(only(result, 'M061').map((d) => d.message)).toEqual(
        ['Reversed', 'BrokenId', 'Broken', 'Child', 'Order.Open', 'Basket', 'Pay.Retail'].map((name) => expect.stringContaining(`'${name}' admit no value`)),
    );
    expect(only(result, 'M062')).toEqual([]);
    expect(only(result, 'M061')[2]?.message).toContain("constraint 'value > 0' of 'Positive'");
});

test('uses surrounding invariants and the constraints of a field type', async () => {
    const result = await checkSales(`
      primitive Positive: Int { value > 0 }
      id OrderId: UUID
      aggregate Order {
        id: OrderId n: Int
        invariant lower { n >= 2 }
        state Open { invariant weaker { n >= 1 } }
      }
      function testIt(n: Positive): Bool { n >= 1 }
      function optional(n: Positive?): Bool { n > 0 ? true : false }
    `);
    const messages = only(result, 'M062').map((d) => d.message);
    expect(messages).toEqual([expect.stringContaining("Enclosing invariant 'n >= 2'"), expect.stringContaining("Constraint 'value > 0' of 'Positive'")]);
});

test('uses enum values and match cases, including bindings, without reporting unreachable cases', async () => {
    const result = await checkSales(`
      enum Color { Red Green Blue }
      primitive Positive: Int { value > 0 }
      union Item { InStock { n: Positive } Sold }
      function covered(c: Color): Bool { c == Color.Red || c == Color.Green || c == Color.Blue }
      function matchColor(c: Color): Int {
        match (c) {
          Red => c == Color.Red ? 1 : 2,
          Green | Blue => c == Color.Red ? 1 : 2
        }
      }
      function onlyRed(c: Color): Int {
        c == Color.Red ? match (c) { Red => 1, Green => c == Color.Red ? 1 : 2, Blue => 3 } : 4
      }
      function itemCount(item: Item, n: Int): Int {
        match (item) { InStock { n } => n > 0 ? 1 : 2, Sold => n }
      }
      function byTag(item: Item): Int {
        match (item) { InStock => item.kind == Item.InStock ? 1 : 2, Sold => 3 }
      }
    `);
    expect(codes(result)).toEqual([]);
    expect(only(result, 'M062').map((d) => d.message)).toEqual([
        expect.stringContaining('always true'),
        expect.stringContaining("'Red' case"),
        expect.stringContaining("'Green | Blue' case"),
        expect.stringContaining("Constraint 'value > 0' of 'Positive'"),
        expect.stringContaining("'InStock' case"),
    ]);
});

test('checks the invariants of each valid state and kind together', async () => {
    const result = await checkSales(`
      id MeterId: UUID
      aggregate Meter {
        id: MeterId reading: Int
        state Running { invariant positive { reading > 0 } }
        state Idle
        kind Gas {
          invariant limited { reading <= 0 }
          create command openGas(id: MeterId, reading: Int) {
            outcome opened: -> Running changes id = id, reading = reading
          }
        }
        kind Water {
          invariant nonnegative { reading >= 0 }
          create command openWater(id: MeterId, reading: Int) {
            outcome opened: -> Idle changes id = id, reading = reading
          }
        }
      }
      function read(m: Meter): Int {
        match (m) { Running { reading } => reading > 0 ? 1 : 2, Idle => m.reading }
      }
    `);
    expect(codes(result)).toEqual(['M061']);
    expect(only(result, 'M061')[0]?.message).toContain("'Meter.Gas in state Running' admit no value");
    expect(only(result, 'M062')[0]?.message).toContain("invariant 'positive' of state 'Running'");
});

test('resolves unused parameters and opaque operations by lexical binding', async () => {
    const result = await checkSales(`
      union Item { One { n: Int } Two }
      function unused(xs: Int[0..*], n: Int, alsoUnused: String): Bool { xs.every(n => n > 0) }
      function unusedMatch(item: Item, n: Int): Int { match (item) { One { n } => n, Two => 0 } }
      function shadowed(xs: Int[0..*], n: Int): Bool { n > 2 && xs.every(n => n <= 2) }
      function opaque(xs: Int[0..*]): Bool { xs.every(n => n > 0) || !xs.every(n => n > 0) }
      function nested(xs: Int[0..*], n: Int): Bool {
        xs.every(x => x > n) || !xs.every(n => n > 0)
      }
    `);
    expect(codes(result)).toEqual([]);
    expect(only(result, 'M063').map((d) => d.message)).toEqual([
        "Function 'unused' never reads parameter 'n'.",
        "Function 'unused' never reads parameter 'alsoUnused'.",
        "Function 'unusedMatch' never reads parameter 'n'.",
    ]);
    expect(only(result, 'M062')).toHaveLength(1);
});

test('reports a repeated read through the same receiver and separates two receivers', async () => {
    const result = await checkSales(`
      value Counter { count: Int }
      function same(c: Counter): Bool { c.count == c.count }
      function different(a: Counter, b: Counter): Bool { a.count == b.count }
    `);
    expect(codes(result)).toEqual([]);
    expect(only(result, 'M062').map((d) => d.message)).toEqual(["Condition 'c.count == c.count' is always true here. Both operands are 'c.count'."]);
});

test('stops at a deterministic work and call depth budget', async () => {
    const choices = Array.from({ length: 16 }, (_, i) => [`p${i}`, `q${i}`]);
    const params = [...choices.flat().map((name) => `${name}: Bool`), 'x: Int'].join(', ');
    // Proving the final contradiction would require exploring the preceding independent alternatives.
    const expression = [...choices.map(([p, q]) => `(${p} || ${q})`), 'x > 0', 'x <= 0'].join(' && ');
    const files = {
        'big.dt': `context Large { function analyze(${params}): Bool { ${expression} } }`,
        'small.dt': 'context Small { function decide(x: Int): Bool { x >= 0 || x < 0 } }',
        'depth.dt': `context Depth {
          function f0(x: Int): Bool { x > 0 }
          ${Array.from({ length: 8 }, (_, i) => `function f${i + 1}(x: Int): Bool { f${i}(x) }`).join('\n')}
          function decide(x: Int): Bool { f8(x) && x > 0 }
        }`,
    };
    const a = await check(files);
    const b = await check(Object.fromEntries(Object.entries(files).reverse()));
    expect(codes(a)).toEqual([]);
    expect(a.diagnostics).toEqual(b.diagnostics);
    expect(only(a, 'M062').map((d) => d.file)).toEqual(['small.dt']);
});

test('constant findings agree with brute force over bounded Int, optional Int and Bool assignments', async () => {
    type Sample = { x: number; y?: number; p: boolean };
    type Node = { source: string; run: (sample: Sample) => boolean } | { and: boolean; a: Node; b: Node };
    const atom: fc.Arbitrary<Node> = fc.oneof(
        fc.constant({ source: 'p', run: ({ p }: Sample) => p }),
        fc.constant({ source: 'y != 1', run: ({ y }: Sample) => y !== 1 }),
        fc.tuple(fc.integer({ min: -3, max: 3 }), fc.integer({ min: -2, max: 2 })).map(([bound, shift]) => ({
            source: `x + ${shift} > ${bound}`,
            run: ({ x }: Sample) => x + shift > bound,
        })),
        fc.integer({ min: -3, max: 3 }).map((n) => ({ source: `(y ?? 0) == ${n}`, run: ({ y }: Sample) => (y ?? 0) === n })),
    );
    const expression = (depth: number): fc.Arbitrary<Node> =>
        !depth ? atom : fc.oneof(atom, fc.record({ a: expression(depth - 1), b: expression(depth - 1), and: fc.boolean() }));
    const inputs: Sample[] = [];
    for (let x = -6; x <= 6; x++) for (const y of [undefined, -3, -2, -1, 0, 1, 2, 3]) for (const p of [true, false]) inputs.push({ x, y, p });

    interface Observed {
        source: string;
        offset: number;
        truths: Set<boolean>;
    }
    const render = (node: Node, offset: number, seen: Observed[]) => {
        function build(n: Node, start: number): { source: string; run: (input: Sample) => boolean } {
            const truths = new Set<boolean>();
            const add = (source: string, run: (input: Sample) => boolean) => {
                seen.push({ source, offset: start, truths });
                return {
                    source,
                    run: (input: Sample) => {
                        const result = run(input);
                        truths.add(result);
                        return result;
                    },
                };
            };
            if ('source' in n) return add(n.source, n.run);
            const op = n.and ? ' && ' : ' || ';
            const a = build(n.a, start + 1);
            const b = build(n.b, start + 1 + a.source.length + op.length);
            return add(`(${a.source}${op}${b.source})`, (input) => (n.and ? a.run(input) && b.run(input) : a.run(input) || b.run(input)));
        }
        return build(node, offset);
    };
    let proved = 0;
    await fc.assert(
        fc.asyncProperty(fc.array(expression(3), { minLength: 40, maxLength: 40 }), async (samples) => {
            const observations: Observed[][] = [];
            const lines = samples.map((node, i) => {
                const prefix = `function f${i}(x: Int, y: Int?, p: Bool): Bool { `;
                const seen: Observed[] = [];
                observations.push(seen);
                const { source, run } = render(node, prefix.length + 1, seen);
                for (const input of inputs) run(input);
                return `${prefix}${source} }`;
            });
            const result = await checkSales(lines.join('\n'));
            expect(codes(result)).toEqual([]);
            for (const diagnostic of only(result, 'M062')) {
                const { column, line } = diagnostic.start;
                const claim = observations[line - 2]!.filter(({ source, offset }) => {
                    if (column < offset || column >= offset + source.length) return false;
                    return [source, source.slice(1, -1)].some((text) => {
                        const abbreviated = text.length <= 100 ? text : `${text.slice(0, 97)}…`;
                        return diagnostic.message.startsWith(`Condition '${abbreviated}' is always`);
                    });
                });
                expect(claim).toHaveLength(1);
                expect([...claim[0]!.truths]).toEqual([diagnostic.message.includes(' is always true')]);
                proved++;
            }
        }),
        { seed: 8613, numRuns: 8, endOnFailure: true },
    );
    expect(proved).toBeGreaterThan(30);
});
