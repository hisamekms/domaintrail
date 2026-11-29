import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { anyOf, base } from './index.js';

describe('generated Int base arbitrary', () => {
    test('constructor contract inputs include fractions', () => {
        expect(fc.sample(anyOf('Int'), { seed: 42, numRuns: 100 }).some((value) => !Number.isInteger(value))).toBe(true);
    });

    test('never draws a fractional number', () => {
        fc.assert(
            fc.property(base('Int'), (value) => typeof value === 'number' && Number.isInteger(value)),
            { numRuns: 500 },
        );
    });
});
