import { expect, test } from 'bun:test';
import { analyzeDomain } from '@domaintrail/modeling';
import { predicateWording } from './question-wording.js';

test('requester wording lists all the alternatives of a grouped case', async () => {
    const analysis = await analyzeDomain([
        {
            path: 'review.dt',
            text: `context Review {
              enum Action { Approve Revise Withdraw }
              function blocked(action: Action): Bool? { match (action) { Approve | Revise => true, Withdraw => (null) } }
            }`,
        },
    ]);
    const expression = analysis.sourceModel!.fragments[0]!.functions[0]!.expr;
    const predicate = { expression, participants: new Map<string, string>() };
    const english = predicateWording(analysis.model!, predicate, 'en');
    const japanese = predicateWording(analysis.model!, predicate, 'ja');
    expect(english).toContain('for action in Approve or Revise');
    expect(english).toContain('for action in Withdraw, no value');
    expect(japanese).toContain('actionがApproveまたはReviseなら');
    expect(japanese).toContain('actionがWithdrawなら値なし');
});
