import { describe, expect, test } from 'bun:test';
import { exprModelIndex, semanticIROf } from '@domaintrail/modeling';
import { checkSales, generateFromAnalysis } from '../test-helpers.js';
import { hintsOf } from './tests.js';

describe('contract test hints', () => {
    test('reads value and length bounds from a primitive invariant through the IR', async () => {
        const analysis = await checkSales('primitive NumberCode: Int { value in 1..9 } primitive TextCode: String { 3 == value.length }');
        expect(analysis.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        const number = analysis.model!.elements.find((element) => element.name === 'NumberCode');
        const text = analysis.model!.elements.find((element) => element.name === 'TextCode');
        if (!number || number.kind !== 'primitive' || !text || text.kind !== 'primitive') throw new Error('primitive missing');
        const irIndex = exprModelIndex(semanticIROf(analysis), analysis.model!);

        expect(hintsOf([...number.invariants, ...text.invariants], irIndex)).toEqual({ ge: 1, le: 9, minLength: 3, maxLength: 3 });
    });

    test('uses list length bounds from the aggregate and the applicable state', async () => {
        const analysis = await checkSales(`
            id OrderId: UUID
            aggregate Order {
                id: OrderId
                lines: String[0..20]
                invariant maxLines { lines.length < 9 }
                state Draft
                state Placed { invariant minLines { 5 < lines.length } }
                state Fixed { invariant exactLines { 3 == lines.length } }
                state Conflicting { invariant tooManyLines { lines.length > 8 } }
            }
        `);
        expect(analysis.diagnostics.filter((d) => d.severity === 'error')).toEqual([
            expect.objectContaining({ code: 'M061', message: expect.stringContaining("'Order.Conflicting' admit no value") }),
        ]);
        const source = generateFromAnalysis(analysis, {}, { dir: 'tests' }).find((f) => f.path === 'tests/_inputs.ts')!.content;
        expect(source).toMatch(/DraftOrder: \(\) => .*lines: testing\.many\(testing\.cast<string>\(scalar\.String\), 0, 8\)/);
        expect(source).toMatch(/PlacedOrder: \(\) => .*lines: testing\.many\(testing\.cast<string>\(scalar\.String\), 6, 8\)/);
        expect(source).toMatch(/FixedOrder: \(\) => .*lines: testing\.many\(testing\.cast<string>\(scalar\.String\), 3, 3\)/);
        expect(source).toMatch(/ConflictingOrder: \(\) => .*lines: testing\.many\(testing\.cast<string>\(scalar\.String\), 0, 20\)/);
    });

    test('uses each union variant’s own list length bounds', async () => {
        const analysis = await checkSales(`
            union Delivery {
                Parcel { items: String[0..20] invariant minimum { items.length >= 6 } }
                Letter { items: String[0..20] invariant maximum { items.length <= 2 } }
            }
        `);
        expect(analysis.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        const source = generateFromAnalysis(analysis, {}, { dir: 'tests' }).find((f) => f.path === 'tests/_inputs.ts')!.content;
        expect(source).toMatch(/fc\.constant\('Parcel' as const\), items: testing\.many\(testing\.cast<string>\(scalar\.String\), 6, 20\)/);
        expect(source).toMatch(/fc\.constant\('Letter' as const\), items: testing\.many\(testing\.cast<string>\(scalar\.String\), 0, 2\)/);
    });

    test('uses list length bounds from the applicable aggregate kind and state', async () => {
        const analysis = await checkSales(`
            id SiteId: UUID
            aggregate Site {
                id: SiteId
                lines: String[0..20]
                invariant maxLines { lines.length <= 10 }
                kind Store { invariant storeLines { lines.length >= 3 } }
                kind Center { invariant centerLines { lines.length >= 5 } }
            }
            id OrderId: UUID
            aggregate Order {
                id: OrderId
                lines: String[0..20]
                invariant maxLines { lines.length <= 10 }
                state Placed { invariant placedLines { lines.length >= 4 } }
                kind Retail {
                    invariant retailLines { lines.length <= 6 }
                    create command placeRetail(id: OrderId, lines: String[0..20]) { outcome placed: -> Placed changes id, lines }
                }
                kind Wholesale {
                    invariant wholesaleLines { lines.length >= 8 }
                    create command placeWholesale(id: OrderId, lines: String[0..20]) { outcome placed: -> Placed changes id, lines }
                }
            }
        `);
        expect(analysis.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        const source = generateFromAnalysis(analysis, {}, { dir: 'tests' }).find((f) => f.path === 'tests/_inputs.ts')!.content;
        expect(source).toMatch(/StoreSite: \(\) => .*lines: testing\.many\(testing\.cast<string>\(scalar\.String\), 3, 10\)/);
        expect(source).toMatch(/CenterSite: \(\) => .*lines: testing\.many\(testing\.cast<string>\(scalar\.String\), 5, 10\)/);
        expect(source).toMatch(/RetailPlacedOrder: \(\) => .*lines: testing\.many\(testing\.cast<string>\(scalar\.String\), 4, 6\)/);
        expect(source).toMatch(/WholesalePlacedOrder: \(\) => .*lines: testing\.many\(testing\.cast<string>\(scalar\.String\), 8, 10\)/);
    });
});
