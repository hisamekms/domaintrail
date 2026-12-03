import { expect, test } from 'bun:test';
import { qualifiedName, questionIdentity } from '@domaintrail/modeling';
import { sameWordingChanges, wordingKey } from './question-wording-match.js';

test('same wording tolerates only declaration changes on the same follow-up path', () => {
    type Context = Parameters<typeof questionIdentity>[1];
    type Step = NonNullable<Context['path']>[number];
    const step: Step = ['Sales.OnCancel', 'Sales.Cancelled', 'Shipping.Parcel:hold', null, null, []];
    const context: Context = {
        topic: 'Sales.Order.cancel~Shipping.Parcel.send',
        first: 'Sales.Order:cancel',
        second: 'Shipping.Parcel:send',
        path: [step],
    };
    const initial = questionIdentity('admission', context);
    const key = (identity: string) => wordingKey(identity, 'May it still go ahead?');
    const changed = questionIdentity('admission', {
        ...context,
        path: [
            [
                step[0],
                step[1],
                step[2],
                'automatic',
                [qualifiedName('Shipping.Parcel'), 'order', 'orderId', true, null, null],
                [['Shipping.Held', null, null, null, null]],
            ],
        ],
    });
    expect(key(changed)).toBe(key(initial));
    expect(sameWordingChanges(initial, changed)).toEqual(['binding status', 'route', 'emissions']);
    const other: Step = ['Sales.OnCancelAgain', step[1], step[2], null, null, []];
    for (const identity of [
        questionIdentity('admission', { ...context, path: [step, other] }),
        questionIdentity('admission', { ...context, path: [other] }),
        questionIdentity('admission', { ...context, cases: ['pathFirst', ['unknown'], 'Shipping.Parcel:hold', []] }),
        questionIdentity('admission', context, new Map([['subject', 'parcel']])),
        questionIdentity('admission', context, undefined, ['changed side effect']),
    ]) {
        expect(key(identity)).not.toBe(key(initial));
    }
});
