import { expect, test } from 'bun:test';
import { analyzeDomain } from '../../application/analyze.js';
import { formatDomain, FormatError } from './format.js';

const source = (body: string) => `context C { function decide(a: Bool, b: Bool): Int { ${body} } }`;
const check = (body: string) => analyzeDomain([{ path: 'priority.dt', text: source(body) }]);

test.each([
    ['first { a => 1 }', "needs a final 'else' branch"],
    ['first { a => 1, else => 2, b => 3 }', "the 'else' branch of 'first' must be last"],
    ['first { a => 1, else => 2, else => 3 }', "can have only one 'else' branch"],
    ['first { else => 2 }', "needs at least one condition before 'else'"],
    ['first { a => 1 b => 2, else => 3 }', "expected a comma between branches of 'first'"],
    ['first { a => 1 else => 2 }', "expected a comma between branches of 'first'"],
    ['first { a => 1 -2 => 2, else => 3 }', "expected a comma between branches of 'first'"],
])('reports structural errors for %s', async (body, message) => {
    const result = await check(body);
    expect(result.syntaxOk).toBe(false);
    expect(result.diagnostics.filter(({ code }) => code === 'SYNTAX').some((d) => d.message.toLowerCase().includes(message))).toBe(true);
    expect(() => formatDomain(source(body))).toThrow(FormatError);
});

test.each([
    ['first { 1 => 1, else => 2 }', "The condition of 'first' must be Bool"],
    ['first { @equivalentMutation("the caller checks this") a => 1, else => 2 }', "@equivalentMutation is not allowed on a branch of 'first'"],
    ['first { a => 1, @equivalentMutation("the caller checks this") else => 2 }', "@equivalentMutation is not allowed on a branch of 'first'"],
])('rejects %s with an expression diagnostic', async (body, message) => {
    const result = await check(body);
    expect(result.syntaxOk).toBe(true);
    expect(result.diagnostics).toEqual([expect.objectContaining({ code: 'M009', severity: 'error', message: expect.stringContaining(message) })]);
});

test('warns only about repeated conditions, literal false, and branches after literal true', async () => {
    const result = await check(`first {
      false => 0,
      a && b => 1,
      a => 2,
      (a /* repeated */ && b) => 3,
      (true) => 4,
      b => 5,
      else => 6,
    }`);
    expect(result.diagnostics.map(({ severity, start, message }) => [severity, start.line, message])).toEqual([
        ['warning', 2, "This branch of 'first' is unreachable because its condition is the literal 'false'."],
        ['warning', 5, "This branch of 'first' is unreachable because its condition repeats an earlier one."],
        ['warning', 7, "This branch of 'first' is unreachable because an earlier condition is the literal 'true'."],
        ['warning', 8, "This branch of 'first' is unreachable because an earlier condition is the literal 'true'."],
    ]);
});

test('warns once per ternary else chain, including a chain written inside a first branch', async () => {
    const codes = async (expr: string) => (await check(expr)).diagnostics.map((d) => d.code).sort();
    expect(await codes('a ? 1 : b ? 2 : a ? 3 : 4')).toEqual(['M009', 'M062']);
    expect(await codes('first { a => b ? 1 : 2, else => 3 }')).toEqual([]);
    expect(await codes('first { a => b ? 1 : a ? 2 : 3, else => 4 }')).toEqual(['M009', 'M062']);
});

test('first stays a field, parameter, command, function and enum value name', async () => {
    const text = `context Review {
      enum Priority { first Second }
      id TaskId: UUID
      aggregate Task {
        id: TaskId
        first: Bool
        state Ready
        initial Ready
        command first() Ready -> Ready
      }
      function first(priority: Priority): Bool { priority == Priority.first }
      function isFirst(task: Task, first: Bool): Bool {
        first(first { task.first && first => Priority.first, else => Priority.Second })
      }
    }`;
    for (const model of [text, formatDomain(text)]) {
        const analysis = await analyzeDomain([{ path: 'review.dt', text: model }]);
        expect(analysis.syntaxOk).toBe(true);
        expect(analysis.diagnostics).toEqual([]);
    }
});

test('formats short and long first branches and keeps their comments and spelling', () => {
    const long = 'a'.repeat(113);
    const input = `context C {
      function decide(a: Bool, b: Bool): Int { first { a => b ? 1 : 2, // trailing
        // leading
        ${long} && b => 3,
        else => first { b => 4, else => 5, }
      } }
    }`;
    const formatted = formatDomain(input);
    expect(formatted).toBe(`context C {
  function decide(a: Bool, b: Bool): Int {
    first {
      a => b ? 1 : 2, // trailing
      // leading
      ${long}
        && b => 3,
      else => first {
        b => 4,
        else => 5,
      }
    }
  }
}
`);
    expect(formatDomain(formatted)).toBe(formatted);
});

test('indents a long branch result on its own line and wraps it as an expression', () => {
    const long = 'n'.repeat(105);
    const formatted = formatDomain(`context C { function stops(a: Bool, b: Bool): Bool { first { a && b => ${long} && ${long}, else => false } } }`);
    expect(formatted).toContain(`      a && b =>\n        ${long}\n          && ${long},\n      else => false`);
    expect(formatDomain(formatted)).toBe(formatted);
});

test('indents a result that still does not fit after its condition wraps', () => {
    const condition = 'a'.repeat(113);
    const result = 'n'.repeat(108);
    const formatted = formatDomain(source(`first { ${condition} && b => ${result}, else => 0 }`));
    expect(formatted).toContain(`      ${condition}\n        && b =>\n        ${result},\n      else => 0`);
    expect(formatDomain(formatted)).toBe(formatted);
});

const longOperand = 'condition'.repeat(7);
const firstWithLongCondition = `first { ${longOperand} && ${longOperand} => 3, else => 0 }`;
test.each([
    ['a call argument', `pick(1, ${firstWithLongCondition})`],
    ['a long conditional', `${longOperand} && ${longOperand} ? ${firstWithLongCondition} : 2`],
])('formats first inside %s idempotently', (_placement, body) => {
    const formatted = formatDomain(source(body));
    expect(formatted).toContain(`&& ${longOperand} => 3,`);
    expect(formatDomain(formatted)).toBe(formatted);
});
