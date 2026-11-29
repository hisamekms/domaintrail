import { describe, expect, test } from 'bun:test';
import { ModelBasedError, modelBased } from 'domaintrail/testing';
import { Sales as SalesTests } from '../generated/domain/tests/index.js';
import { orderModelAdapter, type OrderModelAdapterOptions } from './app/model-adapter.js';

async function expectMutantToFail(
    options: OrderModelAdapterOptions,
    seed: number,
    expected: { readonly property: 'sequences' | 'rejections'; readonly kind: string; readonly source: string },
): Promise<void> {
    let failure: unknown;
    try {
        await modelBased(SalesTests.OrderModelSpec, orderModelAdapter(options), { seed });
    } catch (error) {
        failure = error;
    }
    expect(failure, `mutant survived seed ${seed}`).toBeInstanceOf(ModelBasedError);
    if (!(failure instanceof ModelBasedError)) throw new Error(`mutant did not produce a ModelBasedError for seed ${seed}`);
    const modelError = failure;
    expect(modelError.mbt.property, `wrong property for seed ${seed}`).toBe(expected.property);
    expect(modelError.mbt.violations, `wrong violation for seed ${seed}`).toContainEqual(
        expect.objectContaining({ kind: expected.kind, source: expected.source }),
    );
}

describe('shop Order application model adapter', () => {
    test('passes both default model properties and verifies every reachable transition and check', async () => {
        const report = await modelBased(SalesTests.OrderModelSpec, orderModelAdapter());
        const transitionsAndOutcomes = report.coverage.filter((item) => item.kind === 'transition' || item.kind === 'outcome');
        const incomplete = transitionsAndOutcomes.filter((item) => item.status !== 'verified');
        // Order has no unreachable model transitions or checks: every source state is reachable and the default runs
        // exercise each branch. Keep this assertion explicit so new DSL checks cannot silently lose coverage.
        expect(incomplete).toEqual([]);
        const checks = report.coverage.filter((item) => item.kind === 'check');
        for (const item of checks) {
            if (item.id.includes(':requires:')) {
                expect(item.status).toBe('verified');
                expect(item.evidence!.held).toBeGreaterThan(0);
                expect(item.evidence!.enforced).toBeGreaterThan(0);
            } else {
                expect(item, `unverified Order check: ${item.id}`).toMatchObject({ status: 'verified' });
            }
        }
        expect(report.properties.sequences?.details.property).toBe('sequences');
        expect(report.properties.rejections?.details.property).toBe('rejections');
    }, 60_000);

    test('kills repository and rejected-command event mutants for seeds 1 through 10', async () => {
        for (const seed of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
            await expectMutantToFail({ dropItemsOnSave: true }, seed, {
                property: 'sequences',
                kind: 'persistence',
                source: 'saved aggregate equals command result',
            });
            await expectMutantToFail({ publishEventOnRejectedAddItem: true }, seed, {
                property: 'rejections',
                kind: 'rejection-side-effect',
                source: 'rejected command publishes no events',
            });
            await expectMutantToFail({ wrongConfirmedAtOnSave: true }, seed, {
                property: 'sequences',
                kind: 'persistence',
                source: 'saved aggregate equals command result',
            });
        }
    }, 120_000);
});
