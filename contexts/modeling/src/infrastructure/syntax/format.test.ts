import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { LINE_WIDTH, FormatError, displayWidth, formatDomain } from './format.js';
import { check, exampleSources } from '../../test-helpers.js';

const ROOT = path.join(import.meta.dir, '..', '..', '..', '..', '..');
const guide = await readFile(path.join(ROOT, 'docs', 'guide.md'), 'utf8');

/** The `dt` blocks of the guide, by the file name in their first line. */
const guideFiles = (): Record<string, string> =>
    Object.fromEntries([...guide.matchAll(/^```dt\n([\s\S]*?)^```/gm)].map((m) => [/^\/\/ (\S+\.dt)\n/.exec(m[1])![1], m[1]]));

const shopFiles = async (): Promise<Record<string, string>> =>
    Object.fromEntries((await exampleSources()).filter((s) => s.path.endsWith('.dt')).map((s) => [s.path, s.text]));

/** The Typed Model without the source locations, which formatting moves. */
async function modelOf(files: Record<string, string>): Promise<unknown> {
    const a = await check(files);
    expect(a.syntaxOk).toBe(true);
    const strip = (v: unknown): unknown =>
        Array.isArray(v)
            ? v.map(strip)
            : v && typeof v === 'object'
              ? Object.fromEntries(
                    Object.entries(v)
                        .filter(([k]) => k !== 'location')
                        .map(([k, x]) => [k, strip(x)]),
                )
              : v;
    return strip(a.model);
}

const mapValues = (files: Record<string, string>, f: (text: string) => string) => Object.fromEntries(Object.entries(files).map(([k, v]) => [k, f(v)]));

const operand = (name: string) => name.repeat(50);
const [a, b, c] = ['a', 'b', 'c'].map(operand);

function expectExpression(input: string, expected: string): void {
    const source = `context A { function test(): Bool { ${input} } }`;
    const formatted = formatDomain(source);
    expect(formatted).toBe(`context A {\n  function test(): Bool {\n${expected}\n  }\n}\n`);
    expect(formatDomain(formatted)).toBe(formatted);
    for (const line of formatted.split('\n')) expect(displayWidth(line)).toBeLessThanOrEqual(LINE_WIDTH);
    if (!input.includes('//') && !input.includes('/*')) expect(formatDomain(scramble(source))).toBe(formatted);
}

/**
 * The same file with other whitespace: line breaks where there were spaces (but not next to a comment, whose line
 * decides where it stays), other indentation, several spaces. The number of line breaks of a gap is kept when it has
 * any, so blank lines stay where they were.
 */
function scramble(text: string): string {
    let n = 0;
    return text.replace(
        /("(?:\\.|[^"\\])*"|\/\*[\s\S]*?\*\/|\/\/[^\n]*)|([ \t]*\n[\s]*|[ \t]+)/g,
        (all, kept: string | undefined, ws: string | undefined, offset: number) => {
            if (kept || !ws) return all;
            n++;
            const newlines = ws.split('\n').length - 1;
            if (newlines) return '\n'.repeat(newlines) + ' '.repeat(n % 7);
            const nearComment = /^\s*\/[/*]/.test(text.slice(offset + ws.length)) || text.slice(0, offset).endsWith('*/');
            return !nearComment && n % 3 === 0 ? `\n${' '.repeat(n % 5)}` : ' '.repeat(1 + (n % 3));
        },
    );
}

describe('formatDomain', () => {
    test.each([
        ['address ?. city??""', 'address?.city ?? ""'],
        ['a\n ?.\n b ?. c', 'a?.b?.c'],
        ['a ?. contains (b ?. c)', 'a?.contains(b?.c)'],
        ['a ?. b?c.d:e ?. f', 'a?.b ? c.d : e?.f'],
        ['test?1.5:a.b', 'test ? 1.5 : a.b'],
        ['(test?a:b) ?. c', '(test ? a : b)?.c'],
    ])('formats %j as %j', (input, expected) => {
        const formatted = formatDomain(`context A { function test(): Bool { ${input} } }`);
        expect(formatted).toBe(`context A {\n  function test(): Bool { ${expected} }\n}\n`);
        expect(formatDomain(formatted)).toBe(formatted);
    });

    test('keeps comments on either side of optional access', () => {
        const input = `context A {
  function test(): Bool {
    a /* receiver */ ?. /* member */ b ?. // continuation
      c
  }
}
`;
        const formatted = formatDomain(input);
        expect(formatted).toContain('a /* receiver */?. /* member */b?. // continuation\n        c');
        expect(formatDomain(formatted)).toBe(formatted);
    });

    test('lays out mutation claims on their own line and keeps nested matches indented', () => {
        const input = `context Murmur { enum Pitch { Low High } function carries(p: Pitch): Bool {
          match(p) { @equivalentMutation ("Outer gate") Low => match(p) { @equivalentMutation("Inner gate") Low => true, High => false }, High => true }
        } }`;
        const formatted = formatDomain(input);
        expect(formatted).toBe(`context Murmur {
  enum Pitch { Low High }
  function carries(p: Pitch): Bool {
    match (p) {
      @equivalentMutation("Outer gate")
      Low => match (p) {
        @equivalentMutation("Inner gate")
        Low => true,
        High => false
      },
      High => true
    }
  }
}
`);
        expect(formatDomain(formatted)).toBe(formatted);
    });

    test('wraps a long policy declaration at the when clause', () => {
        const name = `Cancel${'Pending'.repeat(12)}Shipment`;
        const formatted = formatDomain(`context Dispatch { policy ${name} when Ordering.OrderCancelled -> Shipment.cancel }`);
        expect(formatted).toBe(`context Dispatch {
  policy ${name}
    when Ordering.OrderCancelled -> Shipment.cancel
}
`);
        expect(formatDomain(formatted)).toBe(formatted);
    });

    test('keeps spaces around conditional operators in every expression context', () => {
        const input = `context T {
  id ItemId: UUID
  error Bad
  function choose(flag: Bool): String { flag?"a":flag?"b":"c" }
  aggregate Item {
    id: ItemId
    x: String
    invariant valid { true?x=="a":x=="b" }
    command change(flag: Bool) {
      requires allowed { flag?x=="a":x=="b" } else Bad
      outcome changed: Ready -> Ready
        changes x=flag?"a":"b"
        ensures { flag?after.x=="a":after.x=="b" }
    }
    state Ready
  }
}
`;
        const once = formatDomain(input);
        expect(once).toContain('flag ? "a" : flag ? "b" : "c"');
        expect(once).toContain('true ? x == "a" : x == "b"');
        expect(once).toContain('flag ? x == "a" : x == "b"');
        expect(once).toContain('x = flag ? "a" : "b"');
        expect(once).toContain('flag ? after.x == "a" : after.x == "b"');
        expect(formatDomain(once)).toBe(once);
    });

    test('wraps every operand of a long boolean chain and only the nested chains that still overflow', () => {
        expectExpression(
            `${a} && ${b} && ${c} || ${a} && ${b} || false`,
            `    ${a}
        && ${b}
        && ${c}
      || ${a} && ${b}
      || false`,
        );
        expectExpression(
            `!(${a} && ${b} && ${c})`,
            `    !(
      ${a}
        && ${b}
        && ${c}
    )`,
        );
    });

    test('wraps a conditional and keeps a chain of else branches at one indentation', () => {
        expectExpression(
            `${a} ? ${b} : ${c}`,
            `    ${a}
      ? ${b}
      : ${c}`,
        );
        expectExpression(
            `${a} ? ${b} : ${c} ? ${a} : ${b} ? ${c} : ${a}`,
            `    ${a}
      ? ${b}
      : ${c}
      ? ${a}
      : ${b}
      ? ${c}
      : ${a}`,
        );
    });

    test('indents a broken condition in an else chain from its colon line', () => {
        expectExpression(
            `true ? false : ${a} && ${b} && ${c} ? true : false`,
            `    true
      ? false
      : ${a}
        && ${b}
        && ${c}
      ? true
      : false`,
        );
        expectExpression(
            `true ? false : (${a} && ${b} && ${c}) ? true : false`,
            `    true
      ? false
      : (
        ${a}
          && ${b}
          && ${c}
      )
      ? true
      : false`,
        );
    });

    test('wraps matches by arm and indents long results, including annotated arms', () => {
        expectExpression(
            `match(x) { A => ${a}, B => ${b}, C => ${c} }`,
            `    match (x) {
      A => ${a},
      B => ${b},
      C => ${c}
    }`,
        );
        for (const claim of ['', '@equivalentMutation("Keep this reason")']) {
            expectExpression(
                `match(x) { ${claim} A => ${a} && ${b} && ${c}, B => true }`,
                `    match (x) {
${claim ? `      ${claim}\n` : ''}      A =>
        ${a}
          && ${b}
          && ${c},
      B => true
    }`,
            );
        }
    });

    test('wraps predicates inside calls and lists, separating arguments when more room is needed', () => {
        expectExpression(
            `all(items, item => ${a} && ${b} && ${c})`,
            `    all(items, item => ${a}
      && ${b}
      && ${c})`,
        );
        expectExpression(
            `all(${a}.items, item => ${a} && ${b} && ${c})`,
            `    all(
      ${a}.items,
      item => ${a}
        && ${b}
        && ${c}
    )`,
        );
        expectExpression(
            `[${a}, ${b}, ...${c}]`,
            `    [
      ${a},
      ${b},
      ... ${c}
    ]`,
        );
    });

    test('uses display columns at the expression limit and keeps long literals whole', () => {
        const literal = `"${'あ'.repeat(52)}"`;
        const exact = `x == ${literal} && y`;
        expect(displayWidth(`    ${exact}`)).toBe(LINE_WIDTH);
        expectExpression(exact, `    ${exact}`);
        expectExpression(`${exact}y`, `    x == ${literal}\n      && yy`);
        const wide = `"${'あ'.repeat(80)}"`;
        const formatted = formatDomain(`context A { function test(): String { ${wide} } }`);
        expect(formatted).toContain(`\n    ${wide}\n`);
        expect(formatDomain(formatted)).toBe(formatted);
    });

    test('keeps inline, trailing and standalone comments inside a broken expression', () => {
        expectExpression(
            `${a} /* inline */ && ${b} // trailing
            &&
            // next operand
            ${c}`,
            `    ${a} /* inline */
      && ${b} // trailing
      &&
          // next operand
          ${c}`,
        );
    });

    test('wraps long expressions at declaration sites, including rule clauses and command contracts', async () => {
        const condition = `${a} && ${b} && ${c}`;
        const input = `context A {
  primitive Restricted: Int { ${condition} }
  id SampleId: UUID
  error Bad
  aggregate Sample {
    id: SampleId
    flag: Bool
    invariant valid { ${condition} }
    state Ready
    command update() {
      requires allowed { ${condition} } else Bad
      outcome changed: Ready -> Ready
        select { ${condition} }
        changes flag = ${condition}
        ensures { ${condition} }
    }
    command touch() ensures { ${condition} }
  }
  rule Guard "Guard" {
    for left: Sample, right: Sample
    never ${condition}
    allow left.touch while ${condition}
  }
}
`;
        const formatted = formatDomain(input);
        expect(formatted).toContain(`        select {\n          ${a}\n            && ${b}\n            && ${c}\n        }`);
        expect(formatted).toContain(`        changes flag = ${a}\n          && ${b}\n          && ${c}`);
        expect(formatted).toContain(`    allow left.touch while ${a}\n      && ${b}\n      && ${c}`);
        expect(formatted.match(new RegExp(`^ +&& ${b}$`, 'gm'))).toHaveLength(9);
        expect(formatted.match(new RegExp(`^ +&& ${c}$`, 'gm'))).toHaveLength(9);
        expect(formatDomain(formatted)).toBe(formatted);
        expect(await modelOf({ 'a.dt': formatted })).toEqual(await modelOf({ 'a.dt': input }));
    });

    test('the guide examples and examples/shop are formatted', async () => {
        for (const [name, text] of Object.entries({ ...guideFiles(), ...(await shopFiles()) })) {
            expect(`${name}\n${formatDomain(text)}`).toBe(`${name}\n${text}`);
        }
    });

    test('formatting other whitespace gives the canonical file back, with the same Typed Model', async () => {
        for (const files of [guideFiles(), await shopFiles()]) {
            const scrambled = mapValues(files, scramble);
            expect(scrambled).not.toEqual(files);
            const formatted = mapValues(scrambled, formatDomain);
            expect(formatted).toEqual(files);
            expect(await modelOf(scrambled)).toEqual(await modelOf(formatted));
        }
    });

    test('is idempotent', async () => {
        for (const text of Object.values({ ...guideFiles(), ...(await shopFiles()) })) {
            const once = formatDomain(scramble(text));
            expect(formatDomain(once)).toBe(once);
        }
    });

    test('normalizes [0..1], [1..1], enum and transition commas without changing the model', async () => {
        const input = `context Sales {
  id OrderId: UUID
  enum Kind { A, B "b", C }
  aggregate Order {
    id: OrderId[1..1]
    note: String[0..1]
    tags: String[0..*]
    state Draft { memo: String[0..1] }
    state Placed { memo: String? }
    command touch() Draft -> Draft, Placed -> Placed emits Touched[1..1]
  }
  event Touched { orderId: OrderId }
}
`;
        const out = formatDomain(input);
        expect(out).toBe(`context Sales {
  id OrderId: UUID
  enum Kind { A B "b" C }
  aggregate Order {
    id: OrderId
    note: String?
    tags: String[0..*]
    state Draft {
      memo: String?
    }
    state Placed {
      memo: String?
    }
    command touch()
      Draft -> Draft
      Placed -> Placed
      emits Touched
  }
  event Touched {
    orderId: OrderId
  }
}
`);
        expect((await check({ 'a.dt': input })).diagnostics).toEqual([]);
        expect(await modelOf({ 'a.dt': input })).toEqual(await modelOf({ 'a.dt': out }));
    });

    test('keeps comments in place: on the line of a token, or on lines of their own', () => {
        const input = `// header

/* block
   comment */
context Sales { // trailing the brace
  /// A description.
  id OrderId: UUID /* inline */ // trailing
  // own line

  // after blank lines (kept as one)
  enum Kind { A /* a */ B }
  aggregate Order {
    id: OrderId
    invariant ok { 1 < /* one */ 2 &&
      // explained
      2 < 3 }
    command go(
      // the order
      x: Int) emits E
    // at the end
  }
  event E { orderId: OrderId }
}
// trailer
`;
        const out = formatDomain(input);
        expect(out).toBe(`// header

/* block
   comment */
context Sales { // trailing the brace
  /// A description.
  id OrderId: UUID /* inline */ // trailing
  // own line

  // after blank lines (kept as one)
  enum Kind {
    A /* a */
    B
  }
  aggregate Order {
    id: OrderId
    invariant ok {
      1 < /* one */ 2 &&
          // explained
          2 < 3
    }
    command go(
        // the order
        x: Int)
      emits E
    // at the end
  }
  event E {
    orderId: OrderId
  }
}
// trailer
`);
        expect(formatDomain(out)).toBe(out);
        expect(formatDomain('context A { // nothing yet\n}')).toBe('context A { // nothing yet\n}\n');
        expect(formatDomain('context A {\n// nothing yet\n}')).toBe('context A {\n  // nothing yet\n}\n');
    });

    test('a short command stays on one line; long lines and expression bodies are broken at clauses and braces', () => {
        const long = 'x'.repeat(100);
        const out = formatDomain(`context S {
  id AId: UUID
  aggregate A {
    id: AId
    n: Int
    state On
    command a()
      On -> On
    command b(${long}: Int) On -> On
    invariant c { n > 0 && n < 1000000000 && n != 5 && n != 7 && n != 11 && n != 13 && n != 17 && n != 19 && n != 23 && n != 29 && n != 31 }
  }
}
`);
        expect(out).toBe(`context S {
  id AId: UUID
  aggregate A {
    id: AId
    n: Int
    state On
    command a() On -> On
    command b(${long}: Int)
      On -> On
    invariant c {
      n > 0
        && n < 1000000000
        && n != 5
        && n != 7
        && n != 11
        && n != 13
        && n != 17
        && n != 19
        && n != 23
        && n != 29
        && n != 31
    }
  }
}
`);
    });

    test('leaves string contents and regular expressions untouched; Japanese text counts double for the width', () => {
        const text = `context S {
  primitive P: String { value.matches("^ a  b\\\\d{2}$") }
}
`;
        expect(formatDomain(text)).toBe(text);
        const label = 'あ'.repeat(50);
        expect(formatDomain(`context S { enum E "${label}" { A "${label}" } }`)).toBe(`context S {\n  enum E "${label}" {\n    A "${label}"\n  }\n}\n`);
    });

    test('refuses a file with syntax errors', () => {
        expect(() => formatDomain('context S { id X UUID }')).toThrow(FormatError);
    });
});

test('formats grouped match cases and keeps comments between alternatives', () => {
    const input = `context Review {
  enum Action { Approve Revise Withdraw Resume }
  function blocked(a: Action): Bool {
    match(a){Withdraw/* closed */|Resume=>false,Approve| // continue
    Revise=>true}
  }
}`;
    const formatted = formatDomain(input);
    expect(formatted).toContain('match (a) { Withdraw /* closed */ | Resume => false, Approve | // continue');
    expect(formatted).toContain('Revise => true }');
    expect(formatDomain(formatted)).toBe(formatted);
});
