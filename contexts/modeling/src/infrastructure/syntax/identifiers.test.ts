import { expect, test } from 'bun:test';
import { check } from '../../test-helpers.js';
import { formatDomain } from './format.js';
import { isState } from './generated/ast.js';
import { parseDomain } from './parse.js';

test.each(['after', 'accept', 'prevent', 'compensate'])('%s remains an identifier in declarations, calls and references', async (word) => {
    const input = `
      context ${word} {
        value ${word} { amount: Int }
        event Trigger
      }
      context Tags { enum ${word} { ${word} } }
      context Choices { union ${word} { ${word} { amount: Int } Other } }
      context Dispatch {
        function ${word}(s: Decimal(1)): Decimal(1) { s }
        function call(s: Decimal(1)): Decimal(1) { ${word}(s) }
        value View { item: ${word}.${word} tag: Tags.${word} choice: Choices.${word} }
      }
      context Job {
        id JobId: UUID
        aggregate ${word} {
          id: JobId
          state ${word}
          create command open(id: JobId) -> ${word} changes id = id
          command ${word}() ${word} -> ${word}
        }
        policy Run when ${word}.Trigger -> ${word}.${word}
      }
    `;
    const formatted = formatDomain(input);
    expect(formatDomain(formatted)).toBe(formatted);
    expect((await check({ 'identifiers.dt': formatted })).diagnostics).toEqual([]);
});

test.each(['renamed', 'moved'])('%s after a bodyless state can start a field or a comparison clause', async (keyword) => {
    const old = keyword === 'renamed' ? 'Old' : 'Archive.Record.Old';
    const text = `context Sales {
      aggregate Record {
        state Open
        ${keyword}: Int
        state Closed ${keyword} from ${old}
      }
    }`;
    const parsed = await parseDomain([{ path: 'states.dt', text: formatDomain(text) }]);
    expect(parsed.diagnostics).toEqual([]);
    const [open, field, closed] = parsed.index.aggregates[0].members;
    expect(isState(open) && open.rename).toBeUndefined();
    expect(field).toMatchObject({ $type: 'Field', name: keyword });
    expect(closed).toMatchObject({ $type: 'State', rename: { kind: keyword, source: old } });
});
