import { expect, test } from 'bun:test';
import type { Obligation } from '@domaintrail/modeling';
import { obligationChanges } from './question-review.js';

test('obligation wording is compared within the same subject and item', () => {
    const before: Obligation = { kind: 'equalValue', subject: { aggregate: 'Sales.Invoice', fields: ['amount'] }, detail: 'Old wording', closable: true };
    const after = { ...before, detail: 'New wording' };
    expect(obligationChanges([before], [after])).toEqual([{ kind: 'obligation', change: 'changed', before, after }]);
});
