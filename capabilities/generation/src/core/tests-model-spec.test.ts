import { describe, expect, test } from 'bun:test';
import { checkSales, generateFromAnalysis } from '../test-helpers.js';

describe('generated model specs', () => {
    test('emits a kind-aware spec with per-command availability and requirements', async () => {
        const checked = await checkSales(`
            id SiteId: UUID
            aggregate Site {
                id: SiteId
                state Active
                state Paused { reason: String }
                command pause(reason: String)
                kind Store {
                    marker: Int
                    create command openStore(id: SiteId) { outcome opened: -> Active changes id = id, marker = 0 }
                    on pause { outcome paused: Active -> Paused changes reason = reason, marker }
                }
            }
        `);
        expect(checked.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        const file = generateFromAnalysis(checked, {}, { dir: 'generated/tests' }).find((f) => f.path === 'generated/tests/Sales.ts')!;
        expect(file.content).toContain(
            `export const SiteModelSpec: testing.ModelBasedSpec<Sales.Site, Sales.Site['id'], ReturnType<typeof Sales.validateSiteTransition>, { pause: Sales.PauseSiteParams; openStore: Sales.OpenStoreSiteParams }, NonNullable<Parameters<typeof Sales.validateSiteTransition>[1]>, Sales.SiteTransition> = {`,
        );
        expect(file.content).toContain(`available: (aggregate) => aggregate !== undefined && Sales.canPauseSite(aggregate)`);
    });
});
