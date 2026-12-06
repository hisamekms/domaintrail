import { expect, test } from 'bun:test';
import { qualifiedName } from '../ids.js';
import { deliveryIdentity, obligationIdentity, questionIdentity } from './question-identity.js';

const route = { aggregate: qualifiedName('Billing.Order'), targetField: 'order', eventField: 'orderId', fromEmitter: true, emitterField: 'id', unique: true };
const delivery = deliveryIdentity('Billing.VoidOnCancel', 'Billing.Cancelled', 'Billing.Invoice:void', route);
const context = {
    topic: 'Billing.Invoice:pay~Billing.Order:cancel',
    first: 'Billing.Order:cancel',
    second: 'Billing.Invoice:pay',
    path: [delivery],
    cases: ['emitterFirst', ['sameInstance', 'Billing.Order', 'id', 'order'], 'Billing.Invoice:pay', [[null, 'Issued', 'Paid']]] as const,
};

test('compares full identities across ordered deliveries, joins, roles, cases and payloads', () => {
    const roles = new Map([
        ['invoice', 'Billing.Invoice'],
        ['order', 'Billing.Order'],
    ]);
    const original = questionIdentity('commitTime', context, roles, ['equal', 'balance|currency']);
    expect(original).toStartWith('dtq/1|commitTime|');
    const other = deliveryIdentity('Billing.OtherPolicy', 'Billing.Cancelled', 'Billing.Invoice:void', route);
    const alternatives = [
        questionIdentity('commitTime', { ...context, first: context.second, second: context.first }, roles, ['equal', 'balance|currency']),
        questionIdentity('commitTime', { ...context, path: [other] }, roles, ['equal', 'balance|currency']),
        questionIdentity('commitTime', { ...context, path: [delivery, other] }, roles, ['equal', 'balance|currency']),
        questionIdentity('commitTime', { ...context, path: [other, delivery] }, roles, ['equal', 'balance|currency']),
        questionIdentity(
            'commitTime',
            {
                ...context,
                path: [deliveryIdentity('Billing.VoidOnCancel', 'Billing.Cancelled', 'Billing.Invoice:void', { ...route, eventField: 'previousOrderId' })],
            },
            roles,
            ['equal', 'balance|currency'],
        ),
        questionIdentity(
            'commitTime',
            { ...context, path: [deliveryIdentity('Billing.VoidOnCancel', 'Billing.Cancelled', 'Billing.Invoice:void', { ...route, unique: false })] },
            roles,
            ['equal', 'balance|currency'],
        ),
        questionIdentity(
            'commitTime',
            { ...context, path: [deliveryIdentity('Billing.VoidOnCancel', 'Billing.OtherEvent', 'Billing.Invoice:void', route)] },
            roles,
            ['equal', 'balance|currency'],
        ),
        questionIdentity(
            'commitTime',
            { ...context, cases: ['emitterFirst', ['possiblyDifferent', 'Billing.Order', 'id', 'order'], 'Billing.Invoice:pay', [[null, 'Issued', 'Paid']]] },
            roles,
            ['equal', 'balance|currency'],
        ),
        questionIdentity('commitTime', context, roles, ['notEqual', 'balance|currency']),
        questionIdentity('commitTime', context, roles, ['equal', 'balance', 'currency']),
    ];
    expect(new Set([original, ...alternatives]).size).toBe(alternatives.length + 1);
});

test('only variants with the same target relation can share an obligation prompt', () => {
    const [, , competing, transitions] = context.cases;
    const possiblyDifferent = ['possiblyDifferent', 'Billing.Order', 'id', 'order'] as const;
    const payload = ['equal', 'balance'];
    for (const [kind, deliveries] of [
        ['commitTime', undefined],
        ['repeatedEffect', [delivery]],
    ] as const) {
        const same = obligationIdentity(kind, context, undefined, payload, deliveries);
        const different = obligationIdentity(
            kind,
            { ...context, cases: ['emitterFirst', possiblyDifferent, competing, transitions] },
            undefined,
            payload,
            deliveries,
        );
        expect(same.promptKey).not.toBe(different.promptKey);
        const oppositeOrder = obligationIdentity(
            kind,
            { ...context, first: context.second, second: context.first, cases: ['pathFirst', context.cases[1], competing, transitions] },
            undefined,
            payload,
            deliveries,
        );
        expect(same.promptKey).toBe(oppositeOrder.promptKey);
    }
});
