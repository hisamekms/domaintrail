import { expect, setDefaultTimeout, test } from 'bun:test';
import { analyze } from '../application/analyze.js';
import { applyMutation, findMutations } from './mutations.js';

// Each fixture reanalyzes the workspace for every mutant, which takes longer on a loaded CI runner.
setDefaultTimeout(30_000);

async function changesFor(text: string, only: string) {
    const sources = [
        { path: 'veil.dt', text },
        { path: 'elsewhere.dt', text: 'context Elsewhere {}' },
    ];
    const analysis = await analyze(sources);
    expect(analysis.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const { mutations } = findMutations(analysis.sourceModel!, analysis.expressionFacts, new Set([only]));
    const changes = mutations.map((mutation) => ({ mutation, ...applyMutation(sources, mutation) }));
    expect(new Set(changes.map(({ changed }) => changed.text)).size).toBe(changes.length);
    for (const change of changes) {
        expect(change.sources[1]).toBe(sources[1]);
        expect((await analyze(change.sources)).diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    }
    return changes;
}

test.each([
    [
        'a && b && c',
        [
            ['&& operand', 'a', '(true)'],
            ['&& operand', 'b', '(true)'],
            ['&& operand', 'c', '(true)'],
        ],
    ],
    [
        '((a && (b && c)) && (true)) && (d || false || a)',
        [
            ['&& operand', 'a', '(true)'],
            ['&& operand', 'b', '(true)'],
            ['&& operand', 'c', '(true)'],
            ['&& operand', '(d || false || a)', '(true)'],
            ['|| operand', 'd', '(false)'],
            ['|| operand', 'a', '(false)'],
        ],
    ],
    [
        'a || b && c || d',
        [
            ['|| operand', 'a', '(false)'],
            ['|| operand', 'b && c', '(false)'],
            ['&& operand', 'b', '(true)'],
            ['&& operand', 'c', '(true)'],
            ['|| operand', 'd', '(false)'],
        ],
    ],
    [
        'a && false || (true || b)',
        [
            ['|| operand', 'a && false', '(false)'],
            ['&& operand', 'a', '(true)'],
            ['&& operand', 'false', '(true)'],
            ['|| operand', 'true', '(false)'],
            ['|| operand', 'b', '(false)'],
        ],
    ],
])('mutates the written operands of %s in a ternary condition', async (condition, expected) => {
    const text = `context Veil {
  function other(a: Bool, b: Bool): Bool { a && b }
  function weight(a: Bool, b: Bool, c: Bool, d: Bool): Int { ${condition} ? 7 : 9 }
}`;
    const changes = await changesFor(text, 'Veil.weight');
    expect(changes.map(({ mutation, before, after }) => [mutation.kind, before, after])).toEqual(expected);
    for (const { changed, mutation, before, after } of changes) {
        expect(mutation.site.start.line).toBe(3);
        const offset = text.indexOf('  function weight') + mutation.site.start.column - 1;
        expect(changed.text).toBe(text.slice(0, offset) + after + text.slice(offset + before.length));
    }
});

test('finds conditions in ternary branches, negations, calls and lambdas', async () => {
    const text = `context Veil {
  function rank(flag: Bool): Int { flag ? 7 : 9 }
  function weight(flag: Bool, n: Int, ns: Int[0..*]): Int {
    rank(!(flag && ns.every(item => n > item || item == 0)))
      + (flag ? (n == 3 ? 1 : 2) : (true ? 6 : 0))
  }
}`;
    const changes = await changesFor(text, 'Veil.weight');
    expect(changes.map(({ mutation, before, after }) => [mutation.kind, before, after])).toEqual([
        ['&& operand', 'flag', '(true)'],
        ['&& operand', 'ns.every(item => n > item || item == 0)', '(true)'],
        ['|| operand', 'n > item', '(false)'],
        ['comparison boundary', '>', '>='],
        ['|| operand', 'item == 0', '(false)'],
        ['ternary condition', 'flag', '(true)'],
        ['ternary condition', 'flag', '(false)'],
        ['ternary condition', 'n == 3', '(true)'],
        ['ternary condition', 'n == 3', '(false)'],
        ['ternary condition', 'true', '(false)'],
    ]);
});

test('mutates conditions around null branches without negating an optional match arm', async () => {
    const changes = await changesFor(
        `context Veil {
          enum Shade { Pale Deep Dull }
          function weight(a: Bool, b: Bool, shade: Shade): Bool? {
            first {
              a => null,
              else => match (shade) { Pale | Dull => null, Deep => b ? true : null }
            }
          }
        }`,
        'Veil.weight',
    );
    expect(changes.map(({ mutation, before, after }) => [mutation.kind, before, after])).toEqual([
        ['first condition', 'a', '(true)'],
        ['first condition', 'a', '(false)'],
        ['ternary condition', 'b', '(true)'],
        ['ternary condition', 'b', '(false)'],
    ]);
});

test('toggles comparison tokens throughout function expressions and skips direct ternary tests', async () => {
    const text = `context Veil {
  enum Shade { Pale Deep }
  function other(n: Int): Bool { n > 9 }
  function plain(n: Int): Bool { n >= 0 }
  function weight(n: Int, shade: Shade): Bool {
    ((n < 0)) ? (n >= 1)
      : n > 8 || n == 2 || n != 4 && !(n <= 6) ? (n > 7)
      : first {
          n <= 3 => match (shade) { Pale => n < 5, Deep => false },
          else => "🌙<" /* < <= */ < // >
            "b>"
        }
  }
}`.replaceAll('\n', '\r\n');
    const boundaries = async (fn: string) => (await changesFor(text, fn)).filter(({ mutation }) => mutation.kind === 'comparison boundary');
    const plain = await boundaries('Veil.plain');
    expect(plain.map(({ changed }) => changed.text)).toEqual([text.replace('n >= 0', 'n > 0')]);
    const changes = await boundaries('Veil.weight');
    expect(changes.map(({ before, after, changed }) => [before, after, changed.text])).toEqual([
        ['>=', '>', text.replace('n >= 1', 'n > 1')],
        ['>', '>=', text.replace('n > 8', 'n >= 8')],
        ['<=', '<', text.replace('n <= 6', 'n < 6')],
        ['>', '>=', text.replace('n > 7', 'n >= 7')],
        ['<=', '<', text.replace('n <= 3', 'n < 3')],
        ['<', '<=', text.replace('n < 5', 'n <= 5')],
        ['<', '<=', text.replace('/* < <= */ < // >', '/* < <= */ <= // >')],
    ]);
});

test('negates each Bool-valued enum or union case and preserves exact multiline text and bindings', async () => {
    const text = `context Veil {
  enum Shade { Pale Murky Deep Dusky }
  union Finish { Matte { sheen: Bool } Gloss }
  function weight(shade: Shade, finish: Finish): Int {
    (match (finish) { Matte { sheen } => sheen, Gloss => false }) &&
      (match (shade) { Pale => ("紺🌙" == "紺🌙") && (
        "月" == "月"
      ), Murky | Deep | Dusky => false }) ? match (shade) { Pale => 1, Murky | Deep | Dusky => 2 } : 0
  }
}`.replaceAll('\n', '\r\n');
    const changes = await changesFor(text, 'Veil.weight');
    const arms = changes.filter(({ mutation }) => mutation.kind === 'match arm');
    expect(arms.map(({ mutation }) => (mutation.kind === 'match arm' ? mutation.caseName : undefined))).toEqual([
        'Matte',
        'Gloss',
        'Pale',
        'Murky',
        'Deep',
        'Dusky',
    ]);
    expect(arms[0].changed.text).toBe(text.replace('Matte { sheen } => sheen', 'Matte { sheen } => !(sheen)'));
    const multiline = '("紺🌙" == "紺🌙") && (\r\n        "月" == "月"\r\n      )';
    expect(arms[2].before).toBe(multiline);
    expect(arms[2].changed.text).toBe(text.replace(multiline, `!(${multiline})`));
    expect(arms.slice(3).map(({ after }) => after)).toEqual([
        'Deep | Dusky => false, Murky => !(false)',
        'Murky | Dusky => false, Deep => !(false)',
        'Murky | Deep => false, Dusky => !(false)',
    ]);
    expect(arms[4].changed.text).toBe(text.replace('Murky | Deep | Dusky => false', arms[4].after));
    const operand = changes.find(({ before }) => before === '(\r\n        "月" == "月"\r\n      )')!;
    expect(operand.changed.text).toBe(text.replace(operand.before, '(true)'));
});

test('tries the same condition edits as a ternary chain and swaps only neighbouring conditional branches', async () => {
    const text = (body: string) => `context Veil {
      function weight(a: Bool, b: Bool, c: Bool): Int {
        ${body}
      }
    }`;
    const first = await changesFor(
        text(`first {
          a && b => 1,
          c => 2,
          a || c => 3,
          else => first { b => 4, else => 5 }
        }`),
        'Veil.weight',
    );
    const ternary = await changesFor(text('a && b ? 1 : c ? 2 : a || c ? 3 : b ? 4 : 5'), 'Veil.weight');
    const swaps = first.filter(({ mutation }) => mutation.kind === 'first branch swap');
    expect(swaps.map(({ mutation, after }) => [mutation.site.start.line, after])).toEqual([
        [4, 'c => 2,\n          a && b => 1'],
        [5, 'a || c => 3,\n          c => 2'],
    ]);
    const edits = first.filter(({ mutation }) => mutation.kind !== 'first branch swap');
    expect(edits.map(({ before, after }) => [before, after])).toEqual(ternary.map(({ before, after }) => [before, after]));
    expect(edits.filter(({ mutation }) => mutation.kind === 'first condition').map(({ mutation }) => mutation.site.start.line)).toEqual([5, 5, 7, 7]);
});

test('skips equal results and equalities with distinct literal or enum values', async () => {
    const text = `context Veil {
      enum Shade { Pale Deep }
      function weight(a: Bool, b: Bool, n: Int?, shade: Shade, time: Time, decimal: Decimal(3)): Int {
        first {
          a => 1,
          b => 1,
          n == 12 => 2,
          15 == (n) => 3,
          n == (null) => 4,
          shade == Shade.Pale => 5,
          Shade.Deep == shade => 6,
          time == "12:00" => 7,
          time == "12:00:00" => 8,
          decimal == 0.0 => 9,
          decimal == -0.000 => 10,
          else => 11
        }
      }
    }`;
    const changes = await changesFor(text, 'Veil.weight');
    expect(changes.filter(({ mutation }) => mutation.kind === 'first branch swap').map(({ mutation }) => mutation.site.start.line)).toEqual([
        6, 9, 11, 12, 13, 14,
    ]);
});
