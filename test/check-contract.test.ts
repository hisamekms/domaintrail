/**
 * Baseline of ADR 0027 (plan T0): what `dt check` prints and exits with over the fixtures — `.dt` only, `.dtes` only,
 * both, a `.dtes` whose refs are broken, syntax errors in either language, and examples/shop. Splitting the analysis
 * (T4), moving the TypeScript name check (T5), moving the packages (T8) and the checkers onto the typed model (T10)
 * keep every diagnostic: rule, message, hint, range, order, the stream it goes to, and the exit code. A deliberate
 * change updates the snapshots with `bun test -u` and says why in its commit.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { cliDeps, runCli } from '@domaintrail/dt';
import { EXAMPLES } from './helpers.js';

const FIXTURES = path.join(import.meta.dir, 'fixtures');
const X4Q = path.join(FIXTURES, 'decisions-x4q');

/** Each case: a directory checked as the root of a workspace. */
const CASES: Record<string, string> = {
    'dt only': path.join(FIXTURES, 'check', 'dt-only'),
    'dtes only': path.join(FIXTURES, 'dtes'),
    'dt and dtes': path.join(FIXTURES, 'check', 'mixed'),
    'broken refs': path.join(FIXTURES, 'check', 'broken-ref'),
    'dt syntax error': path.join(FIXTURES, 'check', 'dt-syntax'),
    'dtes syntax error': path.join(FIXTURES, 'check', 'dtes-syntax'),
    'examples/shop': EXAMPLES,
};

const dirs: string[] = [];
afterAll(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
});

/**
 * A fixture copied outside the repository: it has no config file, and in place the root domaintrail.jsonc (DomainTrail's
 * own model) would be found above it.
 */
async function outside(fixture: string): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-check-'));
    dirs.push(dir);
    await cp(fixture, dir, { recursive: true });
    return dir;
}

/** What one run printed, line by line with its stream, and its exit code; the root is `<root>`. */
async function check(fixture: string, ...args: string[]): Promise<{ code: number; lines: string[] }> {
    const root = fixture === EXAMPLES ? fixture : await outside(fixture);
    return run(root, 'check', ...args);
}

async function run(root: string, ...args: string[]): Promise<{ code: number; lines: string[] }> {
    const lines: string[] = [];
    const io = { out: (l: string) => lines.push(`out: ${l}`), err: (l: string) => lines.push(`err: ${l}`) };
    const code = await runCli(['-r', root, ...args], io, cliDeps());
    return { code, lines: lines.map((l) => l.replaceAll(root, '<root>')) };
}

describe('dt check', () => {
    for (const [name, root] of Object.entries(CASES)) {
        test(`${name}: text`, async () => {
            expect(await check(root)).toMatchSnapshot();
        });

        test(`${name}: json`, async () => {
            // Snapshot the printed document, including the order of its keys.
            expect(await check(root, '--json')).toMatchSnapshot();
        });
    }

    test('X4q trial: text', async () => {
        expect(await check(X4Q)).toMatchSnapshot();
    });

    test('X4q trial: ask', async () => {
        expect(await run(await outside(X4Q), 'ask')).toMatchSnapshot();
    });

    test('X4q trial: show a topic', async () => {
        expect(await run(await outside(X4Q), 'show', 'Billing.Invoice.pay~Ordering.PurchaseOrder.cancel')).toMatchSnapshot();
    });

    test('X4q trial: only open decisions', async () => {
        const root = await outside(X4Q);
        await writeFile(path.join(root, 'domaintrail.jsonc'), '{"sources":["*.dt"],"rules":{"contexts":{"Dispatch":{"level":"questions","open":"fail"}}}}');
        const json = async (...args: string[]) => {
            const result = await run(root, 'check', ...args, '--json');
            return { code: result.code, report: JSON.parse(result.lines[0].slice('out: '.length)) };
        };
        const full = await json();
        const filtered = await json('--only-open');
        expect(filtered.code).toBe(full.code);
        expect(filtered.code).toBe(1);
        expect(filtered.report.diagnostics).toEqual(full.report.diagnostics);
        expect(filtered.report.summary).toEqual(full.report.summary);
        expect(filtered.report.decisions).toEqual({
            onlyOpen: true,
            open: full.report.decisions.categories.open,
            failing: full.report.decisions.categories.failing,
            items: full.report.decisions.findingGroups.flatMap(
                ({
                    id,
                    topic,
                    first,
                    second,
                    question,
                    status,
                    alternative,
                }: {
                    id: string;
                    topic: string;
                    first: string;
                    second: string;
                    question: string;
                    status: string;
                    alternative?: string;
                }) => (status === 'open' ? [{ id, topic, first, second, question, ...(alternative && { alternative }) }] : []),
            ),
            lines: expect.any(Array),
            persistent: [],
        });
        const compact = await run(root, 'check', '--only-open');
        expect(compact.code).toBe(1);
        expect(compact.lines.join('\n')).toContain('[fail]');
        expect(compact.lines.join('\n')).not.toMatch(/reported|answered|changed:/);

        const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
        git('init', '--quiet');
        git('add', '.');
        git('-c', 'user.name=DomainTrail Test', '-c', 'user.email=dt@example.test', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'baseline');
        const fromBase = await json('--base', 'HEAD', '--only-open');
        expect(fromBase.code).toBe(0);
        expect(fromBase.report.decisions).toMatchObject({ base: 'HEAD', open: [], failing: 0, items: [] });
        expect(fromBase.report.decisions.persistent).toEqual(expect.arrayContaining(filtered.report.decisions.items));
        const scoped = await run(root, 'check', '--base', 'HEAD', '--only-open');
        expect(scoped.lines.join('\n')).toContain('outside this change');
    });

    test('X4q trial: check against a base with decisions off', async () => {
        const root = await outside(X4Q);
        const config = path.join(root, 'domaintrail.jsonc');
        const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
        await writeFile(config, '{"sources":["*.dt"],"rules":{"default":"off"}}');
        git('init', '--quiet');
        git('add', '.');
        git('-c', 'user.name=DomainTrail Test', '-c', 'user.email=dt@example.test', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'baseline');
        await writeFile(config, '{"sources":["*.dt"],"rules":{"contexts":{"Dispatch":{"level":"questions","open":"fail"}}}}');
        expect(await run(root, 'check', '--base', 'HEAD')).toMatchSnapshot();
    });
});
