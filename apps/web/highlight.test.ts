// The keywords of the DSL in the highlighted source.
import { describe, expect, test } from 'bun:test';
import { highlight } from './highlight';

describe('requires in the Live View', () => {
    test('when is highlighted as a keyword', () => {
        const tokens = highlight('emits Done when Draft ->')[0]
            .filter((t) => t.kind === 'keyword')
            .map((t) => t.text);
        expect(tokens).toEqual(['emits', 'when']);
    });
    test('requires and else are highlighted as keywords', () => {
        const tokens = highlight('requires x { true } else Blocked')[0]
            .filter((t) => t.kind === 'keyword')
            .map((t) => t.text);
        expect(tokens).toEqual(['requires', 'true', 'else']);
    });
});

describe('changes in the DSL', () => {
    test('changes is highlighted as a keyword', () => {
        expect(
            highlight('changes note emits X')[0]
                .filter((t) => t.kind === 'keyword')
                .map((t) => t.text),
        ).toEqual(['changes', 'emits']);
    });
});

describe('verified types: the checker', () => {
    test('`verified`, `of` and `for` are highlighted as keywords', () => {
        expect(
            highlight('verified V of String for X?')[0]
                .filter((t) => t.kind === 'keyword')
                .map((t) => t.text),
        ).toEqual(['verified', 'of', 'for']);
    });
});

describe('keywords as names', () => {
    test('a keyword or a primitive type after `.` is a name', () => {
        const kinds = (src: string) =>
            highlight(src)[0]
                .filter((t) => t.kind !== 'plain')
                .map((t) => [t.text, t.kind]);
        expect(kinds('op == Op.in && n in 1..2 && kind != Kind.String')).toEqual([
            ['op', 'name'],
            ['Op', 'type'],
            ['in', 'name'],
            ['n', 'name'],
            ['in', 'keyword'],
            ['1', 'number'],
            ['2', 'number'],
            ['kind', 'name'],
            ['Kind', 'type'],
            ['String', 'name'],
        ]);
        expect(kinds('policy P when Paid -> Order.create')).toEqual([
            ['policy', 'keyword'],
            ['P', 'type'],
            ['when', 'keyword'],
            ['Paid', 'type'],
            ['Order', 'type'],
            ['create', 'name'],
        ]);
    });
});

test('highlights cross-aggregate rule clauses and operators', () => {
    const source = `rule Hold "Business label" {
  for o: Order, i: Invoice? by order
  never (o is Cancelled && i becomes Paid)
}
rule Final "Final state" {
  for o: Order, i: Invoice by order
  settled (!(o is Cancelled) || i is Voided)
}`;
    expect(
        highlight(source)
            .flat()
            .filter((token) => token.kind === 'keyword')
            .map((token) => token.text),
    ).toEqual(['rule', 'for', 'by', 'never', 'is', 'becomes', 'rule', 'for', 'by', 'settled', 'is', 'is']);
});

test('highlights allow and reaction keywords in their clauses and as names', () => {
    const tokens = highlight('allow: Bool\nwhile: Bool\nreaction: Bool\nreaction create command while()\nallow p.while while i is Paid').flat();
    expect(tokens.filter(({ kind }) => kind === 'keyword').map(({ text }) => text)).toEqual(['reaction', 'create', 'command', 'allow', 'while', 'is']);
    expect(tokens.filter(({ kind }) => kind === 'name').map(({ text }) => text)).toEqual(['allow', 'while', 'reaction', 'while', 'p', 'while', 'i']);
});

test('highlights match with grouped cases and preserves their separator', () => {
    const tokens = highlight('match (a) { Withdraw | match => false, Approve => true }').flat();
    expect(tokens.filter(({ text }) => text === 'match').map(({ kind }) => kind)).toEqual(['keyword', 'name']);
    expect(tokens).toContainEqual({ kind: 'plain', text: '|' });
    expect(tokens).toContainEqual({ kind: 'type', text: 'Withdraw' });
});

test('highlights the equivalent mutation annotation and its reason', () => {
    const source = 'match (note) { @equivalentMutation("Muted by the caller") Low => false, High => true }';
    const tokens = highlight(source).flat();
    expect(tokens.map(({ text }) => text).join('')).toBe(source);
    expect(tokens).toContainEqual({ kind: 'keyword', text: '@equivalentMutation' });
    expect(tokens).toContainEqual({ kind: 'string', text: '"Muted by the caller"' });
});

test('highlights the first keyword and the default while preserving first as a name', () => {
    const source = 'enum Result { first }\ncommand first(first: Bool)\nfirst /* priority */ { first => Result.first, else => first }';
    const tokens = highlight(source).flat();
    expect(tokens.filter(({ text }) => text === 'first').map(({ kind }) => kind)).toEqual(['name', 'name', 'name', 'keyword', 'name', 'name', 'name']);
    expect(tokens).toContainEqual({ kind: 'keyword', text: 'else' });
});

test.each(['a && first // uses { here', 'first /* a */ => 1 /* b */ {'])('keeps first as a name in %s', (source) => {
    expect(
        highlight(source)
            .flat()
            .filter(({ text }) => text === 'first'),
    ).toEqual([{ kind: 'name', text: 'first' }]);
});

test.each([
    'state first {}',
    'enum /* status */ first { Ready }',
    'invariant first { true }',
    'union Slot { first { at /* timestamp */ : Int } }',
    'union Slot { first {} }',
    'union Slot { first { readonly at: Int } }',
    'union Slot { first { owns position: Position } }',
    'union Slot { first { references order: OrderId -> Order } }',
    'union Slot { first { invariant positive { at > 0 } } }',
    'union Slot by /* discriminator */ first { Open Closed }',
    'match (slot) { first { at } => at, Missing => 0 }',
    'match (slot) { first { at, until } => at, Missing => 0 }',
])('keeps a declaration or case name in %s', (source) => {
    expect(
        highlight(source)
            .flat()
            .filter(({ text }) => text === 'first'),
    ).toEqual([{ kind: 'name', text: 'first' }]);
});

test('finds the first expression brace after line and block comments', () => {
    const source = 'first // priority\n/* branches */ { allowed => true, else => false }';
    expect(highlight(source)[0][0]).toEqual({ kind: 'keyword', text: 'first' });
});

test.each(['readonly', 'owns', 'references', 'invariant', 'readonly in 1..2'])('highlights first with a condition starting with the name %s', (condition) => {
    expect(highlight(`first { /* condition */ ${condition} => 1, else => 0 }`)[0][0]).toEqual({ kind: 'keyword', text: 'first' });
});

test('highlights a long line of slashes after first within the subprocess timeout', () => {
    const module = JSON.stringify(new URL('./highlight.ts', import.meta.url).href);
    const script = `import { highlight } from ${module};
const source = 'first ' + '/'.repeat(12000);
for (let i = 0; i < 4; i++) {
    if (highlight(source)[0][0].kind !== 'name') process.exit(1);
}`;
    const result = Bun.spawnSync([process.execPath, '-e', script], { timeout: 2000, killSignal: 'SIGKILL' });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
});
