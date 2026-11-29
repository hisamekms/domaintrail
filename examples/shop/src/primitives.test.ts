import { expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { Sales as SalesDomain } from '../generated/domain/index.js';
import { arbitraries as salesArbitraries } from '../generated/domain/tests/Sales.js';
import { makeQuantity } from './domain/primitives.js';

test('Int primitive constructors reject fractions', () => {
    expect(makeQuantity(1.5)).toEqual({ ok: false, error: { type: 'Sales.InvalidQuantity', value: 1.5, invariant: 'integer' } });
    expect(SalesDomain.checkQuantity(1.5)).toEqual(['integer']);
});

test('generated Int primitive and field arbitraries draw integers only', () => {
    const a = salesArbitraries();
    fc.assert(fc.property(a.Quantity, Number.isInteger), { numRuns: 500 });
    fc.assert(
        fc.property(a.OrderItem, (item) => Number.isInteger(item.quantity)),
        { numRuns: 500 },
    );
});
