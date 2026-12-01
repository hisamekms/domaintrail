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

test('X4q groups order and path variants and retains every exact row', async () => {
    const fixture = new URL('../../../../test/fixtures/decisions-x4q/', import.meta.url);
    const files = (await readdir(fixture)).filter((name) => name.endsWith('.dt')).sort();
    const sources = await Promise.all(files.map(async (path) => ({ path, text: await readFile(new URL(path, fixture), 'utf8') })));
    const analysis = await analyzeDomain(sources);
    expect(analysis.model).toBeDefined();
    const current = { ...analysis, model: analysis.model! };
    const sheet = (lang: 'en' | 'ja' = 'en') => {
        const options = { ask: true, lang };
        const requester = requesterEvaluation();
        const report = decisions(current, options, undefined, undefined, requester);
        const json = questionSheet(current.model, report, requester, lang);
        return { json, text: sheetText(json, current.model, requester, options) };
    };
    const draft = sheet();
    const identities = draft.json.rows.map(({ identity }) => identity);
    expect(draft.json.rows.filter(({ covers }) => !covers)).toHaveLength(60);
    expect(new Set(identities).size).toBe(identities.length);
    const timing = draft.json.items.find(({ topic }) => topic.id === 'Dispatch.Shipment.dispatch~Ordering.PurchaseOrder.cancelLine')?.questions[0];
    expect(timing?.text).toContain('entries and values in “出荷明細”');
    expect(timing?.text).toContain('units per line for “引当を出庫にする” from “引当明細”');
    expect(timing?.text).toContain('completes');
    expect(timing?.text).toContain('“出荷明細を外す”');
    expect(timing?.text).toContain('“明細の引当を解除する”');
    expect(timing?.text).toContain('(b) after follow-ups');
    expect(draft.text.join('\n')).toContain(timing!.text.split('\n')[1]);
    expect(draft.json.developer?.readiness).toContainEqual(expect.objectContaining({ kind: 'directAlternative', subject: 'Stock.Allocation:consume' }));
    expect(draft.text.join('\n')).toContain('“引当明細解除” would not reach “引当を戻す” (cannot be recorded in the model — quote the answer in your report)');
    const bare = draft.text.join('\n').split('## For the developer')[0];
    expect(bare.match(/^ +(?:\d+\.|-) /gm)).toHaveLength(20);
    expect(bare.match(/^ +\d+\) /gm)).toHaveLength(19);
    expect(draft.text.join('\n').length).toBeLessThanOrEqual(9_800);
    const japanese = sheet('ja').text.join('\n').split('## 開発者向け')[0];
    expect(japanese).toContain('出庫済み');
    expect(japanese).toContain('「解除済み」の時刻');
    expect(japanese).toContain('「取消理由」');
    expect(japanese).not.toMatch(
        /Applies under|Predicate|Remaining conditions|Stock\.AllocationReleased|releasedAt|consumedAt|cancelledAt|\bs is Dispatched\b/,
    );
});
