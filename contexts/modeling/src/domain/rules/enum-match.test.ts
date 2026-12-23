import { expect, test } from 'bun:test';
import { analyzeDomain } from '../../application/analyze.js';

const model = (cases: string, subject = 'action', type = 'Action') => `context Review {
  enum Action { Approve Revise Withdraw Resume }
  function blocked(action: ${type}): Bool {
    match (${subject}) { ${cases} }
  }
}`;
const analyze = (text: string) => analyzeDomain([{ path: 'review.dt', text }]);

test.each([
    ['Approve => true', 'action', "'match' over 'Action' has no case for 'Revise', 'Withdraw', 'Resume'.", undefined],
    ['Approve | Approve => true, Revise | Withdraw | Resume => false', 'Approve', "Value 'Approve' has two cases.", undefined],
    ['Approve | Revise => true, Withdraw | Resume | Revise => false', 'Revise', "Value 'Revise' has two cases.", undefined],
    ['Approve | Revise => true, Withdraw | Resume | Resum => false', 'Resum', "Enum 'Action' has no value 'Resum'.", "did you mean 'Resume'?"],
    [
        'Approve | Revise => true, Withdraw | Resume => "no"',
        'Withdraw | Resume => "no"',
        "The cases of 'match' give 'Bool' and 'String': every case must have the same type.",
        undefined,
    ],
    ['Approve { x } => x, Revise | Withdraw | Resume => false', 'Approve { x } => x', "The enum value 'Approve' has no fields to bind.", undefined],
    [
        'Approve | Revise { x } => x, Withdraw | Resume => false',
        'Approve | Revise { x } => x',
        'A grouped case cannot bind fields.',
        'write separate cases to read fields',
    ],
])('checks enum labels and bodies in %s', async (cases, token, message, hint) => {
    const text = model(cases);
    const { diagnostics } = await analyze(text);
    const errors = diagnostics.filter((d) => d.severity === 'error');
    expect(errors).toHaveLength(1);
    const error = errors[0]!;
    expect([error.code, error.message, error.hint]).toEqual(['M009', message, hint]);
    const line = text.split('\n')[error.start.line - 1]!;
    expect(line.slice(error.start.column - 1, error.end!.column - 1)).toBe(token);
    if (message.includes('has two cases')) expect(error.start.column).toBe(line.lastIndexOf(token) + 1);
});

test('an optional enum subject requires a null check and narrows in its guarded branch', async () => {
    const cases = 'Withdraw | Resume => false, Approve | Revise => true';
    const text = model(cases, 'action', 'Action?');
    expect((await analyze(text)).diagnostics).toEqual([
        expect.objectContaining({
            code: 'M009',
            message: "'match' requires a non-optional enum value, but 'action' is a 'Action?'.",
            hint: "compare it with null first ('action != null')",
            start: { line: 4, column: 12 },
        }),
    ]);
    expect((await analyze(text.replace('    match', '    action != null && match'))).diagnostics).toEqual([]);
});

test('enum matches nest and join case types including optional results', async () => {
    const text = `context Review {
      enum Action { Approve Revise Withdraw }
      function next(action: Action, n: Int?): Int? {
        match (action) {
          Approve => match (action) { Approve => 1, Revise | Withdraw => n },
          Revise | Withdraw => 2
        }
      }
    }`;
    expect((await analyze(text)).diagnostics).toEqual([]);
    expect((await analyze(text.replace('n: Int?): Int?', 'n: Int?): Int'))).diagnostics).toEqual([
        expect.objectContaining({ code: 'M032', message: "Function 'next' returns 'Int', but its body has type 'Int?'." }),
    ]);
});

test.each(['| Approve', 'Action.Approve'])('rejects the case spelling %s', async (name) => {
    expect((await analyze(model(`${name} => true`))).diagnostics.some((d) => d.code === 'SYNTAX')).toBe(true);
});
