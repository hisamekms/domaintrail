import { expect, test } from 'bun:test';
import { analyze } from '../application/analyze.js';
import { applyMutation, boolMatchMutations } from './mutations.js';

test('finds only Bool-valued enum matches in the selected function and edits one exact body', async () => {
    const text = `context Veil {
  enum Shade { Pale Murky Deep }
  union Finish { Matte Gloss }
  function weight(shade: Shade, finish: Finish): Int {
    (match (finish) { Matte => true, Gloss => false }) &&
      (match (shade) { Pale => "紺🌙" == (
        "紺🌙"
      ), Murky | Deep => false }) ? match (shade) { Pale => 1, Murky | Deep => 2 } : 0
  }
  function other(shade: Shade): Bool { match (shade) { Pale => false, Murky | Deep => true } }
}`.replaceAll('\n', '\r\n');
    const sources = [
        { path: 'veil.dt', text },
        { path: 'elsewhere.dt', text: 'context Elsewhere {}' },
    ];
    const analysis = await analyze(sources);
    expect(analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    const mutations = boolMatchMutations(analysis.sourceModel!, analysis.expressionFacts, 'Veil.weight');
    expect(mutations.map((mutation) => [mutation.caseName, mutation.caseSite.start.line])).toEqual([
        ['Pale', 6],
        ['Murky | Deep', 8],
    ]);
    const first = applyMutation(sources, mutations[0]);
    expect(first.before).toBe('"紺🌙" == (\r\n        "紺🌙"\r\n      )');
    expect(first.after).toBe(`!(${first.before})`);
    expect(first.sources[0].text).toBe(text.replace(first.before, first.after));
    expect(first.sources[1]).toBe(sources[1]);
    const second = applyMutation(sources, mutations[1]);
    expect(second.before).toBe('false');
    expect(second.sources[0].text).toBe(text.replace('Murky | Deep => false', 'Murky | Deep => !(false)'));
    for (const changed of [first, second]) expect((await analyze(changed.sources)).diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
});
