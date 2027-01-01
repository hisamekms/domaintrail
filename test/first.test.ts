import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { cliDeps, runCli } from '@domaintrail/dt';
import { analyzeDomain, semanticIROf } from '@domaintrail/modeling';

const FIRST = `first {
  blocked && stops(blocked) => -1,
  retries == null => 0,
  retries < 0 || !revisionMatches => retries,
  else => retries + fallback(mode)
}`;
const TERNARY = 'blocked && stops(blocked) ? -1 : retries == null ? 0 : retries < 0 || !revisionMatches ? retries : retries + fallback(mode)';
const source = (body: string) => `context Review {
  enum Mode { Recent Archived }
  function stops(blocked: Bool): Bool { blocked }
  function fallback(mode: Mode): Int { match (mode) { Recent => 1, Archived => 2 } }
  function result(blocked: Bool, retries: Int?, revisionMatches: Bool, mode: Mode): Int { ${body} }
}`;

type SemanticExpression = ReturnType<typeof semanticIROf>['expressions'][number];

function semanticShape({ id: _id, source: _source, site: _site, children, ...expression }: SemanticExpression): object {
    return { ...expression, children: children.map(semanticShape) };
}

function presenceShape(ir: ReturnType<typeof semanticIROf>) {
    const addresses = new Map<string, string>();
    const record = (expression: SemanticExpression) => {
        addresses.set(expression.id, `${expression.root}:${expression.path}`);
        expression.children.forEach(record);
    };
    ir.expressions.forEach(record);
    return ir.presence.map(({ expression, path }) => ({ expression: addresses.get(expression), path }));
}

test('first and its ternary chain have the same lowering, narrowing, and generated behavior', async () => {
    const analyses = await Promise.all([FIRST, TERNARY].map((body) => analyzeDomain([{ path: 'review.dt', text: source(body) }])));
    const [first, ternary] = analyses;
    const constantGuard = expect.objectContaining({
        severity: 'warning',
        code: 'M062',
        message: expect.stringContaining("'stops(blocked)' is always true"),
    });
    expect(first.diagnostics).toEqual([constantGuard]);
    expect(ternary.diagnostics).toEqual([
        expect.objectContaining({ severity: 'warning', code: 'M009', hint: expect.stringContaining('first { condition => result,') }),
        constantGuard,
    ]);
    expect(first.model?.contexts[0].functions.map(({ expr }) => expr)).toEqual(ternary.model?.contexts[0].functions.map(({ expr }) => expr));
    const [firstIR, ternaryIR] = analyses.map((analysis) => semanticIROf(analysis));
    expect(firstIR.expressions.map(semanticShape)).toEqual(ternaryIR.expressions.map(semanticShape));
    expect(firstIR.presence.length).toBeGreaterThan(0);
    expect(presenceShape(firstIR)).toEqual(presenceShape(ternaryIR));

    const dirs = await Promise.all([FIRST, TERNARY].map(() => mkdtemp(path.join(tmpdir(), 'domaintrail-first-'))));
    try {
        for (const [index, body] of [FIRST, TERNARY].entries()) {
            const dir = dirs[index];
            await writeFile(path.join(dir, 'review.dt'), source(body));
            const run = async (...args: string[]) => {
                const output: string[] = [];
                const code = await runCli(['-r', dir, ...args], { out: (message) => output.push(message), err: (message) => output.push(message) }, cliDeps());
                expect(code, output.join('\n')).toBe(0);
                return output.join('\n');
            };
            const checked = await run('check');
            expect(checked).toContain(body === TERNARY ? '2 warning(s)' : '1 warning(s)');
            expect(await run('verify')).toContain('0 error(s)');
            await run('generate', 'ts');
        }
        const modules = await Promise.all(dirs.map((dir) => import(path.join(dir, 'generated/domain/Review.ts'))));
        for (const [args, expected] of [
            [[true, undefined, false, 'Unknown'], -1],
            [[false, undefined, false, 'Unknown'], 0],
            [[false, -2, true, 'Unknown'], -2],
            [[false, 3, false, 'Unknown'], 3],
            [[false, 3, true, 'Archived'], 5],
        ] as const) {
            for (const { result } of modules) expect(result(...args)).toBe(expected);
        }
        for (const { result } of modules) expect(() => result(false, 3, true, 'Unknown')).toThrow();
    } finally {
        await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
    }
});

test('first and a ternary chain reject the same incompatible result types', async () => {
    for (const body of ['first { a => false, b => 1, else => 2 }', 'a ? false : b ? 1 : 2']) {
        const result = await analyzeDomain([{ path: 'types.dt', text: `context Types { function f(a: Bool, b: Bool): Int { ${body} } }` }]);
        expect(result.diagnostics.filter(({ severity }) => severity === 'error')).toEqual([
            expect.objectContaining({ code: 'M009', message: expect.stringContaining("gives 'Bool' or 'Int': both branches must have the same type") }),
        ]);
    }
});
