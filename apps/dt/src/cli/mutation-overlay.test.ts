import { expect, test } from 'bun:test';
import { analyze, findMutations } from '@domaintrail/analysis';
import { generateTypeScript } from '@domaintrail/generation';
import { formatDiagnostic } from '@domaintrail/kernel';
import { semanticIROf } from '@domaintrail/modeling';
import { buildMutationOverlay, collectMutationEdits } from './mutation-overlay.js';

test('analyzes valid and invalid mutations together and generates once after removing errors', async () => {
    const sources = [
        {
            path: 'review.dt',
            text: `context Review {
  function dtMutationVariant1(flag: Bool): Bool { flag }
  function exact(label: String?): String {
    (
      label != null
    ) ? label : "🌙"
  }
  function score(label: String?): Int { label != null && label.length > 0 ? 1 : 0 }
  function flag(a: Bool, b: Bool, c: Bool): Bool { a && b && c }
}`,
        },
    ];
    const initial = await analyze(sources);
    if (!initial.sourceModel || !initial.model) throw new Error('Expected a model');
    expect(initial.diagnostics).toEqual([]);
    const functions = new Set(['Review.exact', 'Review.score', 'Review.flag']);
    const { mutations } = findMutations(initial.sourceModel, initial.expressionFacts, functions);
    const edits = collectMutationEdits(sources, initial.sourceModel, mutations, new Set());
    const boundary = edits.find(({ mutation }) => mutation.kind === 'comparison boundary');
    if (!boundary) throw new Error('Expected a comparison boundary edit');
    let analyses = 0;
    let generations = 0;
    const overlay = await buildMutationOverlay(
        sources,
        { ...initial, model: initial.model },
        edits,
        functions,
        async (sources) => {
            analyses++;
            const analysis = await analyze(sources);
            return { analysis, errors: analysis.diagnostics.filter(({ severity }) => severity === 'error') };
        },
        (analysis, model, mutation) => {
            generations++;
            expect(mutation.variants.get('Review.score')?.get(boundary.name)).toBe(boundary.token);
            return generateTypeScript(model, {}, undefined, {}, {}, { ir: semanticIROf(analysis), source: analysis.sourceModel, mutation });
        },
        () => false,
    );
    expect(edits).toHaveLength(8);
    expect(analyses).toBe(2);
    expect(generations).toBe(1);
    expect(overlay?.standalone.size).toBe(0);
    const errors = [...(overlay?.diagnostics.values() ?? [])].flat().map(formatDiagnostic);
    expect(errors).toHaveLength(3);
    expect(errors.slice(0, 2)).toEqual(Array.from({ length: 2 }, () => expect.stringMatching(/^review\.dt:4:5 - error M032: Function 'exact' returns/)));
    expect(errors[2]).toMatch(/^review\.dt:8:\d+ - error M009:/);
    const domain = overlay?.files.find(({ path }) => path === 'Review.ts')?.content ?? '';
    expect(domain.match(/case "\d+": return/g)).toHaveLength(5);
    expect(domain).toContain('export function dtMutationVariant1(');
    expect(domain.match(/dtMutationVariant\d+/g)).toEqual(['dtMutationVariant1']);
});
