import { expect, test } from 'bun:test';
import { analyze } from '../application/analyze.js';
import { applyMutation, findMutations } from './mutations.js';

async function changesFor(text: string, only: string) {
    const sources = [
        { path: 'veil.dt', text },
        { path: 'elsewhere.dt', text: 'context Elsewhere {}' },
    ];
    const analysis = await analyze(sources);
    expect(analysis.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const mutations = findMutations(analysis.sourceModel!, analysis.expressionFacts, only);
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
        ['|| operand', 'item == 0', '(false)'],
        ['ternary condition', 'flag', '(true)'],
        ['ternary condition', 'flag', '(false)'],
        ['ternary condition', 'n == 3', '(true)'],
        ['ternary condition', 'n == 3', '(false)'],
        ['ternary condition', 'true', '(false)'],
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
