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
    expect(a.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    return generationGateDiagnostics(a.sourceModel!);
}

test('M029 quotes the state references and gives both options when the states can stay the same', async () => {
    const diagnostics = await checkTransition('Issued|Paid -> // explanation\n Issued | Paid');
    expect(diagnostics).toEqual([
        expect.objectContaining({
            code: 'M029',
            severity: 'error',
            message:
                "Transition 'Issued | Paid -> Issued | Paid' of command 'cancelLine' has several target states; generation needs named outcomes with choice rules to tell which one applies.",
        }),
    ]);
    expect(diagnostics[0]?.hint).toContain("if no state changes: 'Issued -> Issued, Paid -> Paid'; otherwise use named outcomes:");
    expect(diagnostics[0]?.hint).toContain('outcome toPaid: Issued | Paid -> Paid select { … }');
});

test('M029 only suggests named outcomes when the source and target sets differ', async () => {
    const diagnostics = await checkTransition('Issued | Paid -> Issued | Paid | Cancelled');
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.hint).not.toContain('if no state changes');
    expect(diagnostics[0]?.hint).toContain('outcome toCancelled: Issued | Paid -> Cancelled select { … }');
});

test('a duplicate target alone does not trigger M029', async () => {
    expect(await checkTransition('Issued -> Paid | Paid')).toEqual([]);
});

test('the named-outcome hint prunes grouped states to the sources and target of each outcome', async () => {
    const diagnostics = await checkTransition(`Issued -> Issued | Paid, Paid -> Paid
        ensures { match (after) { Issued | Paid => match (before) { Issued | Paid => true } } }`);
    const hint = diagnostics[0]?.hint;
    expect(hint).toContain('ensures { match (after) { Issued => match (before) { Issued => true } } }');
    expect(hint).toContain('ensures { match (after) { Paid => match (before) { Paid => true } } }');
    expect(hint).toContain('ensures { match (after) { Paid => match (before) { Issued => true } } }');
});
