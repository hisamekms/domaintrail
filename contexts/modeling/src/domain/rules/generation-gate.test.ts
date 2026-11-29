import { expect, test } from 'bun:test';
import { checkSales } from '../../test-helpers.js';
import { generationGateDiagnostics } from './generation-gate.js';

async function checkTransition(transition: string) {
    const a = await checkSales(`id LineId: UUID
      aggregate Line {
        id: LineId
        state Issued
        state Paid
        state Cancelled
        command cancelLine() ${transition}
      }`);
    expect(a.diagnostics).toEqual([]);
    return generationGateDiagnostics(a.sourceModel!);
}

test('M029 quotes the written transition and suggests one transition per kept state', async () => {
    const transition = 'Issued|Paid -> Issued | Paid';
    expect(await checkTransition(transition)).toEqual([
        expect.objectContaining({
            code: 'M029',
            severity: 'error',
            message: `Transition '${transition}' of command 'cancelLine' has several target states; generation needs named outcomes with choice rules to tell which one applies.`,
            hint: "to keep the state, write one transition per state: 'Issued -> Issued, Paid -> Paid'",
        }),
    ]);
});

test('M029 suggests named outcomes when a source cannot keep its state', async () => {
    const diagnostics = await checkTransition('Issued -> Paid | Cancelled');
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.hint?.split('\n')).toEqual([
        'use named outcomes and replace each … with the condition for that outcome:',
        '{',
        '  outcome toPaid: Issued -> Paid select { … }',
        '  outcome toCancelled: Issued -> Cancelled select { … }',
        '}',
        'see: dt guide kinds',
    ]);
});

test('M029 suggests only named outcomes when a target is outside the source set', async () => {
    const diagnostics = await checkTransition('Issued | Paid -> Issued | Paid | Cancelled');
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.hint?.split('\n')).toEqual([
        'use named outcomes and replace each … with the condition for that outcome:',
        '{',
        '  outcome toIssued: Issued | Paid -> Issued select { … }',
        '  outcome toPaid: Issued | Paid -> Paid select { … }',
        '  outcome toCancelled: Issued | Paid -> Cancelled select { … }',
        '}',
        'see: dt guide kinds',
    ]);
});
