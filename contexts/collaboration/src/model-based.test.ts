import { describe, expect, test } from 'bun:test';
import { ModelBasedError, modelBased, pureAdapter, type ModelBasedOptions } from 'domaintrail/testing';
import { Collaboration } from './generated/index.js';
import { Collaboration as Contract } from './generated/tests/index.js';
import { declaredChecks, revisionCommands } from './domain/commands.js';
import { snapshotHash } from './domain/snapshot.js';
import { inCascadeOrder, triageCommands } from './domain/triage.js';

describe('Collaboration model-based tests', () => {
    test('runs Triage checks and real domain commands end to end', async () => {
        const checks: NonNullable<typeof Contract.TriageModelSpec.checks> = {
            requires: {
                record: {
                    inOrder: (aggregate: Collaboration.Triage, params: Collaboration.RecordTriageParams) => inCascadeOrder(aggregate.steps, params.step.stage),
                },
            },
        };
        const spec = { ...Contract.TriageModelSpec, checks };
        const details: Parameters<NonNullable<ModelBasedOptions['onRunDetails']>>[0][] = [];

        const report = await modelBased(spec, pureAdapter(triageCommands, spec), {
            property: 'sequences',
            seed: 45,
            runs: 200,
            maxCommands: 20,
            onRunDetails: (runDetails) => details.push(runDetails),
        });

        expect(details).toHaveLength(1);
        expect(details[0]?.property).toBe('sequences');
        expect(details[0]?.sequenceSteps).toBeGreaterThan(0);
        const triageTransitions = report.coverage.filter((item) => item.kind === 'transition' && /^(record|conclude|readdress|override)(\[|:)/.test(item.id));
        expect(triageTransitions.length).toBeGreaterThan(0);
        for (const item of triageTransitions) expect(item, `unverified Triage transition: ${item.id}`).toMatchObject({ status: 'verified' });
    });

    test('detects a wrongly wired Triage requirement check', async () => {
        const wrongChecks: NonNullable<typeof Contract.TriageModelSpec.checks> = {
            requires: { record: { inOrder: () => true } },
        };
        const spec = { ...Contract.TriageModelSpec, checks: wrongChecks };
        let failure: unknown;
        try {
            await modelBased(spec, pureAdapter(triageCommands, spec), {
                property: 'sequences',
                seed: 918,
                runs: 200,
                maxCommands: 20,
            });
        } catch (error) {
            failure = error;
        }
        expect(failure).toBeInstanceOf(ModelBasedError);
        const violations = (failure as ModelBasedError).mbt.violations;
        expect(violations.some((violation) => typeof violation === 'object' && violation !== null && 'kind' in violation && violation.kind === 'oracle')).toBe(
            true,
        );
    });

    test('Revision reports the vacuous reason when it has no transition commands', async () => {
        const checks: NonNullable<typeof Contract.RevisionModelSpec.checks> = {
            requires: {
                take: { hashMatchesFiles: (params) => snapshotHash(params.files) === params.contentHash },
                restore: { hashMatchesFiles: (params) => snapshotHash(params.files) === params.contentHash },
            },
            invariants: declaredChecks.Revision,
        };
        const spec = {
            ...Contract.RevisionModelSpec,
            commands: {
                take: {
                    ...Contract.RevisionModelSpec.commands.take,
                    params: Contract.RevisionModelSpec.commands.take.params.map((params) => {
                        const files = params.files.filter((file, index, all) => all.findIndex((candidate) => candidate.path === file.path) === index);
                        return { ...params, files, contentHash: snapshotHash(files) };
                    }),
                },
                restore: {
                    ...Contract.RevisionModelSpec.commands.restore,
                    params: Contract.RevisionModelSpec.commands.restore.params.map((params) => {
                        const files = params.files.filter((file, index, all) => all.findIndex((candidate) => candidate.path === file.path) === index);
                        return { ...params, files, contentHash: snapshotHash(files) };
                    }),
                },
            },
            checks,
        };

        let failure: unknown;
        try {
            await modelBased(spec, pureAdapter(revisionCommands, spec), { property: 'sequences', seed: 44, runs: 10, maxCommands: 8 });
        } catch (error) {
            failure = error;
        }
        expect(failure).toBeInstanceOf(ModelBasedError);
        expect((failure as Error).message).toContain('no transition commands were defined');
    });
});
