import { expect, test } from 'bun:test';
import { readdir, readFile } from 'node:fs/promises';
import { analyzeDomain } from '@domaintrail/modeling';
import { decisions, decisionSummary, emptyDecisions, questionSheet, requesterEvaluation, sheetText } from './decisions.js';

test('policy narrowing previews three lost routes and links to the complete JSON report', () => {
    const rows = ['Placed / Pending', 'Placed / Paid', 'Cancelled / Pending', 'Cancelled / Paid'];
    const report = {
        ...emptyDecisions,
        base: 'HEAD',
        policyNarrowing: [{ policy: 'Sales.RefundOnCancel', event: 'Sales.Cancelled', target: 'Sales.Invoice:refund', rows, rules: ['Sales.NoRefund'] }],
    };
    expect(decisionSummary(report, false)).toEqual([
        'decisions: 0 open, 1 reported, 0 answered (0 stated).',
        '  reported  Policy Sales.RefundOnCancel delivery narrowed · 4 routes lost · blocked under Sales.NoRefund',
        ...rows.slice(0, 3).map((row) => `    ${row}`),
        '    +1 more',
        'next: `dt check --base HEAD --json`',
    ]);
});

test('X4q groups order and path variants and names only fresh identities in mixed prompts', async () => {
    const fixture = new URL('../../../../test/fixtures/decisions-x4q/', import.meta.url);
    const files = (await readdir(fixture)).filter((name) => name.endsWith('.dt')).sort();
    const sources = await Promise.all(files.map(async (path) => ({ path, text: await readFile(new URL(path, fixture), 'utf8') })));
    const analysis = await analyzeDomain(sources);
    expect(analysis.model).toBeDefined();
    const current = { ...analysis, model: analysis.model! };
    const sheet = (asked?: ReadonlySet<string>, lang: 'en' | 'ja' = 'en') => {
        const options = { ask: true, lang };
        const requester = requesterEvaluation(asked);
        const report = decisions(current, options, undefined, undefined, requester);
        const json = questionSheet(current.model, report, requester, lang);
        return { json, text: sheetText(json, current.model, requester, options) };
    };
    const draft = sheet();
    const identities = draft.json.rows.map(({ identity }) => identity);
    expect(identities).toHaveLength(60);
    expect(new Set(identities).size).toBe(60);
    const bare = draft.text.join('\n').split('## For the developer')[0];
    const prompts = bare.match(/^ +(?:\d+\.|-) /gm) ?? [];
    expect(prompts).toHaveLength(33);
    const index = draft.json.rows.findIndex(({ identity }) => identity.includes('|skippedEffect|'));
    expect(index).toBeGreaterThanOrEqual(0);
    const prior = new Set(identities.filter((_, at) => at !== index));
    const annotated = sheet(prior);
    expect(annotated.json.rows.map(({ identity }) => identity)).toEqual(identities);
    expect(annotated.json.totals).toEqual({ new: 1, previouslyRecorded: 59 });
    expect(annotated.text[0]).toBe(`New: 1 prompts, 1 identities · Previously recorded, still open: ${prompts.length - 1} prompts, 59 identities`);
    const [fresh, recorded] = annotated.text.join('\n').split('## Previously recorded, still open');
    const question = draft.json.rows[index].text;
    expect(fresh).toContain(question);
    expect(fresh).toContain(`[New identities: #${index + 1}]`);
    expect(recorded).not.toContain(question);
    const japanese = sheet(prior, 'ja').text.join('\n').split('## 開発者向け')[0];
    expect(japanese).toContain('新規: 質問 1 件、識別子 1 件');
    expect(japanese).toContain(`[新規の識別子: #${index + 1}]`);
    expect(japanese).toContain('出庫済み');
    expect(japanese).toContain('「解除済み」の時刻');
    expect(japanese).toContain('「取消理由」');
    expect(japanese).not.toMatch(
        /Applies under|Predicate|Remaining conditions|Stock\.AllocationReleased|releasedAt|consumedAt|cancelledAt|\bs is Dispatched\b/,
    );
});
