import { expect, test } from 'bun:test';
import { decisionSummary, emptyDecisions } from './decisions.js';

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
