import { expect, test } from 'bun:test';
import { check } from '../../test-helpers.js';
import { semanticIROf } from '../semantic.js';

const claim = '@equivalentMutation("Quarantine handles this value")';

test.each([
    ['empty reason', 'function admits(p: Phase): Bool { match (p) { @equivalentMutation("") Fresh => true, Faded => false } }', /needs a non-blank reason/],
    ['blank reason', 'function admits(p: Phase): Bool { match (p) { @equivalentMutation("   ") Fresh => true, Faded => false } }', /needs a non-blank reason/],
    ['grouped arm', `function admits(p: Phase): Bool { match (p) { ${claim} Fresh | Faded => true } }`, /Split the arm/],
    ['non-Bool enum match', `function admits(p: Phase): Int { match (p) { ${claim} Fresh => 1, Faded => 0 } }`, /Bool-valued match on an enum or union/],
    [
        'non-Bool union match',
        `function admits(v: Spore): Int { match (v) { ${claim} Visible { grade } => grade, Hidden => 0 } }`,
        /Bool-valued match on an enum or union/,
    ],
    ['aggregate match', `function admits(b: Batch): Bool { match (b) { ${claim} Sealed => true } }`, /Bool-valued match on an enum or union/],
    ['invariant match', `value Sample { phase: Phase invariant valid { match (phase) { ${claim} Fresh => true, Faded => false } } }`, /inside a function/],
])('reports an equivalent mutation claim with %s at the annotation', async (_, declaration, message) => {
    const file = 'murmur.dt';
    const source = `context Murmur {
  enum Phase { Fresh Faded }
  union Spore { Visible { grade: Int } Hidden }
  id BatchId: UUID
  aggregate Batch { id: BatchId state Sealed initial Sealed }
  ${declaration}
}`;
    const analysis = await check({ [file]: source });
    expect(analysis.syntaxOk).toBe(true);
    const diagnostics = analysis.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
        file,
        start: { line: 6, column: declaration.indexOf('@equivalentMutation') + 3 },
        code: 'M009',
        message: expect.stringMatching(message),
    });
});

test.each([
    `${claim} function admits(flag: Bool): Bool { flag }`,
    `function admits(flag: Bool): Bool { flag && ${claim} true }`,
    `function admits(flag: Bool): Bool { flag || ${claim} false }`,
    `function admits(flag: Bool): Bool { ${claim} flag ? true : false }`,
])('rejects annotation outside a match arm in %s', async (declaration) => {
    const analysis = await check({ 'murmur.dt': `context Murmur { ${declaration} }` });
    expect(analysis.syntaxOk).toBe(false);
});

test('carries the reason only in the source model', async () => {
    const analysis = await check({
        'murmur.dt': `context Murmur {
          union Spore { Visible { ready: Bool } Hidden }
          function admits(spore: Spore): Bool { match (spore) { ${claim} Visible { ready } => ready, Hidden => false } }
        }`,
    });
    expect(analysis.diagnostics).toEqual([]);
    const expr = analysis.sourceModel?.fragments[0].functions[0].expr;
    const annotation = expr?.k === 'match' ? expr.cases[0].equivalentMutation : undefined;
    expect(annotation?.reason).toBe('Quarantine handles this value');
    expect(annotation?.at.file).toBe('murmur.dt');
    for (const projection of [analysis.model, semanticIROf(analysis)]) {
        expect(JSON.stringify(projection)).not.toContain('equivalentMutation');
        expect(JSON.stringify(projection)).not.toContain('Quarantine');
    }
});
