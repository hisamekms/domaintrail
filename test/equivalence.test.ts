import { describe, expect, mock, test } from 'bun:test';
import { equivalent } from 'domaintrail/testing';

describe('equivalent', () => {
    test('compares each combination once on both sides in candidate order', () => {
        const model = mock((action: 'Approve' | 'Revise', ready: boolean, score: number) => ({ action, state: [ready, score] }));
        const reference = mock((action: 'Approve' | 'Revise', ready: boolean, score: number) => ({ state: [ready, score], action }));
        const calls: Parameters<typeof model>[] = [
            ['Approve', true, 0],
            ['Approve', true, 1],
            ['Approve', false, 0],
            ['Approve', false, 1],
            ['Revise', true, 0],
            ['Revise', true, 1],
            ['Revise', false, 0],
            ['Revise', false, 1],
        ];
        expect(
            equivalent({
                model,
                reference,
                inputs: [
                    ['Approve', 'Revise'],
                    [true, false],
                    [0, 1],
                ] as const,
            }),
        ).toBe(8);
        expect(model.mock.calls).toEqual(calls);
        expect(reference.mock.calls).toEqual(calls);
    });

    test('compares parameterless functions once', () => {
        const model = mock(() => 1);
        const reference = mock(() => 1);
        expect(equivalent({ model, reference, inputs: [] })).toBe(1);
        expect(model).toHaveBeenCalledTimes(1);
        expect(reference).toHaveBeenCalledTimes(1);
    });

    test('reports counts and only the first five differences', () => {
        const model = mock((n: number) => n + 10);
        const reference = mock((n: number) => (n === 0 ? 10 : -n));
        expect(() => equivalent({ model, reference, inputs: [[0, 1, 2, 3, 4, 5, 6]] })).toThrow(
            new Error(
                [
                    'equivalent found 6 differences across 7 combinations.',
                    '  arguments [ 1 ]: model returned 11, reference returned -1',
                    '  arguments [ 2 ]: model returned 12, reference returned -2',
                    '  arguments [ 3 ]: model returned 13, reference returned -3',
                    '  arguments [ 4 ]: model returned 14, reference returned -4',
                    '  arguments [ 5 ]: model returned 15, reference returned -5',
                ].join('\n'),
            ),
        );
        expect(model).toHaveBeenCalledTimes(7);
        expect(reference).toHaveBeenCalledTimes(7);
    });

    test('distinguishes nested null and undefined and accepts a typed custom comparison', () => {
        const model = () => ({ value: [null] });
        const reference = () => ({ value: [undefined] });
        expect(() => equivalent({ model, reference, inputs: [] })).toThrow('model returned { value: [ null ] }, reference returned { value: [ undefined ] }');
        expect(equivalent({ model, reference, inputs: [], equal: (a, b) => a.value.length === b.value.length })).toBe(1);
    });

    for (const side of ['model', 'reference'] as const) {
        test(`reports arguments and preserves the cause when ${side} throws`, () => {
            const cause = new Error('broken');
            const ok = (_value: string) => true;
            const fail = (_value: string): never => {
                throw cause;
            };
            expect(() => equivalent({ model: ok, reference: ok, [side]: fail, inputs: [['Approve']] })).toThrow(
                expect.objectContaining({ message: `equivalent: ${side} threw for arguments [ 'Approve' ].`, cause }),
            );
        });
    }

    test('validates empty inputs and combination limits before calling either side', () => {
        const fn = mock((_a: number, _b: number) => true);
        const thousand = Array.from({ length: 1_000 }, (_, index) => index);
        expect(() => equivalent({ model: fn, reference: fn, inputs: [[0], []] })).toThrow('empty candidate list for parameter 2');
        expect(() => equivalent({ model: fn, reference: fn, inputs: [thousand, thousand] })).toThrow('1000000 combinations, exceeding the limit of 100000');
        expect(() =>
            equivalent({
                model: fn,
                reference: fn,
                inputs: [
                    [0, 1],
                    [2, 3],
                ],
                maxCombinations: 3,
            }),
        ).toThrow('4 combinations, exceeding the limit of 3');
        expect(fn).not.toHaveBeenCalled();
        expect(
            equivalent({
                model: fn,
                reference: fn,
                inputs: [
                    [0, 1],
                    [2, 3],
                ],
                maxCombinations: 4,
            }),
        ).toBe(4);
    });
});

// Checked by the repository type check.
function _checkInputs(model: (approved: boolean, action: 'Approve' | 'Revise') => boolean): void {
    equivalent({ model, reference: model, inputs: [[false, true], ['Approve']] });
    // @ts-expect-error one candidate list is required for each parameter
    equivalent({ model, reference: model, inputs: [[false, true]] });
    // @ts-expect-error an extra candidate list has no parameter
    equivalent({ model, reference: model, inputs: [[false, true], ['Approve'], [0]] });
    // @ts-expect-error candidates must belong to the corresponding parameter type
    equivalent({ model, reference: model, inputs: [[false, true], ['Withdraw']] });
    // @ts-expect-error the reference must accept the model's arguments
    equivalent({ model, reference: (_approved: boolean, _action: number) => false, inputs: [[false], ['Approve']] });
}
