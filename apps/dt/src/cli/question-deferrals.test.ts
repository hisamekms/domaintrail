import { expect, test } from 'bun:test';
import { analyzeDomain, formatDomain, questionIdentity } from '@domaintrail/modeling';
import { deferralKey, deferralMatches, undecidedDeclarations } from './question-deferrals.js';

test('undecided uses ordered aspects and narrows by policy, event and written field', async () => {
    const source = {
        path: 'model.dt',
        text: `context Example {
            id ItemId: UUID
            aggregate Item {
                id: ItemId
                amount: Int
                total: Int
                state Pending
                create command createItem(id: ItemId) -> Pending changes id = id, amount = 0, total = 0
                command first() Pending -> Pending emits Happened
                command second() Pending -> Pending changes amount = 1
            }
            event Happened {}
            policy Follow when Happened -> Item.second
            policy Other when Happened -> Item.second
            undecided AllAspects {
                between Item.first -> Item.second
                about admission, outcome, followUpFailure step Follow, repeatedEffect target Item.amount, equalValue
                said "No decision." on 2026-12-03
            }
            undecided about {
                between Item.first -> Item.second
                about followUpFailure step Happened
                said "Still undecided." on 2026-12-03
            }
        }`,
    };
    const { model, diagnostics } = await analyzeDomain([source]);
    expect(diagnostics.filter(({ code }) => code === 'M050')).toEqual([]);
    expect(formatDomain(source.text)).toContain('  undecided about {\n    between Item.first -> Item.second\n    about followUpFailure step Happened');
    const [declaration, event] = undecidedDeclarations(model);
    expect(declaration?.name).toBe('AllAspects');
    expect(event?.name).toBe('about');
    const context = { first: 'Example.Item:first', second: 'Example.Item:second', topic: 'Example.Item.first~Example.Item.second' };
    const delivery = ['Example.Follow', 'Example.Happened', context.second, null, null, []];
    const other = ['Example.Other', 'Example.Happened', context.second, null, null, []];
    const attempts = [[[context.second, null, 'Pending', 'Pending', null], [], []]];
    const id = (kind: Parameters<typeof questionIdentity>[0], payload?: unknown) => questionIdentity(kind, context, undefined, payload);
    const matches = (identity: string, deferral = declaration) => {
        const row = deferralKey(identity);
        return !!row && deferralMatches(deferral!, row.selection);
    };
    for (const identity of [
        id('admission'),
        id('outcome'),
        id('commitTime', ['timing']),
        id('previewWindow', ['window']),
        id('previewDelivery', [delivery, [], [], []]),
        id('skippedEffect', [delivery, attempts]),
        id('lostReaction', [delivery, attempts]),
        id('repeatedEffect', [[delivery, other], context.second, ['amount'], attempts]),
        id('equalValue', ['predicate', 'amount', attempts]),
    ])
        expect(matches(identity)).toBe(true);
    for (const identity of [
        id('review'),
        id('externalLostReaction', [delivery, attempts]),
        id('previewDelivery', [other, [], [], []]),
        id('repeatedEffect', [[delivery, other], context.second, ['total'], attempts]),
        questionIdentity('admission', { ...context, first: context.second, second: context.first }),
    ])
        expect(matches(identity)).toBe(false);
    expect(matches(id('previewDelivery', [other, [], [], []]), event)).toBe(true);
    expect(deferralKey(id('previewDelivery', [other, [], [], []]))?.key).not.toBe(deferralKey(id('previewDelivery', [delivery, [], [], []]))?.key);
    expect(deferralKey(id('previewWindow', ['window']))?.key).not.toBe(deferralKey(id('outcome'))?.key);
});
