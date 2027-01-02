// dt guide's topics: docs/guide.md split by its headings, and what the command prints (the guide's examples:
// test/guide.test.ts).
import { describe, expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { formatDomain } from '@domaintrail/modeling';
import { formatStorming, type Storming } from '@domaintrail/storming';
import { CHANGE_LOOP } from './change-loop.js';
import { parseGuide } from './guide.js';
import { runCli } from './main.js';
import type { CliDeps } from './ports.js';
import { check } from '../test-helpers.js';

const guide = await readFile(path.join(import.meta.dir, '..', '..', '..', '..', 'docs', 'guide.md'), 'utf8');

/** Contents of the code blocks in a language of a Markdown text (the guide by default). */
const blocks = (lang: string, markdown = guide): string[] => [...markdown.matchAll(new RegExp('^```' + lang + '\\n([\\s\\S]*?)^```', 'gm'))].map((m) => m[1]);

/** Runs `dt guide …` and returns the exit code with what it printed (the guide needs none of the CLI's adapters). */
async function runGuide(...args: string[]): Promise<{ code: number; out: string; err: string }> {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(['guide', ...args], { out: (l) => out.push(l), err: (l) => err.push(l) }, {} as CliDeps);
    return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('dt guide topics', () => {
    const parsed = parseGuide(guide);

    test('--all prints docs/guide.md', async () => {
        expect(await runGuide('--all')).toEqual({ code: 0, out: guide.trimEnd(), err: '' });
    });

    test('every ## and ### heading has a topic, and every topic a unique name and a non-empty section', async () => {
        const headings = guide.replace(/^```[\s\S]*?^```/gm, '').match(/^#{2,3} .+$/gm)!;
        expect(parsed.topics.map((t) => `${'#'.repeat(t.level)} ${t.title}`)).toEqual(headings);
        expect(new Set(parsed.topics.map((t) => t.name)).size).toBe(parsed.topics.length);
        for (const t of parsed.topics) {
            const r = await runGuide(t.name);
            expect(r.code).toBe(0);
            expect(r.out).toBe(t.text);
            expect(r.out.startsWith(`${'#'.repeat(t.level)} ${t.title}\n\n`)).toBe(true);
            expect(r.out.split('\n').length).toBeGreaterThan(2);
            expect(r.out).not.toContain('<!-- topic:');
        }
    });

    test('a ## topic includes its ### topics, a ### topic only itself', async () => {
        const dsl = (await runGuide('dsl')).out;
        expect(dsl).toContain('### Command requirements');
        expect(dsl).not.toContain('## Generated TypeScript');
        const requires = (await runGuide('requires')).out;
        expect(requires).not.toContain('### Command changes');
    });

    test('without a topic, prints the intro, change loop and grouped topic names within 2,500 characters', async () => {
        const r = await runGuide();
        expect(r.code).toBe(0);
        expect(r.out.startsWith(`${parsed.intro}\n\n${CHANGE_LOOP}\n\n## Topics\n`)).toBe(true);
        expect(r.out).toContain('`npx dt show <Aggregate>.<command>`');
        expect(r.out).toContain('e.g. `npx dt show Order.confirm`');
        expect(r.out).not.toContain('## Quick reference');
        expect(r.out.length + 1).toBeLessThanOrEqual(2500); // include the CLI's trailing newline

        const [topics] = blocks('text', r.out);
        expect(topics.trimEnd().split('\n')).toHaveLength(parsed.topics.filter((t) => t.level === 2).length);
        expect(topics.trim().split(/[:,\n]\s*/)).toEqual(parsed.topics.map((t) => t.name));
        expect(topics).toContain('\nknowledge: mcp, publish\n');
        expect(topics).toContain('\neditors\n');
        const footer = r.out.split('\n').at(-1)!;
        for (const command of ['dt guide <topic>', 'dt guide <rule>', 'dt guide M010', 'dt guide quick', 'dt guide --all']) {
            expect(footer).toContain(`\`${command}\``);
        }
    });

    test('the quick reference example is a file that checks without any diagnostic and is formatted', async () => {
        const { code, out: quick } = await runGuide('quick');
        expect(code).toBe(0);
        expect(quick).toStartWith('## Quick reference\n\nThe syntax cheat sheet');
        const [example] = blocks('dt', quick);
        expect(example).toContain('aggregate');
        const a = await check({ 'library/loan.dt': example });
        expect(a.diagnostics).toEqual([]);
        expect(formatDomain(example)).toBe(example);
    });

    test('paired BP and DL examples are distributed through dt guide and stay in sync with their .dtes sources', async () => {
        const stormings: Storming[] = [];
        for (const [topic, file] of [
            ['storming-example-bp', 'storming-bp.dtes'],
            ['storming-example-dl', 'storming-dl.dtes'],
        ] as const) {
            const source = await readFile(path.join(import.meta.dir, '..', '..', '..', '..', 'docs', 'examples', file), 'utf8');
            const [example] = blocks('dtes', (await runGuide(topic)).out);
            expect(example).toBe(source);
            const a = await check({ [file]: example });
            expect(a.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
            expect(formatStorming(example)).toBe(example);
            stormings.push(a.stormings.stormings[0]!);
        }
        const facts = (s: (typeof stormings)[number]) => ({
            events: s.elements.filter((e) => e.kind === 'event').map((e) => e.id),
            timelines: s.elements
                .filter((e) => e.kind === 'timeline')
                .map((e) => ({ id: e.id, steps: e.steps.map((step) => (step.type === 'event' ? step.eventId : step.events.map((v) => v.eventId))) })),
        });
        expect(facts(stormings[0]!)).toEqual(facts(stormings[1]!));
    });

    test('an unknown topic is an error with a suggestion and the topics', async () => {
        const r = await runGuide('requries');
        expect(r.code).toBe(1);
        expect(r.out).toBe('');
        expect(r.err).toContain("did you mean 'requires'?");
        expect(r.err).toContain('workflow, layout, dsl');
        expect((await runGuide('requires', '--all')).code).toBe(1);
    });

    test('a rule code prints its row of the rules table and the topics that explain it', async () => {
        const r = await runGuide('m010');
        expect(r.code).toBe(0);
        expect(r.out).toContain('| M010 | state-specific fields');
        expect(r.out).toContain('`dt guide requires`');
        const m022 = await runGuide('M022');
        expect(m022.out).toContain('| M022 | (warning) a field of an event or error');
        expect(m022.out).toContain('Explained in: `dt guide requires`, `dt guide events`, `dt guide verified`.');
        const m025 = await runGuide('M025');
        expect(m025.out).toContain("| M025 | a context's description (`///` above `context X`) is written once");
        expect(m025.out).toContain('Explained in: `dt guide layout`, `dt guide names`, `dt guide modeling-practice`.');
        const m026 = await runGuide('M026');
        expect(m026.out).toContain('| M026 | (warning) a union has a variant with fields');
        expect(m026.out).toContain('Explained in: `dt guide unions`, `dt guide modeling-practice`.');
        const m027 = await runGuide('M027');
        expect(m027.out).toContain('| M027 | (warning) a field or parameter named `<stem>Id`');
        expect(m027.out).toContain('Explained in: `dt guide aggregates`, `dt guide modeling-practice`.');
        const m052 = await runGuide('M052');
        expect(m052.out).toContain('with requirements and outcome selection ignored. See M070');
        const m070 = await runGuide('M070');
        expect(m070.code).toBe(0);
        expect(m070.out).toContain('| M070 | (warning) a command can produce a concrete state value');
        expect(m070.out).toContain('`dt guide lifecycle-paths`');
    });

    test('the ways of working are topics of their language: storming-practice in storming, modeling-practice in dsl', async () => {
        const list = (await runGuide()).out;
        expect(list).toMatch(/^storming: .*\bstorming-practice\b/m);
        expect(list).toMatch(/^dsl: .*\bmodeling-practice\b/m);
        expect((await runGuide('storming')).out).toContain('### Event Storming with DomainTrail');
        expect((await runGuide('dsl')).out).toContain('### Modeling with DomainTrail');
        expect((await runGuide('storming-practice')).out.startsWith('### Event Storming with DomainTrail\n\n')).toBe(true);
        expect((await runGuide('modeling-practice')).out.startsWith('### Modeling with DomainTrail\n\n')).toBe(true);
        const workflow = (await runGuide('workflow')).out;
        expect(workflow).toContain('`dt guide storming-practice`');
        expect(workflow).toContain('`dt guide modeling-practice`');
    });

    test('lists mutation testing practice next to the command reference', async () => {
        expect((await runGuide()).out).toMatch(/\bmutate, mutate-practice\b/);
        const practice = await runGuide('mutate-practice');
        expect(practice.code).toBe(0);
        expect(practice.out).toStartWith('### Mutation testing in practice\n\n');
        expect(practice.out).toContain('dt mutate --only Admission.canEnter');
        expect(practice.out).toContain('git merge-base');
    });
});
