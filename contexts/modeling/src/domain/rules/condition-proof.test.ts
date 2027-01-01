import { expect, test } from 'bun:test';
import { all, any, contradiction, EQUAL, GREATER, LESS, ProofBudget, ProofLimit, UNIT, type Formula, type Term } from './condition-proof.js';

const term = (id: number): Term => ({ id, finite: [false, true] });
const yes: Term = { id: 0, constant: true };
const set = (value: Term, truth: boolean, reason: string): Formula => ({
    k: 'relation',
    left: value,
    right: truth ? yes : { id: -1, constant: false },
    mask: EQUAL,
    reason,
});
const assume = (formula: Formula) => ({ formula, holds: true });
const incompatibleChoices = (p: Term, q: Term) => [true, false].flatMap((a) => [true, false].map((b) => any(set(p, a, 'connected'), set(q, b, 'connected'))));

test('refutes a connected component without combining its branches with independent choices', () => {
    const independent = Array.from({ length: 20 }, (_, i) => any(set(term(2 * i + 10), true, 'independent'), set(term(2 * i + 11), true, 'independent')));
    const connected = incompatibleChoices(term(1), term(2));
    expect(contradiction([...independent, ...connected].map(assume), new ProofBudget(700))).toEqual(['connected']);
    expect(contradiction(independent.map(assume), new ProofBudget(700))).toBeUndefined();
});

test('keeps choices connected through an asserted pair', () => {
    const p = term(1);
    const q = term(2);
    const a = term(3);
    const b = term(4);
    const choices = [true, false].flatMap((truth) => [
        any(set(p, true, 'p holds'), set(a, truth, 'p holds')),
        any(set(q, false, 'q does not hold'), set(b, truth, 'q does not hold')),
    ]);
    const pair: Formula = { k: 'relation', left: p, right: q, mask: EQUAL, reason: 'p equals q' };
    expect(new Set(contradiction([pair, ...choices].map(assume), new ProofBudget()))).toEqual(new Set(['p holds', 'q does not hold', 'p equals q']));
});

test('propagates a series of forced alternatives within the work budget without using split depth', () => {
    const x: Term = { id: 1, step: UNIT };
    const bound = (n: number, mask: number): Formula => ({
        k: 'relation',
        left: x,
        right: { id: n + 2, constant: BigInt(n) * UNIT },
        mask,
        reason: 'a bound on x',
    });
    const belowZero = bound(0, LESS);
    const forced = Array.from({ length: 150 }, (_, i) => any(belowZero, bound(i + 1, GREATER | EQUAL)));
    expect(contradiction([bound(0, GREATER | EQUAL), ...forced].map(assume), new ProofBudget())).toBeUndefined();
});

test('rechecks earlier choices after a forced alternative narrows their terms', () => {
    const p = term(1);
    const q = term(2);
    const gate = term(3);
    const conditions = [
        any(set(p, true, 'first choice'), set(q, true, 'first choice')),
        any(set(p, true, 'second choice'), set(q, false, 'second choice')),
        any(set(gate, false, 'forced choice'), set(p, false, 'forced choice')),
        set(gate, true, 'gate holds'),
    ];
    expect(new Set(contradiction(conditions.map(assume), new ProofBudget()))).toEqual(
        new Set(['first choice', 'second choice', 'forced choice', 'gate holds']),
    );
});

test('groups many unresolved choices that share a term within the work budget', () => {
    const common = set(term(1), true, 'shared alternative');
    const choices = Array.from({ length: 100 }, (_, i) => any(common, set(term(i + 2), true, 'local alternative')));
    expect(contradiction(choices.map(assume), new ProofBudget())).toBeUndefined();
});

test('ends a hard connected search within the work budget', () => {
    const holes = Array.from({ length: 4 }, (_, i) => Array.from({ length: 5 }, (_, j) => term(i * 5 + j + 1)));
    const places = holes[0].map((_, j) => any(...holes.map((hole) => set(hole[j], true, 'a pigeon needs a hole'))));
    const capacities = holes.flatMap((hole) =>
        hole.flatMap((p, i) => hole.slice(i + 1).map((q) => any(set(p, false, 'one per hole'), set(q, false, 'one per hole')))),
    );
    const pigeonhole = all(...places, ...capacities);
    expect(() => contradiction([assume(pigeonhole)], new ProofBudget())).toThrow(ProofLimit);
    expect(contradiction([assume(pigeonhole)], new ProofBudget(1_000_000))).toBeDefined();
    expect(contradiction([pigeonhole, ...incompatibleChoices(term(21), term(22))].map(assume), new ProofBudget())).toEqual(['connected']);
});
