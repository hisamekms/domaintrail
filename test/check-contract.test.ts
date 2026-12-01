/**
 * Baseline of ADR 0027 (plan T0): what `dt check` prints and exits with over the fixtures — `.dt` only, `.dtes` only,
 * both, a `.dtes` whose refs are broken, syntax errors in either language, and examples/shop. Splitting the analysis
 * (T4), moving the TypeScript name check (T5), moving the packages (T8) and the checkers onto the typed model (T10)
 * keep every diagnostic: rule, message, hint, range, order, the stream it goes to, and the exit code. A deliberate
 * change updates the snapshots with `bun test -u` and says why in its commit.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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

    test.each(
        Object.entries({ ...CASES, X4: path.join(FIXTURES, 'questions-x4'), X4q: X4Q, 'lifecycle review': path.resolve(EXAMPLES, '../lifecycle-review') }),
    )('%s: check streams and exit code are byte-identical with an asked ledger', async (_name, fixture) => {
        const root = await outside(fixture);
        const ledger = path.join(root, 'asked.json');
        const capture = async (...args: string[]) => {
            const lines: string[] = [];
            const io = { out: (line: string) => lines.push(`out: ${line}\n`), err: (line: string) => lines.push(`err: ${line}\n`) };
            const code = await runCli(['-r', root, ...args], io, cliDeps());
            return { code, bytes: Buffer.from(lines.join('')) };
        };
        const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
        git('init', '--quiet');
        git('add', '.');
        git('-c', 'user.name=DomainTrail Test', '-c', 'user.email=dt@example.test', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'baseline');
        const matrix = [[], ['--json'], ['--only-open'], ['--only-open', '--json']].flatMap((args) => [args, [...args, '--base', 'HEAD']]);
        const checks = () => Promise.all(matrix.map((args) => capture('check', ...args)));
        const before = await checks();
        const recorded = await capture('ask', '--record', ledger);
        if (before[0].code === 2) {
            expect(recorded.code).toBe(2);
            const validRoot = await outside(X4Q);
            expect((await run(validRoot, 'ask', '--record', ledger)).code).toBe(0);
        } else {
            expect(recorded.code).toBe(0);
            const annotated = await capture('ask', '--asked', ledger);
            expect(annotated.code).toBe(0);
            expect(annotated.bytes.toString()).toMatch(/^out: New: 0 prompts, 0 identities · Previously recorded, still open: \d+ prompts, \d+ identities/);
        }
        expect(JSON.parse(await readFile(ledger, 'utf8')).format).toBe('dt-asked/1');
        expect(await checks()).toEqual(before);
    });

    test('X4q trial: text', async () => {
        expect(await check(X4Q)).toMatchSnapshot();
    });

    test('X4q trial: ask', async () => {
        expect(await run(await outside(X4Q), 'ask')).toMatchSnapshot();
    });

    test.each([
        ['X4q', X4Q],
        ['X4', path.join(FIXTURES, 'questions-x4')],
        ['lifecycle review', path.resolve(EXAMPLES, '../lifecycle-review')],
        ['shop', EXAMPLES],
    ])('%s ask prompts are distinct within each topic in both sheet languages', async (name, fixture) => {
        const root = await outside(fixture);
        for (const lang of ['en', 'ja']) {
            const result = await run(root, 'ask', '--lang', lang);
            expect(result.code).toBe(0);
            const topics = new Map<string, string[]>();
            let prompts: string[] | undefined;
            for (const line of result.lines) {
                if (line.startsWith('out: ## ')) break;
                const topic = /^out: \d+\. (.+)$/.exec(line)?.[1];
                if (topic) {
                    prompts = [];
                    topics.set(topic, prompts);
                }
                const text = /^out: {3,}(?:\d+\.|-) (.+)$/.exec(line)?.[1];
                if (text) prompts?.push(text);
            }
            if (name === 'X4' || name === 'X4q') expect(topics.size).toBeGreaterThan(0);
            for (const [topic, texts] of topics) {
                expect(texts.length).toBeGreaterThan(0);
                expect(new Set(texts).size, topic).toBe(texts.length);
                expect(new Set(texts.map((text) => text.replace(/ \[(?:Case|ケース) \d+\/\d+\]/g, ''))).size, topic).toBe(texts.length);
            }
            if (name === 'X4q') {
                const topic = [...topics].find(([label]) => label.includes('出荷する') && label.includes('確定した明細を取り消す'));
                const text = topic?.[1].join('\n');
                expect(text).toContain(
                    lang === 'ja' ? '出荷明細の件数が注文明細の件数と等しい' : 'the number of entries in 出荷明細 equals the number of entries in 注文明細',
                );
                expect(text).toContain(lang === 'ja' ? 'すべての出荷明細について' : 'for every entry in 出荷明細');
                expect(text).toContain(
                    lang === 'ja'
                        ? '未解決の条件 · 注文が取消済みである、かつ出荷指示が出荷済みである'
                        : 'Remaining conditions · 注文 is 取消済み and 出荷指示 is 出荷済み',
                );
                expect(text).not.toMatch(/s\.lines|o\.lines|=>|==/);
            }
        }
    });

    test.each(['remove DispatchShipsRemainingLines', 'add the X4q rules'])('X4q ask --base preserves the legacy sheet when we %s', async (edit) => {
        // Captured from origin/main (6f0f515d), with the two complete model diffs from the review.
        const golden = JSON.parse(await readFile(path.join(X4Q, 'legacy-base-ask.json'), 'utf8'))[edit] as {
            topics: Record<string, { questions: string[]; obligations: string[] }>;
            persistent: number;
        };
        const root = await outside(X4Q);
        const originals = await Promise.all(
            (await readdir(root))
                .filter((name) => name.endsWith('.dt'))
                .map(async (name) => {
                    const file = path.join(root, name);
                    return [file, await readFile(file, 'utf8')] as const;
                }),
        );
        const removeRules = async (ruleName: string) => {
            const rule = new RegExp(`^  rule ${ruleName} "[^"]+" \\{\n[\\s\\S]*?^  \\}\n`, 'gm');
            const changed = originals.filter(([, text]) => text.search(rule) !== -1);
            expect(changed.length).toBeGreaterThan(0);
            await Promise.all(changed.map(([file, text]) => writeFile(file, text.replace(rule, ''))));
        };
        const adding = edit === 'add the X4q rules';
        if (adding) await removeRules('\\w+');
        const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
        git('init', '--quiet');
        git('add', '.');
        git('-c', 'user.name=DomainTrail Test', '-c', 'user.email=dt@example.test', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'baseline');
        if (adding) await Promise.all(originals.map(([file, text]) => writeFile(file, text)));
        else await removeRules('DispatchShipsRemainingLines');
        expect(git('diff', '--name-only').trim().split('\n')).toEqual(adding ? ['dispatch.dt', 'stock.dt'] : ['dispatch.dt']);

        const { code, lines } = await run(root, 'ask', '--base', 'HEAD', '--json');
        expect(code).toBe(0);
        expect(lines).toHaveLength(1);
        const sheet = JSON.parse(lines[0].slice('out: '.length));
        expect(sheet.developer.persistentOpenItems).toBe(golden.persistent);
        const wording = (text: string) =>
            text
                .replace(/^Already decided in applicable cases · .*?Still to decide · /, '')
                .replace(/ \[.*?\]/g, '')
                .replaceAll('“releasedAt”', '“released at”')
                .replaceAll('“consumedAt”', '“consumed at”')
                .replaceAll('“cancelledAt”', '“cancelled at”')
                .replaceAll('“reason”', '“取消理由”');
        const markdown = await run(root, 'ask', '--base', 'HEAD');
        expect(markdown.code).toBe(0);
        const rendered = new Map<string, string[]>();
        let prompts: string[] | undefined;
        for (const line of markdown.lines) {
            if (line.startsWith('out: ## For the developer')) break;
            const topic = /^out: \d+\. (.+?) \[existing, affected by this change\]$/.exec(line)?.[1];
            if (topic) {
                prompts = [];
                rendered.set(topic, prompts);
            }
            const prompt = /^out: {3,}(?:\d+\.|-) (.+)$/.exec(line)?.[1];
            if (prompt) prompts?.push(wording(prompt));
        }
        for (const [topic, expected] of Object.entries(golden.topics)) {
            const item = sheet.items.find(({ topic: { id } }: { topic: { id: string } }) => id === topic);
            expect(item).toBeDefined();
            const printed = [...(rendered.get(item.topic.label) ?? [])];
            for (const text of [...expected.questions, ...expected.obligations]) {
                const index = printed.indexOf(wording(text));
                expect(index, `${topic}: ${text}`).toBeGreaterThanOrEqual(0);
                printed.splice(index, 1);
            }
            for (const kind of ['questions', 'obligations'] as const) {
                const actual: string[] = (item[kind] ?? []).map(({ text }: { text: string }) => wording(text));
                for (const text of expected[kind]) {
                    const index = actual.indexOf(wording(text));
                    expect(index, `${topic}: ${text}`).toBeGreaterThanOrEqual(0);
                    actual.splice(index, 1);
                }
            }
        }
        if (adding) {
            const topic = sheet.items.find(
                ({ topic: { id } }: { topic: { id: string } }) => id === 'Dispatch.Shipment.dispatch~Ordering.PurchaseOrder.cancelLine',
            );
            expect(topic.questions[0].text).toContain('Already decided in applicable cases');
            expect(topic.questions[0].text).toContain('“出荷済みの明細は残った注文明細と一致する”');
        }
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
