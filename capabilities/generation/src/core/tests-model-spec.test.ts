import { describe, expect, test } from 'bun:test';
import { checkSales, generateFromAnalysis } from '../test-helpers.js';

function modelEnsuresIds(source: string, command: string): string[] {
    const start = source.indexOf(`${command}: { create:`);
    const end = source.indexOf(' params:', start);
    const commandSource = start < 0 || end < 0 ? '' : source.slice(start, end);
    const checkStart = commandSource.lastIndexOf('checkIds:');
    const match = /ensures: \[([^\]]*)\]/.exec(commandSource.slice(checkStart));
    if (!match) throw new Error(`No generated ensures metadata for ${command}`);
    return [...match[1]!.matchAll(/'([^']+)'/g)].map((entry) => entry[1]!);
}

function validatorEnsuresIds(source: string, command: string, aggregate: string): string[] {
    const commandType = command[0]!.toUpperCase() + command.slice(1);
    const start = source.indexOf(`export function check${commandType}${aggregate}Ensures(`);
    if (start < 0) throw new Error(`No generated postcondition checker for ${aggregate}.${command}`);
    const end = source.indexOf(' {', start);
    const signature = source.slice(start, end);
    const match = /Postcondition<([\s\S]*?)>\s*\|\s*undefined/.exec(signature);
    return match ? [...match[1]!.matchAll(/'([^']+)'/g)].map((entry) => entry[1]!) : [];
}

function expectEnsuresIdsMatch(testsSource: string, domainSource: string, aggregate: string, command: string): void {
    expect(modelEnsuresIds(testsSource, command).sort()).toEqual(validatorEnsuresIds(domainSource, command, aggregate).sort());
}

describe('generated model specs', () => {
    test('emits a kind-aware spec with per-command availability and requirements', async () => {
        const checked = await checkSales(`
            id SiteId: UUID
            error MarkerError
            aggregate Site {
                id: SiteId
                state Active
                state Paused { reason: String }
                command pause(reason: String)
                kind Store {
                    marker: Int
                    create command openStore(id: SiteId) { outcome opened: -> Active changes id = id, marker = 0 }
                    on pause {
                        requires markerAllowed { marker >= 0 } else MarkerError
                        outcome paused: Active -> Paused changes reason = reason, marker
                    }
                }
            }
        `);
        expect(checked.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        const file = generateFromAnalysis(checked, {}, { dir: 'generated/tests' }).find((f) => f.path === 'generated/tests/Sales.ts')!;
        expect(file.content).toContain(
            `export const SiteModelSpec: testing.ModelBasedSpec<Sales.Site, Sales.Site['id'], ReturnType<typeof Sales.validateSiteTransition>, { pause: Sales.PauseSiteParams; openStore: Sales.OpenStoreSiteParams }, NonNullable<Parameters<typeof Sales.validateSiteTransition>[1]>, Sales.SiteTransition> = {`,
        );
        expect(file.content).toContain(`available: (aggregate) => aggregate !== undefined && Sales.canPauseSite(aggregate)`);
        expect(file.content).toContain(`states: ['Active', 'Paused'],`);
        expect(file.content).toContain(`kindOf: (aggregate) => aggregate.kind,`);
        expect(file.content).toContain(
            `pause: { create: false, kind: 'transition', sourceStates: ['Active'], outcomes: [{ name: 'paused', kind: 'Store', targetState: 'Paused', sourceStates: ['Active'], checkIds: { requires: ['Sales.Site:pause:requires:Store_markerAllowed'], ensures: [`,
        );
        expect(file.content).toContain(
            `openStore: { create: true, kind: 'create', sourceStates: [], outcomes: [{ name: 'opened', kind: 'Store', targetState: 'Active', sourceStates: [], checkIds: { requires: [], ensures: [`,
        );
        const domain = generateFromAnalysis(checked, {}, { dir: 'generated/tests' }).find((item) => item.path === 'Sales.ts')!;
        expectEnsuresIdsMatch(file.content, domain.content, 'Site', 'pause');
        expectEnsuresIdsMatch(file.content, domain.content, 'Site', 'openStore');
    });

    test('emits exactly validator postcondition IDs for named outcomes and frame-only outcomes without kinds', async () => {
        const checked = await checkSales(`
            id CartId: UUID
            event CartClosed { cartId: CartId }
            aggregate Cart {
                id: CartId
                initial Open
                state Open
                state Closed { note: String }
                create command start(id: CartId) { outcome opened: -> Open changes id = id }
                command close(note: String) {
                    outcome closed: Open -> Closed changes note = note emits CartClosed
                    ensures { emitted.CartClosed.cartId == after.id }
                }
                command keep() { outcome kept: Open -> Open }
            }
        `);
        expect(checked.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
        const files = generateFromAnalysis(checked, {}, { dir: 'generated/tests' });
        const tests = files.find((item) => item.path === 'generated/tests/Sales.ts')!.content;
        const domain = files.find((item) => item.path === 'Sales.ts')!.content;
        expectEnsuresIdsMatch(tests, domain, 'Cart', 'start');
        expectEnsuresIdsMatch(tests, domain, 'Cart', 'close');
        expectEnsuresIdsMatch(tests, domain, 'Cart', 'keep');
        expect(tests).not.toContain('kindOf: (aggregate) => aggregate.kind,');
        expect(modelEnsuresIds(tests, 'close')).toContain('Sales.Cart:close->closed.ensures');
        expect(modelEnsuresIds(tests, 'close')).not.toContain('Sales.Cart:close->closed->closed.ensures');
        expect(modelEnsuresIds(tests, 'keep')).toContain('Sales.Cart:keep->kept.unchanged.id');
        expect(modelEnsuresIds(tests, 'keep')).not.toContain('Sales.Cart:keep.ensures');
    });
});
