import { expect, setDefaultTimeout, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliDeps, decisions, runCli } from '@domaintrail/dt';
import {
    analyzeDomain,
    commandId,
    policyQuestions,
    questionAnswers,
    questionOccurrences,
    ruleObservations,
    type DeclarationDiff,
    type PreviewCoverage,
} from '@domaintrail/modeling';
import { workspaceDirs } from '@domaintrail/workspace';
import Ajv from 'ajv';

// Base reviews build Git fixtures and run check, ask and show against both revisions on busy CI hosts.
setDefaultTimeout(30_000);

const ORDER = `context Ordering {
  id OrderId: UUID
  event OrderCancelled { orderId: OrderId }
  aggregate Order {
    id: OrderId
    state Placed
    state Cancelled
    create command place(id: OrderId) -> Placed changes id = id
    command cancel() Placed -> Cancelled
      emits OrderCancelled
  }
}
`;
const SHIPMENT = `context Dispatch {
  id ShipmentId: UUID
  aggregate Shipment {
    id: ShipmentId
    state Requested
    state Dispatched
    state Cancelled
    create command request(id: ShipmentId) -> Requested changes id = id
    command dispatch() Requested -> Dispatched
    command cancel() Requested -> Cancelled
  }
  policy CancelShipmentOnOrderCancelled when Ordering.OrderCancelled -> Shipment.cancel
}
`;
async function run(...args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(args, { out: (line) => out.push(line), err: (line) => err.push(line) }, cliDeps());
    return { code, out, err };
}

async function runDecisions(...args: string[]) {
    const result = await run(...args, '--json');
    const document = JSON.parse(result.out[0]!);
    expect(document).toHaveProperty('decisions');
    return { ...result, out: [JSON.stringify(document.decisions)] };
}

function runAsk(checkArgs: string[], ...args: string[]) {
    return run(...checkArgs.map((arg) => (arg === 'check' ? 'ask' : arg)), ...args);
}

async function showTopics(checkArgs: string[]) {
    const result = await runDecisions(...checkArgs);
    const report: ReturnType<typeof decisions> = JSON.parse(result.out[0]!);
    const topics = new Set([...report.topicResults.map(({ topic }) => topic), ...(report.review?.topics.map(({ id }) => id) ?? [])]);
    const results = await Promise.all([...topics].map((topic) => run(...checkArgs.flatMap((arg) => (arg === 'check' ? ['show', topic, '--full'] : [arg])))));
    return { ...result, out: results.flatMap(({ out }) => out) };
}

async function expectReportSchema(report: Record<string, unknown>) {
    const schema = JSON.parse(await readFile(join(import.meta.dir, '../schema/decisions.schema.json'), 'utf8'));
    const shapes = schema.definitions;
    interface Shape {
        $ref?: string;
        oneOf?: Shape[];
        anyOf?: Shape[];
        const?: unknown;
        if?: Shape;
        then?: Shape;
        else?: Shape;
        not?: Shape;
        additionalProperties?: boolean;
        enum?: unknown[];
        type?: string;
        required?: string[];
        properties?: Record<string, Shape>;
        dependencies?: Record<string, string[]>;
        items?: Shape;
        minItems?: number;
        maxItems?: number;
        minimum?: number;
        pattern?: string;
    }
    const matches = (value: unknown, shape: Shape): boolean => {
        try {
            check(value, shape);
            return true;
        } catch {
            return false;
        }
    };
    const check = (value: unknown, shape: Shape): void => {
        if (shape.$ref) {
            let target = schema;
            for (const key of shape.$ref.slice(2).split('/')) target = target[key];
            return check(value, target);
        }
        const alternatives = shape.oneOf ?? shape.anyOf;
        if (alternatives) {
            const count = alternatives.filter((alternative) => matches(value, alternative)).length;
            if (shape.oneOf) expect(count).toBe(1);
            else expect(count).toBeGreaterThan(0);
        }
        if (shape.if) {
            const branch = matches(value, shape.if) ? shape.then : shape.else;
            if (branch) check(value, branch);
        }
        if (shape.not) expect(matches(value, shape.not)).toBe(false);
        if ('const' in shape) expect(value).toBe(shape.const);
        if (shape.enum) expect(shape.enum).toContain(value);
        if (shape.type === 'null') expect(value).toBeNull();
        for (const key of shape.required ?? []) expect(value).toHaveProperty(key);
        if (shape.type === 'object' || shape.properties) {
            expect(value).toBeObject();
            for (const [key, child] of Object.entries(value as object)) {
                if (shape.additionalProperties === false) expect(shape.properties).toHaveProperty(key);
                const property = shape.properties?.[key];
                if (property) check(child, property);
            }
            for (const [key, dependencies] of Object.entries(shape.dependencies ?? {})) {
                if (key in (value as object)) for (const dependency of dependencies) expect(value).toHaveProperty(dependency);
            }
        }
        if (shape.type === 'array' || shape.items) {
            if (!Array.isArray(value)) throw new Error('Expected an array');
            if (shape.minItems) expect(value.length).toBeGreaterThanOrEqual(shape.minItems);
            if (shape.maxItems) expect(value.length).toBeLessThanOrEqual(shape.maxItems);
            if (shape.items) for (const child of value) check(child, shape.items);
        }
        if (shape.type === 'string' || shape.type === 'boolean') expect(typeof value).toBe(shape.type);
        if (shape.pattern) expect(value).toMatch(new RegExp(shape.pattern));
        if (shape.type === 'integer') expect(typeof value === 'number' && Number.isInteger(value) && value >= (shape.minimum ?? -Infinity)).toBe(true);
    };
    check(report, report.onlyOpen ? shapes.openReport : 'items' in report ? shapes.sheet : shapes.report);
}

async function showValidator(kind: 'command' | 'function') {
    const [decisions, show] = await Promise.all(
        ['decisions', `show-${kind}`].map(async (name) => JSON.parse(await readFile(join(import.meta.dir, `../schema/${name}.schema.json`), 'utf8'))),
    );
    // The decisions schema uses Draft 7 conditionals whose types are declared in their enclosing schemas.
    const ajv = new Ajv({ strictTypes: false });
    ajv.addSchema(decisions);
    const validate = ajv.compile(show);
    return (output: unknown) => {
        if (!validate(output)) throw new Error(ajv.errorsText(validate.errors));
    };
}

test('dt check shows both orders until the model removes the conflict', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-questions-'));
    try {
        await writeFile(join(root, 'ordering.dt'), ORDER);
        const shipment = join(root, 'dispatch.dt');
        await writeFile(shipment, SHIPMENT);
        const args = ['-r', root, 'check'];
        const topic = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
        const compact = await run('-r', root, 'show', topic);
        expect(compact.out).toContain('  Dispatch.Shipment.dispatch → Ordering.Order.cancel · admission open | outcome open');
        expect(compact.out.join('\n')).toContain('may “cancel” still go ahead');
        expect(compact.out).not.toContain('  findings:');
        expect(compact.out.at(-1)).toBe('Add --full for findings and rule evidence.');
        await expectReportSchema(JSON.parse((await runDecisions(...args, '--only-open')).out[0]!));
        const listed = await run('-r', root, 'show', 'Dispatch.Shipment.dispatch~Ordering.Order.cancel', '--full');
        expect(listed.code).toBe(0);
        expect(listed.err).toEqual([]);
        expect(listed.out[0]).toBe('“dispatch” / “cancel” [Dispatch.Shipment.dispatch~Ordering.Order.cancel]');
        const listing = listed.out.join('\n');
        expect(listing).toContain('Should “cancel” still be allowed then?');
        expect(listing).toContain('Should “dispatch” still be allowed then?');
        expect(listing).toContain('Also reached directly via “dispatch”');
        expect(listed.out).toContain('  findings:');
        const scenario = listed.out.find((line) => line.includes('from “Requested” to “Dispatched” [Requested -> Dispatched]'))!.trim();
        const check = await run(...args);
        expect(check.out).toEqual([
            '2 file(s) checked: 0 error(s), 0 warning(s).',
            'decisions: 4 open, 0 reported, 0 answered (0 stated).',
            '  open      Dispatch.Shipment.dispatch~Ordering.Order.cancel  4 items',
            'next: `dt ask` for the open decisions.',
        ]);
        const config = join(root, 'domaintrail.jsonc');
        for (const context of ['Dispatch', 'Ordering']) {
            await writeFile(config, JSON.stringify({ rules: { contexts: { [context]: { level: 'questions', open: 'fail' } } } }));
            expect((await run(...args)).code).toBe(1);
            expect((await runAsk(args)).code).toBe(0);
        }
        await rm(config);
        const json = await runDecisions(...args);
        expect(json.code).toBe(0);
        const question = {
            policy: 'Dispatch.CancelShipmentOnOrderCancelled',
            event: 'Ordering.OrderCancelled',
            aggregate: 'Dispatch.Shipment',
            command: 'cancel',
            after: 'dispatch',
            pairs: [{ from: 'Requested', to: 'Dispatched', acceptedStates: ['Requested'] }],
            emittedBy: [{ aggregate: 'Ordering.Order', command: 'cancel', file: 'ordering.dt', line: 9 }],
            runByPolicies: [],
            topic: { id: 'Dispatch.Shipment.dispatch~Ordering.Order.cancel', label: '“dispatch” / “cancel”' },
            initiators: { competing: { aggregate: 'Dispatch.Shipment', command: 'dispatch' }, emitting: { aggregate: 'Ordering.Order', command: 'cancel' } },
            file: 'dispatch.dt',
            line: 12,
            policyLabel: 'CancelShipmentOnOrderCancelled',
            scenario,
        };
        const report = JSON.parse(json.out[0]!);
        await expectReportSchema(report);
        expect(report).toMatchObject({ questions: [question], totals: { topics: 1, scenarios: 1, items: 4 } });
        const finding = report.questions[0].findings[0];
        expect(finding.edge).toMatchObject({
            emitter: { id: 'Ordering.Order:cancel' },
            emissions: [{ id: 'Ordering.Order:cancel', from: 'Placed', to: 'Cancelled' }],
            binding: { status: 'application' },
        });
        expect(finding.paths).toHaveLength(1);
        const path = finding.paths[0];
        expect(path).toMatchObject({ kind: 'direct', edges: [], targetRelation: { kind: 'unknown' } });
        expect(
            report.findingGroups.map(({ first, second, question, status }: (typeof report.findingGroups)[number]) => [first, second, question, status]),
        ).toEqual([
            ['Dispatch.Shipment:dispatch', 'Ordering.Order:cancel', 'admission', 'open'],
            ['Dispatch.Shipment:dispatch', 'Ordering.Order:cancel', 'outcome', 'open'],
            ['Ordering.Order:cancel', 'Dispatch.Shipment:dispatch', 'admission', 'open'],
            ['Ordering.Order:cancel', 'Dispatch.Shipment:dispatch', 'outcome', 'open'],
        ]);
        const sheet = JSON.parse((await runAsk(args, '--json')).out[0]!);
        await expectReportSchema(sheet);
        expect(sheet.items).toMatchObject([{ topic: question.topic, paths: ['Also reached directly via “dispatch”'] }]);
        expect(sheet.items[0]).not.toHaveProperty('directSteps');
        expect(sheet.items[0].questions).toHaveLength(2);
        expect(sheet.items[0].questions[0]).toEqual({
            text: 'After “dispatch”, may “cancel” still go ahead, and what should happen if both succeed?',
            identities: [expect.stringMatching(/^dtq\/1\|admission\|/), expect.stringMatching(/^dtq\/1\|outcome\|/)],
            itemIds: report.findingGroups
                .slice(0, 2)
                .map(({ id }: { id: string }) => id)
                .sort(),
        });

        await writeFile(shipment, SHIPMENT.replace('Requested -> Cancelled', 'Requested | Dispatched -> Cancelled'));
        const clean = await runDecisions(...args);
        expect(clean.code).toBe(0);
        expect(JSON.parse(clean.out[0]!)).toEqual({
            categories: { open: [], reported: [], answered: 0, stated: 0, failing: 0 },
            prunedPaths: [],
            reactionAssumptions: [],
            questions: [],
            findingGroups: [],
            topicResults: [],
            unmatchedRules: [],
            totals: { topics: 0, scenarios: 0, items: 0 },
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('model and storming errors take precedence over configured open decisions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-decisions-errors-'));
    try {
        await writeFile(join(root, 'ordering.dt'), ORDER);
        await writeFile(join(root, 'dispatch.dt'), SHIPMENT);
        await writeFile(join(root, 'domaintrail.jsonc'), '{"rules":{"contexts":{"Dispatch":{"level":"questions","open":"fail"}}}}');
        const checkArgs = ['-r', root, 'check'];
        commitBaseline(root);
        const persistent = await run(...checkArgs, '--base', 'HEAD');
        expect(persistent.code).toBe(0);
        expect(persistent.out).toContain('decisions: 4 open, 0 reported, 0 answered (0 stated).');
        expect(persistent.out).toContain('  open      4 items outside this change');
        expect((await runAsk(checkArgs, '--base', 'HEAD')).code).toBe(0);
        expect((await run('-r', root, 'generate', 'ts')).code).toBe(0);

        for (const [file, source] of [
            ['wrong.dt', 'context Wrong { value V { key: Missing } }'],
            ['wrong.dtes', 'storming Wrong { event Missing { ref Ordering.Unknown } }'],
        ] as const) {
            await writeFile(join(root, file), source);
            const check = await run(...checkArgs, '--json');
            expect(check.code).toBe(2);
            expect(JSON.parse(check.out[0]!)).toMatchObject({ summary: { errors: 1 }, decisions: { categories: { failing: 4 } } });
            expect((await run(...checkArgs)).out.at(-1)).toBe('next: fix errors first.');
            const invalidBase = await run(...checkArgs, '--base', 'missing-base', '--json');
            expect(invalidBase.code).toBe(2);
            expect(JSON.parse(invalidBase.out[0]!)).toMatchObject({ summary: { errors: 1 }, error: "Unknown Git revision 'missing-base'." });
            const ask = await runAsk(checkArgs);
            expect(ask.code).toBe(2);
            expect(ask.out).toEqual([]);
            await rm(join(root, file));
        }

        expect((await run(...checkArgs, '--fail-on-topics')).code).toBe(3);
        expect((await runAsk(checkArgs, '--lang', 'fr')).code).toBe(3);
        expect((await run('-r', root, 'show', 'Missing~Topic')).code).toBe(1);

        await writeFile(join(root, 'domaintrail.jsonc'), '{"rules":{"contexts":{"Missing":"questions"}}}');
        expect((await run(...checkArgs)).code).toBe(3);
        await writeFile(join(root, 'wrong.dt'), 'context Wrong { value V { key: Missing } }');
        const invalidContexts = await run(...checkArgs, '--base', 'HEAD', '--json');
        expect(invalidContexts.code).toBe(2);
        expect(JSON.parse(invalidContexts.out[0]!)).toMatchObject({
            summary: { errors: 1 },
            error: expect.stringContaining("'rules.contexts' names unknown contexts: Missing"),
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt check omits an all-off topic and keeps a topic with an active target or emitter', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-question-levels-'));
    try {
        await writeFile(join(root, 'ordering.dt'), ORDER);
        await writeFile(join(root, 'dispatch.dt'), SHIPMENT);
        const config = join(root, 'domaintrail.jsonc');
        const args = ['-r', root, 'check'];
        const defaultReport = await runDecisions(...args);
        expect(defaultReport.code).toBe(0);

        await writeFile(config, JSON.stringify({ rules: { default: 'off' } }));
        const off = await runDecisions(...args);
        expect(off.code).toBe(0);
        expect(off.err).toEqual(['note: omitted 1 topic at rule level off.']);
        const report = JSON.parse(off.out.join('\n'));
        const omittedTopics = { count: 1, ids: ['Dispatch.Shipment.dispatch~Ordering.Order.cancel'] };
        expect(report).toMatchObject({ totals: { topics: 0, scenarios: 0, items: 0 }, questions: [], findingGroups: [], topicResults: [], omittedTopics });
        await expectReportSchema(report);
        const sheet = await runAsk(args, '--json');
        expect(sheet.code).toBe(0);
        expect(sheet.err).toEqual(off.err);
        expect(JSON.parse(sheet.out.join('\n'))).toEqual({ items: [], rows: [], omittedTopics });
        await expectReportSchema(JSON.parse(sheet.out.join('\n')));
        const hidden = await run('-r', root, 'show', omittedTopics.ids[0], '--json');
        expect(hidden.code).toBe(1);
        expect(JSON.parse(hidden.out[0]!)).toEqual({ error: `Decision topic '${omittedTopics.ids[0]}' is hidden by the rule level (off).` });

        for (const contexts of [{ Ordering: 'questions' }, { Dispatch: 'questions' }, { Dispatch: 'tests' }]) {
            await writeFile(config, JSON.stringify({ rules: { default: 'off', contexts } }));
            expect(await runDecisions(...args)).toEqual(defaultReport);
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt check --base treats topics enabled by a config edit as introduced', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-question-enabled-'));
    try {
        const config = join(root, 'domaintrail.json');
        await writeFile(join(root, 'ordering.dt'), ORDER);
        await writeFile(join(root, 'dispatch.dt'), SHIPMENT);
        await writeFile(config, '{ "rules": { "default": "off" } }');
        commitBaseline(root);
        // The working tree now prefers the JSONC file over the JSON file at the revision.
        await writeFile(join(root, 'domaintrail.jsonc'), '{ "rules": { "default": "questions" } }');
        const result = await runDecisions('-r', root, 'check', '--base', 'HEAD');
        expect(result.code).toBe(0);
        expect(result.err).toContain("note: rules configuration at 'HEAD' differs from the working tree.");
        const report = JSON.parse(result.out[0]!);
        const id = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
        expect(report.questions).toMatchObject([{ topic: { id, scope: 'introduced' } }]);
        expect(report.omittedTopics).toEqual({ count: 1, ids: [id] });
        await expectReportSchema(report);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt check --base treats topics hidden by a local config edit as removed', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-question-disabled-'));
    try {
        const config = join(root, 'team.jsonc');
        const local = join(root, 'team.local.jsonc');
        await writeFile(join(root, 'ordering.dt'), ORDER);
        await writeFile(join(root, 'dispatch.dt'), SHIPMENT);
        await writeFile(config, '{ "rules": { "default": "off" } }');
        await writeFile(local, '{ "rules": { "contexts": { "Dispatch": "questions" } } }');
        commitBaseline(root);
        await writeFile(local, '{}');
        const result = await runDecisions('-r', root, '--config', config, 'check', '--base', 'HEAD');
        expect(result.code).toBe(0);
        expect(result.err).toContain("note: rules configuration at 'HEAD' differs from the working tree.");
        const report = JSON.parse(result.out[0]!);
        const id = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
        expect(report).toMatchObject({
            questions: [],
            gone: [{ question: { topic: { id } }, reason: 'rule-level-off' }],
            omittedTopics: { count: 1, ids: [id] },
        });
        expect(report.removedItems).toEqual(expect.arrayContaining([expect.objectContaining({ topic: id, status: 'open' })]));
        await expectReportSchema(report);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt check uses the declared business labels alongside the model names', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-labeled-questions-'));
    try {
        await writeFile(
            join(root, 'ordering.dt'),
            ORDER.replace('event OrderCancelled', 'event OrderCancelled "Order cancelled"')
                .replace('aggregate Order', 'aggregate Order "Purchase order"')
                .replace('command cancel()', 'command cancel() "Cancel order"')
                .replace('emits OrderCancelled', 'emits OrderCancelled when Placed -> Cancelled')
                .replace('  }', '    command revoke() "Revoke order" Placed -> Cancelled emits OrderCancelled\n  }'),
        );
        await writeFile(
            join(root, 'dispatch.dt'),
            SHIPMENT.replace('aggregate Shipment', 'aggregate Shipment "Parcel"')
                .replace('state Requested', 'state Requested "Awaiting dispatch"')
                .replace('state Dispatched', 'state Dispatched "With carrier"')
                .replace('command dispatch()', 'command dispatch() "Send parcel"')
                .replace('command cancel()', 'command cancel() "Cancel shipment"')
                .replace('policy CancelShipmentOnOrderCancelled', 'policy CancelShipmentOnOrderCancelled "Cancel the parcel after order cancellation"'),
        );
        const listed = await showTopics(['-r', root, 'check']);
        expect(listed.err).toEqual([]);
        expect(listed.out[0]).toContain('“Send parcel” / “Cancel order”');
        const listing = listed.out.join('\n');
        expect(listing).toContain('“Send parcel” / “Revoke order”');
        expect(listing).toContain('“Cancel the parcel after order cancellation” [Dispatch.CancelShipmentOnOrderCancelled]  dispatch.dt:12');
        expect(listing).toContain('“Send parcel” [Dispatch.Shipment.dispatch] moves “Parcel” from “Awaiting dispatch” to “With carrier”');
        expect(listing).toContain('“Cancel order” [Ordering.Order.cancel] or “Revoke order” [Ordering.Order.revoke]');
        expect(listing).toContain('Should “Cancel order” still be allowed then?');
        expect(listing).toContain('also in topic Dispatch.Shipment.dispatch~Ordering.Order.revoke');
        expect(listing).toContain('also in topic Dispatch.Shipment.dispatch~Ordering.Order.cancel');
        expect(listed.out.filter((line) => line === '  findings:')).toHaveLength(2);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt check reports kinds and competing-command policies without an emitter', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-kind-questions-'));
    const file = join(root, 'jobs.dt');
    const source = `context Jobs {
  id JobId: UUID
  event Timeout
  aggregate Job {
    id: JobId
    state Queued
    state Picked
    state Aborted
    command abort()
    kind Local {
      create command enqueue(id: JobId) { outcome queued: -> Queued changes id = id }
      command pick() { outcome picked: Queued -> Picked }
      on abort { outcome aborted: Queued -> Aborted }
    }
    kind Remote {
      create command receive(id: JobId) { outcome queued: -> Queued changes id = id }
      command take() { outcome taken: Queued -> Picked }
      on abort { outcome aborted: Queued | Picked -> Aborted }
    }
  }
  policy AbortJob when Timeout -> Job.abort
  policy PickJob when Timeout -> Job.pick
}
`;
    try {
        await writeFile(file, source);
        const args = ['-r', root, 'check'];
        const listed = await showTopics(args);
        expect(listed.err).toEqual([]);
        expect(listed.out.join('\n')).toContain('“pick” [Jobs.Job.pick; run by Jobs.PickJob] moves “Job” from “Queued” to “Picked” [Queued -> Picked]');
        expect(listed.out.join('\n')).toContain('No modeled emitter.');
        expect(listed.out.join('\n')).toContain('Should “Timeout” still be allowed then?');
        const output = JSON.parse((await runDecisions(...args)).out[0]!);
        await expectReportSchema(output);
        expect(output.questions.find(({ policy }: { policy: string }) => policy === 'Jobs.AbortJob').pairs).toEqual([
            { kind: 'Local', from: 'Queued', to: 'Picked', acceptedStates: ['Queued'] },
        ]);

        await writeFile(file, source.replace('event Timeout', 'event Timeout\n  event Ready').replace('\n}', '\n  policy PickReady when Ready -> Job.pick\n}'));
        expect((await showTopics(args)).out.join('\n')).toContain('run by Jobs.PickJob, Jobs.PickReady');

        const commonPick = source
            .replace('command abort()', 'state Started\n    command abort()\n    command pick()')
            .replace('command pick() {', 'on pick {')
            .replace(
                'on abort { outcome aborted: Queued | Picked',
                'on pick { outcome started: Queued | Picked -> Started }\n      on abort { outcome aborted: Queued | Picked',
            );
        await writeFile(file, commonPick);
        const multipleKinds = await showTopics(args);
        expect(multipleKinds.err).toEqual([]);
        expect(multipleKinds.out.join('\n')).toContain('[Queued -> Picked]');
        expect(multipleKinds.out.join('\n')).toContain('[Queued -> Started]');
        expect(multipleKinds.out.join('\n')).toContain('[Picked -> Started]');
        const multipleKindsJson = JSON.parse((await runDecisions(...args)).out[0]!);
        await expectReportSchema(multipleKindsJson);
        expect(multipleKindsJson.questions.find(({ policy }: { policy: string }) => policy === 'Jobs.AbortJob').pairs).toEqual([
            { kind: 'Local', from: 'Queued', to: 'Picked', acceptedStates: ['Queued'] },
            { kind: 'Remote', from: 'Queued', to: 'Started', acceptedStates: ['Queued', 'Picked'] },
            { kind: 'Remote', from: 'Picked', to: 'Started', acceptedStates: ['Queued', 'Picked'] },
        ]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('both help pages mention policy questions', async () => {
    expect((await run('--help')).out.join('\n')).toContain('dt ask');
    for (const name of ['check', 'ask', 'show']) {
        const help = (await run(name, '--help')).out.join('\n');
        for (const option of ['--base', '--json', '--lang']) expect(help).toContain(option);
    }
    expect((await run('questions')).code).not.toBe(0);
});

const policy = (name: string) => `  policy ${name} when Ordering.OrderCancelled -> Shipment.cancel`;
const withPolicies = (...policies: string[]) => SHIPMENT.replace(policy('CancelShipmentOnOrderCancelled'), policies.join('\n'));

function repository(root: string) {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString().trim();
    const commit = (message: string) =>
        git(
            '-c',
            'user.name=DomainTrail Test',
            '-c',
            'user.email=dt@example.test',
            '-c',
            'commit.gpgsign=false',
            'commit',
            '--allow-empty',
            '--quiet',
            '-m',
            message,
        );
    return { git, commit };
}

function commitBaseline(root: string) {
    const repo = repository(root);
    repo.git('init', '--quiet');
    repo.git('add', '.');
    repo.commit('baseline');
    return repo;
}

async function withLedgerWorkspace(
    testLedger: (fixture: {
        root: string;
        stateRoot: string;
        state: string;
        cacheRoot: string;
        dt: (...args: string[]) => Promise<{ code: number; out: string; err: string }>;
    }) => Promise<void>,
) {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'dt-ask-state-')));
    try {
        const root = join(dir, 'workspace');
        const stateRoot = join(dir, 'state');
        const env = { ...process.env, DOMAINTRAIL_STATE_DIR: stateRoot, XDG_CACHE_HOME: join(dir, 'cache'), LOCALAPPDATA: dir };
        await mkdir(root);
        await writeFile(join(root, 'ordering.dt'), ORDER);
        await writeFile(join(root, 'dispatch.dt'), SHIPMENT);
        const dt = async (...args: string[]) => {
            const proc = Bun.spawn([process.execPath, join(import.meta.dir, '../bin/dt.ts'), ...args], {
                cwd: dir,
                env,
                stdout: 'pipe',
                stderr: 'pipe',
            });
            const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
            return { code, out, err };
        };
        const { state, roots } = workspaceDirs(root, { env, platform: process.platform, home: dir });
        await testLedger({ root, stateRoot, state, cacheRoot: roots.cache, dt });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

test.each(['--asked', '--asked --record'])('dt ask %s leaves the filesystem alone when the default ledger is missing', async (flags) => {
    await withLedgerWorkspace(async ({ root, stateRoot, state, cacheRoot, dt }) => {
        const legacy = join(root, '.domaintrail');
        const marker = join(legacy, 'generated.json');
        const file = join(state, 'asked', 'no-base.json');
        await mkdir(legacy);
        await writeFile(marker, '{}\n');
        const missing = {
            code: 3,
            out: '',
            err: `Question ledger not found at ${file}. Record the first sheet with dt ask --record (without --asked), keeping any --base option.\n`,
        };
        const ask = () => dt('-r', root, 'ask', ...flags.split(' '));
        expect(await ask()).toEqual(missing);
        await rejects(stat(stateRoot), { code: 'ENOENT' });

        await mkdir(join(state, 'asked'), { recursive: true });
        expect(await ask()).toEqual(missing);
        expect(await readdir(state)).toEqual(['asked']);
        expect(await readdir(join(state, 'asked'))).toEqual([]);
        await rejects(stat(cacheRoot), { code: 'ENOENT' });
        expect(await readdir(legacy)).toEqual(['generated.json']);
        expect(await readFile(marker, 'utf8')).toBe('{}\n');
    });
});

test('dt ask uses the private workspace ledger, preserves stdout and supports cwd-relative files', async () => {
    await withLedgerWorkspace(async ({ root, state, dt }) => {
        const ask = (...args: string[]) => dt('-r', root, 'ask', ...args);
        const dir = join(state, 'asked');
        const file = join(dir, 'no-base.json');
        const plain = await ask();
        const json = await ask('--json');
        expect(await ask('--record')).toEqual({ ...plain, code: 0, err: `Recorded sheet 1 in ${file}\n` });
        expect(await ask('--record', '--json')).toEqual({ ...json, code: 0, err: `Recorded sheet 2 in ${file}\n` });
        expect(JSON.parse(await readFile(file, 'utf8')).scope.base).toBeNull();
        expect(JSON.parse(await readFile(join(state, 'workspace.json'), 'utf8'))).toEqual({ version: 1, path: root });
        if (process.platform !== 'win32') {
            expect((await stat(state)).mode & 0o777).toBe(0o700);
            expect((await stat(dir)).mode & 0o777).toBe(0o700);
            expect((await stat(file)).mode & 0o777).toBe(0o600);
        }
        const explicit = join(root, '..', 'explicit.json');
        expect(await ask('--record', 'explicit.json')).toEqual({ ...plain, code: 0, err: `Recorded sheet 1 in ${explicit}\n` });
        expect(await ask('--asked', '--json')).toEqual(await ask('--asked', 'explicit.json', '--json'));
        expect((await ask('--asked', '--record')).err).toBe(`Recorded sheet 3 in ${file}\n`);
        expect((await readdir(root)).sort()).toEqual(['dispatch.dt', 'ordering.dt']);

        await rm(root, { recursive: true });
        expect((await dt('session', 'prune', '--yes')).code).toBe(0);
        expect(await Bun.file(file).exists()).toBe(false);
        expect(await Bun.file(explicit).exists()).toBe(true);
    });
}, 30_000);

test('dt ask reads an explicit ledger and records to the default ledger', async () => {
    await withLedgerWorkspace(async ({ root, state, dt }) => {
        const ask = (...args: string[]) => dt('-r', root, 'ask', ...args);
        const explicit = join(root, '..', 'explicit.json');
        const file = join(state, 'asked', 'no-base.json');
        expect((await ask('--record', 'explicit.json')).code).toBe(0);
        const original = await readFile(explicit, 'utf8');
        const annotated = await ask('--asked', 'explicit.json', '--json');
        expect(annotated.code).toBe(0);
        expect(await ask('--asked', 'explicit.json', '--record', '--json')).toEqual({
            ...annotated,
            err: `Recorded sheet 1 in ${file}\n`,
        });
        expect(await readFile(explicit, 'utf8')).toBe(original);
        expect(JSON.parse(await readFile(file, 'utf8')).sheets.map(({ seq }: { seq: number }) => seq)).toEqual([1]);
    });
});

test('dt ask puts each resolved base in its own ledger', async () => {
    await withLedgerWorkspace(async ({ root, state, dt }) => {
        const { git, commit } = commitBaseline(root);
        const first = git('rev-parse', 'HEAD');
        commit('second baseline');
        const second = git('rev-parse', 'HEAD');
        for (const [ref, hash] of [
            ['HEAD^', first],
            ['HEAD', second],
        ] as const) {
            const file = join(state, 'asked', `${hash.slice(0, 12)}.json`);
            const result = await dt('-r', root, 'ask', '--base', ref, '--record');
            expect(result.code).toBe(0);
            expect(result.err).toBe(`Recorded sheet 1 in ${file}\n`);
            expect(JSON.parse(await readFile(file, 'utf8')).scope.base).toBe(hash);
        }
        expect((await readdir(join(state, 'asked'))).sort()).toEqual([first, second].map((hash) => `${hash.slice(0, 12)}.json`).sort());
    });
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('dt ask reports state root permission errors for both flags', async () => {
    await withLedgerWorkspace(async ({ root, stateRoot, state, dt }) => {
        await mkdir(stateRoot);
        try {
            for (const [flag, mode] of [
                ['--record', 0o500],
                ['--asked', 0o400],
            ] as const) {
                await chmod(stateRoot, mode);
                const result = await dt('-r', root, 'ask', flag);
                expect(result).toMatchObject({ code: 3, out: '' });
                expect(result.err.trimEnd().split('\n')).toHaveLength(1);
                expect(result.err).toContain(join(state, 'asked', 'no-base.json'));
                expect(result.err).toContain('EACCES');
                expect(result.err).toContain('. Set DOMAINTRAIL_STATE_DIR to a writable directory or pass a file to --record or --asked.\n');
            }
            expect((await dt('-r', root, 'ask', '--record', 'explicit.json')).code).toBe(0);
            expect((await dt('-r', root, 'ask', '--asked', 'explicit.json')).code).toBe(0);
        } finally {
            await chmod(stateRoot, 0o700);
        }
    });
});

test('dt ask keeps the workspace ownership error and its remedy when the default ledger exists', async () => {
    await withLedgerWorkspace(async ({ root, state, dt }) => {
        const ask = (...args: string[]) => dt('-r', root, 'ask', ...args);
        expect((await ask('--record')).code).toBe(0);
        const missingWorkspace = join(root, '..', 'gone');
        await writeFile(join(state, 'workspace.json'), JSON.stringify({ version: 1, path: missingWorkspace }));
        for (const flag of ['--asked', '--record']) {
            const result = await ask(flag);
            expect(result).toMatchObject({ code: 3, out: '' });
            expect(result.err).toContain(`${state} holds the files of ${missingWorkspace}, which no longer exists`);
            expect(result.err).toContain('`dt session prune --yes` removes them');
            expect(result.err).not.toContain('Set DOMAINTRAIL_STATE_DIR');
        }
    });
});

test.skipIf(process.platform === 'win32')('dt ask refuses links in the default ledger path', async () => {
    await withLedgerWorkspace(async ({ root, state, dt }) => {
        const dir = join(state, 'asked');
        const file = join(dir, 'no-base.json');
        const ask = (...args: string[]) => dt('-r', root, 'ask', ...args);
        expect((await ask('--record')).code).toBe(0);
        await rm(dir, { recursive: true });
        for (const linked of [dir, file]) {
            if (linked === file) await mkdir(dir);
            await symlink(root, linked);
            for (const flag of ['--asked', '--record']) {
                const result = await ask(flag);
                expect(result).toMatchObject({ code: 3, out: '' });
                expect(result.err).toBe(`Cannot use the question ledger at ${file}. ${linked} is a symbolic link: dt never writes through one.\n`);
            }
            await rm(linked);
        }
    });
});

test('dt check --base reports new, gone and touched scenarios from working tree edits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-base-questions-'));
    try {
        const shipment = join(root, 'dispatch.dt');
        await writeFile(join(root, 'ordering.dt'), ORDER);
        await writeFile(shipment, withPolicies(policy('Untouched'), policy('Gone'), policy('Touched')));
        commitBaseline(root);
        const args = ['-r', root, 'check'];
        const base = [...args, '--base', 'HEAD'];
        const unchanged = await runDecisions(...base);
        expect(unchanged.code).toBe(0);
        expect(JSON.parse(unchanged.out[0]!)).toMatchObject({
            base: 'HEAD',
            questions: [],
            gone: [],
            totals: { topics: 0, scenarios: 0, items: 0 },
            topicChanges: [],
        });
        const reportText = (await run(...base)).out.join('\n');
        expect(reportText).toContain('4 items outside this change');
        expect(reportText).not.toContain('cannot be stated yet');
        expect((await runAsk(base)).out).toEqual([
            'No open business questions for this change.',
            '',
            '## For the developer (not for the requester)',
            '',
            'Assumptions the model could make. Confirm each in code or the task before declaring it; otherwise leave it open.',
            '- The model cannot tell which “Shipment” the event “OrderCancelled” concerns. Record the binding only when code or the task states the target. Otherwise ask the requester.',
            '',
            '- 4 open items are outside this change. Leave them open unless answered.',
        ]);
        const unchangedSheet = JSON.parse((await runAsk(base, '--json')).out[0]!);
        await expectReportSchema(unchangedSheet);
        expect(unchangedSheet.persistent[0].orders[0].missingFacts).toHaveLength(1);
        expect(unchangedSheet.developer).toMatchObject({ missingFacts: unchangedSheet.persistent[0].orders[0].missingFacts, persistentOpenItems: 4 });
        expect(unchangedSheet.developer.readiness).toContainEqual(expect.objectContaining({ kind: 'binding' }));
        expect((await run(...args)).code).toBe(0);

        await writeFile(
            shipment,
            withPolicies(policy('Untouched'), policy('Touched').replace('Touched when', 'Touched "Changed label" when'), policy('Added')),
        );
        const output = await runDecisions(...base);
        expect(output.code).toBe(0);
        expect(output.err).toEqual([]);
        const diff = JSON.parse(output.out[0]!);
        await expectReportSchema(diff);
        expect(diff.base).toBe('HEAD');
        expect(diff.questions).toHaveLength(3);
        expect(diff.questions.every(({ topic }: { topic: { scope: string } }) => topic.scope === 'existing')).toBe(true);
        expect(diff.questions).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ policy: 'Dispatch.Untouched' }),
                expect.objectContaining({ policy: 'Dispatch.Touched', change: 'touched', touchedBy: [{ kind: 'policy', name: 'Dispatch.Touched' }] }),
                expect.objectContaining({ policy: 'Dispatch.Added', change: 'new' }),
            ]),
        );
        expect(diff.gone).toEqual([{ question: expect.objectContaining({ policy: 'Dispatch.Gone' }), reason: 'model-changed' }]);
        expect(diff.totals).toEqual({ topics: 1, scenarios: 3, items: 4 });
        expect(diff.affectedItemIds).toHaveLength(4);
        expect(diff.removedItems).toEqual([]);
        expect(diff.findingGroups[0].evidence).toHaveLength(2);
        const text = (await run(...base)).out.join('\n');
        expect(text).toContain('changed:');
        expect(text).toContain('1 topic  Dispatch.Shipment.dispatch~Ordering.Order.cancel');
        const topic = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
        const detailed = await run('-r', root, 'show', topic, '--base', 'HEAD', '--json');
        expect(detailed.code).toBe(0);
        const detailReport = JSON.parse(detailed.out[0]!);
        await expectReportSchema(detailReport);
        expect(detailReport).toMatchObject({ topic, review: { topics: [{ id: topic }] } });
        const details = (await run('-r', root, 'show', topic, '--base', 'HEAD', '--full')).out.join('\n');
        expect(details).toContain('[touched: policy Dispatch.Touched changed] “Changed label” [Dispatch.Touched]');
        expect(details).toContain('Gone (model changed): Dispatch.Gone');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt check --base tags introduced and existing topics in one requester list in both languages', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-scoped-questions-'));
    try {
        await writeFile(join(root, 'ordering.dt'), ORDER);
        const shipment = join(root, 'dispatch.dt');
        await writeFile(shipment, SHIPMENT);
        commitBaseline(root);
        await writeFile(shipment, SHIPMENT.replace('    command cancel()', '    command reroute() Requested -> Dispatched\n    command cancel()'));
        const args = ['-r', root, 'check', '--base', 'HEAD'];
        const introduced = 'Dispatch.Shipment.reroute~Ordering.Order.cancel';
        const existing = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
        for (const [lang, intro, newTag, existingTag] of [
            ['en', 'Ask every topic below.', 'new', 'existing, affected by this change'],
            ['ja', 'すべてのトピックを確認してください。', '新規', '今回の変更が影響する既存トピック'],
        ]) {
            const { code, out, err } = await runAsk(args, '--lang', lang);
            expect(code).toBe(0);
            expect(err).toEqual([]);
            expect(out[0]).toBe(intro);
            expect(out.filter((line) => /^\d+\. /.test(line))).toEqual(
                lang === 'ja'
                    ? [`1. 「reroute」 / 「cancel」 [${newTag}]`, `2. 「dispatch」 / 「cancel」 [${existingTag}]`]
                    : [`1. “reroute” / “cancel” [${newTag}]`, `2. “dispatch” / “cancel” [${existingTag}]`],
            );
            expect(
                out.filter((line) => /^ {3}\d+\. /.test(line) && !line.includes('If a follow-up step') && !line.includes('後続処理が実行されない場合')),
            ).toHaveLength(4);
        }
        const sheet = JSON.parse((await runAsk(args, '--json')).out[0]!);
        await expectReportSchema(sheet);
        expect(sheet.items.map(({ topic }: { topic: { id: string; scope: string } }) => [topic.id, topic.scope])).toEqual([
            [introduced, 'introduced'],
            [existing, 'existing'],
        ]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt check --base touches scenarios for emitter, competing and target declaration changes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-touched-questions-'));
    try {
        const ordering = join(root, 'ordering.dt');
        const shipment = join(root, 'dispatch.dt');
        await writeFile(ordering, ORDER);
        await writeFile(shipment, SHIPMENT);
        commitBaseline(root);
        const args = ['-r', root, 'check', '--base', 'HEAD'];
        for (const [order, dispatch, kind, name, command] of [
            [ORDER.replace('command cancel()', 'command cancel() "Cancel order"'), SHIPMENT, 'emitter', 'Ordering.Order', 'cancel'],
            [ORDER, SHIPMENT.replace('command dispatch()', 'command dispatch() "Dispatch"'), 'target', 'Dispatch.Shipment', 'dispatch'],
            [ORDER, SHIPMENT.replace('command cancel()', 'command cancel() "Cancel shipment"'), 'target', 'Dispatch.Shipment', 'cancel'],
            [ORDER.replace('      emits OrderCancelled\n', ''), SHIPMENT, 'emitter', 'Ordering.Order', 'cancel'],
        ] as const) {
            await writeFile(ordering, order);
            await writeFile(shipment, dispatch);
            const result = await run(...args);
            expect(result.code).toBe(0);
            expect(result.err).toEqual([]);
            expect(result.out).toContain('changed:');
            const report = JSON.parse((await runDecisions(...args)).out[0]!);
            expect(report.questions[0].touchedBy).toEqual([{ kind, name, commands: [command] }]);
            expect(report.questions[0].topic.affected).toMatchObject({ tier: 'strong' });
        }

        await writeFile(ordering, ORDER.replace('command cancel()', '/// Revised emitter docs\n    command cancel  ( ) /* inline */'));
        await writeFile(
            shipment,
            SHIPMENT.replace('command dispatch()', '/// Revised command docs\n    command dispatch  ()')
                .replace('policy CancelShipment', '/// Revised policy docs\n  policy  CancelShipment')
                .replace('when Ordering', '/* trigger */ when Ordering'),
        );
        const formattingOnly = await run(...args);
        expect(formattingOnly.code).toBe(0);
        expect(formattingOnly.err).toEqual([]);
        expect(formattingOnly.out).not.toContain('changed:');
        await rm(shipment);
        const topic = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
        const removed = await run(...args);
        expect(removed.code).toBe(0);
        expect(removed.out).toContain('changed:');
        expect(removed.out.at(-1)).toBe(`next: \`dt show ${topic} --base HEAD\``);
        const diff = JSON.parse((await runDecisions(...args)).out[0]!);
        await expectReportSchema(diff);
        expect(diff.removedItems).toHaveLength(4);
        expect(diff.removedFindings).toHaveLength(1);
        expect(diff.removedItems[0].evidence[0].findingId).toBe(diff.removedFindings[0].id);
        const gone = await run('-r', root, 'show', topic, '--base', 'HEAD', '--full');
        expect(gone.code).toBe(0);
        expect(gone.out.join('\n')).toContain('Gone (model changed): Dispatch.CancelShipmentOnOrderCancelled');

        await rm(ordering);
        const empty = await run(...args, '--json');
        expect(empty.code).toBe(3);
        expect(JSON.parse(empty.out[0]!)).toEqual({
            decisions: { review: { declarations: { schemaVersion: 5, entries: expect.any(Array) } } },
            renameTracking: { correspondences: [], ambiguous: [] },
            diagnostics: [],
            summary: { files: 0, errors: 0, warnings: 0 },
            error: expect.stringContaining('No .dt or .dtes files found'),
        });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}, 30_000);

test('dt check --base compares whole target and emitter aggregates and ignores unrelated aggregates', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-aggregate-questions-'));
    try {
        const ordering = join(root, 'ordering.dt');
        const shipment = join(root, 'dispatch.dt');
        const dispatch = SHIPMENT.replace(
            '  policy CancelShipmentOnOrderCancelled',
            '  id DepotId: UUID\n  aggregate Depot {\n    id: DepotId\n    create command register(id: DepotId) changes id = id\n  }\n  policy CancelShipmentOnOrderCancelled',
        );
        await writeFile(ordering, ORDER);
        await writeFile(shipment, dispatch);
        commitBaseline(root);
        const args = ['-r', root, 'check', '--base', 'HEAD'];

        await writeFile(shipment, dispatch.replace('command register(id: DepotId)', 'command register(id: DepotId) "Register depot"'));
        const unrelated = await runDecisions(...args);
        expect(unrelated.code).toBe(0);
        expect(unrelated.err).toEqual([]);
        expect(JSON.parse(unrelated.out[0]!)).toMatchObject({ questions: [], totals: { topics: 0, scenarios: 0, items: 0 } });

        await writeFile(shipment, dispatch.replace('command request(id: ShipmentId)', 'command request(id: ShipmentId) "Request shipment"'));
        const targetOnly = await run(...args);
        expect(targetOnly.code).toBe(0);
        expect(targetOnly.err).toEqual([]);
        expect(targetOnly.out).toContain('changed:');
        const weakSheet = (await runAsk(args)).out.join('\n');
        expect(weakSheet).toContain('[existing, affected by this change]');
        expect(weakSheet).toContain('may “cancel” still go ahead');
        expect(weakSheet).not.toContain('affected: weak');

        await writeFile(ordering, ORDER.replace('state Placed', 'state Placed "Order placed"'));
        const both = await runDecisions(...args);
        expect(both.code).toBe(0);
        expect(both.err).toEqual([]);
        const report = JSON.parse(both.out[0]!);
        await expectReportSchema(report);
        expect(report.questions).toEqual([
            expect.objectContaining({
                policy: 'Dispatch.CancelShipmentOnOrderCancelled',
                after: 'dispatch',
                change: 'touched',
                touchedBy: [
                    { kind: 'target', name: 'Dispatch.Shipment' },
                    { kind: 'emitter', name: 'Ordering.Order' },
                ],
            }),
        ]);
        expect(report.totals).toMatchObject({ topics: 1, scenarios: 1 });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt check --base orders strong before weak', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-question-tiers-'));
    try {
        const ordering = join(root, 'ordering.dt');
        const twoEmitters = ORDER.replace('aggregate Order {', 'aggregate Order "注文" {').replace(
            '    command cancel()',
            '    command cancelAgain() Placed -> Cancelled\n      emits OrderCancelled\n    command cancel()',
        );
        await writeFile(ordering, twoEmitters);
        await writeFile(join(root, 'dispatch.dt'), SHIPMENT);
        const { git } = commitBaseline(root);
        const base = git('rev-parse', 'HEAD');
        await writeFile(ordering, twoEmitters.replace('command cancelAgain()', 'command cancelAgain() "注文を取り消す"'));
        const args = ['-r', root, 'check', '--base', base];
        const strong = 'Dispatch.Shipment.dispatch~Ordering.Order.cancelAgain';
        const weak = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
        const sheet = await runAsk(args);
        expect(sheet.code).toBe(0);
        expect(sheet.err).toEqual([]);
        const english = sheet.out.join('\n');
        expect(english.match(/\[existing, affected by this change\]/g)).toHaveLength(2);
        expect(english.indexOf('“注文を取り消す”')).toBeLessThan(english.indexOf('“cancel”'));
        expect(english).not.toContain(strong);
        expect(english).not.toContain(weak);
        const japanese = (await runAsk(args, '--lang', 'ja')).out.join('\n');
        expect(japanese).toContain('「注文を取り消す」');
        expect(japanese).not.toContain('affected:');
        const report = JSON.parse((await runDecisions(...args)).out[0]!);
        expect(report.questions.map(({ topic }: { topic: { id: string; affected: { tier: string } } }) => [topic.id, topic.affected.tier])).toEqual([
            [strong, 'strong'],
            [weak, 'weak'],
        ]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt check --base reports missing repositories and revisions as exit 3', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-base-errors-'));
    try {
        await writeFile(join(root, 'ordering.dt'), ORDER);
        const args = ['-r', root, 'check', '--base', 'does-not-exist'];
        const outside = await run(...args);
        expect(outside.code).toBe(3);
        expect(outside.err.join('\n')).toContain('--base requires a Git repository');
        await writeFile(join(root, 'dispatch.dt'), SHIPMENT);
        commitBaseline(root);
        const unknown = await run(...args);
        expect(unknown.code).toBe(3);
        expect(unknown.err.join('\n')).toContain("Unknown Git revision 'does-not-exist'");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt check --base exits 2 when the model at the ref has a syntax error', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-base-syntax-'));
    try {
        const dispatch = join(root, 'dispatch.dt');
        await writeFile(join(root, 'ordering.dt'), ORDER);
        await writeFile(dispatch, 'context Dispatch {');
        commitBaseline(root);
        await writeFile(dispatch, SHIPMENT);
        const result = await run('-r', root, 'check', '--base', 'HEAD');
        expect(result.code).toBe(2);
        expect(result.out).toEqual([
            '2 file(s) checked: 0 error(s), 0 warning(s).',
            'Changed rules:',
            '  Comparison is incomplete because a snapshot has static errors.',
        ]);
        expect(result.err.join('\n')).toContain("The model at 'HEAD' has syntax errors");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt check --base matches workspace-relative sources in a repository subdirectory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-base-subdir-'));
    try {
        const workspace = join(root, 'workspace');
        await mkdir(workspace);
        await writeFile(join(root, 'dispatch.dt'), 'context Outside {');
        await writeFile(join(workspace, 'domaintrail.jsonc'), '{"language":1,"sources":["*.dt","*.dtes","*.model"]}');
        await writeFile(join(workspace, 'notes.model'), 'This is outside the model analysis, too.');
        await writeFile(join(workspace, 'ordering.dt'), ORDER);
        await writeFile(join(workspace, 'dispatch.dt'), SHIPMENT);
        commitBaseline(root);

        const args = ['-r', workspace, 'check', '--base', 'HEAD'];
        const unchanged = await runDecisions(...args);
        expect(unchanged.code).toBe(0);
        expect(unchanged.err).toEqual([]);
        expect(JSON.parse(unchanged.out[0]!)).toMatchObject({ questions: [], gone: [], totals: { topics: 0, scenarios: 0, items: 0 } });

        await writeFile(join(workspace, 'ordering.dt'), ORDER.replace('command cancel()', 'command cancel() "Cancel order"'));
        const edited = await runDecisions(...args);
        expect(edited.code).toBe(0);
        expect(edited.err).toEqual([]);
        const report = JSON.parse(edited.out[0]!);
        expect(report.questions).toEqual([expect.objectContaining({ file: 'dispatch.dt', change: 'touched' })]);
        expect(report.questions[0].emittedBy).toEqual([{ aggregate: 'Ordering.Order', command: 'cancel', file: 'ordering.dt', line: 9 }]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('shop report and ask sheet group opposite findings', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-shop-questions-'));
    try {
        const order = ORDER.replace('event OrderCancelled', 'event OrderCancelled "Order cancelled"')
            .replace('state Cancelled', 'state Shipped "Shipped"\n    state Cancelled')
            .replace('command cancel()', 'command cancel() "Cancel order"')
            .replace('emits OrderCancelled', 'emits OrderCancelled\n    command ship() "Mark order shipped" Placed -> Shipped')
            .replace('\n}', '\n  policy ShipOrder "Mark the dispatched order shipped" when Dispatch.ShipmentDispatched -> Order.ship\n}');
        const dispatch = SHIPMENT.replace(
            'id ShipmentId: UUID',
            'id ShipmentId: UUID\n  event ShipmentDispatched "Shipment dispatched" { shipmentId: ShipmentId }',
        )
            .replace('command dispatch() Requested -> Dispatched', 'command dispatch() "Dispatch shipment" Requested -> Dispatched emits ShipmentDispatched')
            .replace('command cancel()', 'command cancel() "Cancel shipment"');
        await writeFile(join(root, 'ordering.dt'), order);
        await writeFile(join(root, 'dispatch.dt'), dispatch);
        const args = ['-r', root, 'check'];
        const report = await run('-r', root, 'show', 'Dispatch.Shipment.dispatch~Ordering.Order.cancel', '--full');
        expect(report.code).toBe(0);
        expect(report.err).toEqual([]);
        expect(report.out.join('\n')).toMatchSnapshot('shop report');

        const ask = await runAsk(args);
        expect(ask.code).toBe(0);
        expect(ask.err).toEqual([]);
        expect(ask.out.join('\n')).toMatchSnapshot('ask sheet');
        const sheet = JSON.parse((await runAsk(args, '--json')).out[0]!);
        await expectReportSchema(sheet);
        expect(sheet.items).toHaveLength(1);
        expect(sheet.items[0].questions).toHaveLength(2);
        expect(sheet.items[0].followUps).toEqual(['“Cancel shipment”', '“Mark order shipped”']);
        expect(sheet.items[0].details).toHaveLength(2);
        expect(sheet.developer.missingFacts).toEqual(sheet.items[0].details);
        expect(ask.out.join('\n').split('## For the developer')[0]).not.toContain('The model cannot tell which');
        const ja = await runAsk(args, '--lang', 'ja');
        expect(ja.code).toBe(0);
        expect(ja.out.join('\n')).toMatchSnapshot('Japanese ask sheet');
        const jaSheet = JSON.parse((await runAsk(args, '--lang', 'ja', '--json')).out[0]!);
        expect(jaSheet.items[0].followUps).toContain('「Mark order shipped」');
        expect((await run(...args, '--lang', 'fr')).code).toBe(3);

        const withExtraStep = order
            .replace('    command ship()', '    command recordDispatch() "Record dispatch" Placed -> Shipped\n    command ship()')
            .replace('\n}', '\n  policy RecordDispatch when Dispatch.ShipmentDispatched -> Order.recordDispatch\n}');
        const withExtraCancellation = dispatch
            .replace('    command cancel()', '    command voidRequest() "Void request" Requested -> Cancelled\n    command cancel()')
            .replace('\n}', '\n  policy VoidRequest when Ordering.OrderCancelled -> Shipment.voidRequest\n}');
        await writeFile(join(root, 'ordering.dt'), withExtraStep);
        await writeFile(join(root, 'dispatch.dt'), withExtraCancellation);
        const merged = await runAsk(args, '--lang', 'ja');
        expect(merged.err).toEqual([]);
        expect(merged.out.join('\n')).toMatchSnapshot('Japanese ask sheet with several findings');
        const mergedSheet = JSON.parse((await runAsk(args, '--json')).out[0]!);
        expect(mergedSheet.items[0].questions).toHaveLength(2);
        await writeFile(join(root, 'dispatch.dt'), dispatch);

        const upstream = order
            .replace('  aggregate Order {', '  event CreditRefused { orderId: OrderId }\n  event StockRefused { orderId: OrderId }\n  aggregate Order {')
            .replace(
                '    command cancel()',
                '    command refuseCredit() emits CreditRefused\n    command refuseStock() emits StockRefused\n    command cancel()',
            )
            .replace(
                '\n}',
                '\n  policy CancelOnCreditRefusal when CreditRefused -> Order.cancel\n  policy CancelOnStockRefusal when StockRefused -> Order.cancel\n}',
            );
        await writeFile(join(root, 'ordering.dt'), upstream);
        const related = (await showTopics(args)).out.join('\n');
        expect(related).toContain('related: Dispatch.Shipment.dispatch~Ordering.Order.cancel');
        expect(related).toContain('related: Dispatch.Shipment.dispatch~Ordering.Order.refuseCredit');
        const relatedSheet = await runAsk(args, '--lang', 'ja');
        expect(relatedSheet.out.some((line) => line.includes('関連'))).toBe(false);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt check --base reports traced policy edits and maps old topic IDs when tracing changes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-rekey-questions-'));
    try {
        const ordering = join(root, 'ordering.dt');
        const shipment = join(root, 'dispatch.dt');
        const dispatch = SHIPMENT.replace('\n}', '\n  policy DispatchWhenReady when Ordering.Ready -> Shipment.dispatch\n}');
        await writeFile(shipment, dispatch);
        await writeFile(
            ordering,
            ORDER.replace('  aggregate Order {', '  event Ready { orderId: OrderId }\n  aggregate Order {').replace(
                '    command cancel()',
                '    command release() emits Ready\n    command cancel()',
            ),
        );
        const { git } = commitBaseline(root);
        const base = git('rev-parse', 'HEAD');
        const args = ['-r', root, 'check', '--base', base];
        const oldTopic = 'Ordering.Order.cancel~Ordering.Order.release';
        const newTopic = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
        await writeFile(shipment, dispatch.replace('DispatchWhenReady when', 'DispatchWhenReady "Dispatch when ready" when'));
        const touched = JSON.parse((await runDecisions(...args)).out[0]!);
        expect(touched.questions[0].touchedBy).toEqual([{ kind: 'policy', name: 'Dispatch.DispatchWhenReady' }]);
        expect((await run(...args)).out.join('\n')).not.toContain('Also reached directly via “dispatch”');

        await writeFile(shipment, dispatch.replace('\n}', '\n  policy DispatchWhenCancelled when Ordering.OrderCancelled -> Shipment.dispatch\n}'));
        const rekeyed = JSON.parse((await runDecisions(...args)).out[0]!);
        await expectReportSchema(rekeyed);
        expect(rekeyed.topicChanges).toEqual([]);
        const introduced = rekeyed.questions.find(({ topic }: { topic: { id: string } }) => topic.id === newTopic)?.topic;
        expect(introduced).toMatchObject({ scope: 'introduced' });
        expect(introduced).not.toHaveProperty('renamedFrom');
        const check = await run(...args);
        expect(check.out.join('\n')).toContain(newTopic);
        const ask = await runAsk(args);
        expect(ask.code).toBe(2); // The same-command topic was introduced by a cyclic policy.
        expect(ask.out).toEqual([]);
        await writeFile(shipment, SHIPMENT);
        const renamed = JSON.parse((await runDecisions(...args)).out[0]!);
        expect(renamed.topicChanges).toEqual([{ from: oldTopic, to: newTopic }]);
        expect(renamed.questions[0].topic).toMatchObject({ scope: 'existing', renamedFrom: [oldTopic], affected: { tier: 'strong' } });
        expect((await run(...args)).out.join('\n')).toContain(`${oldTopic} → ${newTopic}`);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt check describes a shared initiator and emitter as two calls to the same action', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-self-topic-'));
    try {
        await writeFile(join(root, 'ordering.dt'), ORDER);
        await writeFile(
            join(root, 'dispatch.dt'),
            SHIPMENT.replace('command dispatch() Requested -> Dispatched', 'command dispatch() Requested -> Dispatched emits Ordering.OrderCancelled'),
        );
        const ask = (await run('-r', root, 'ask')).out.join('\n');
        expect(ask.match(/If “dispatch” is attempted twice/g)).toHaveLength(2);
        expect(ask).toContain('the first attempt affects the second’s follow-up steps');
        expect(ask).toContain('before the first attempt’s follow-up steps finish');
        const report = JSON.parse((await runDecisions('-r', root, 'check')).out[0]!);
        const items = report.findingGroups.filter(({ first, second }: { first: string; second: string }) => first === second);
        expect(items).toHaveLength(2);
        expect(items[0].evidence.map(({ order }: { order: string }) => order)).toEqual(['pathFirst', 'emitterFirst']);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

const ROUTED_ORDER = ORDER.replace(
    'event OrderCancelled { orderId: OrderId }',
    `event OrderCancelled { references orderId: OrderId -> Order from emitter }
  event Submitted { references orderId: OrderId -> Order from emitter }
  event Ready { references orderId: OrderId -> Order from emitter }`,
)
    .replace(
        '    command cancel()',
        '    command submit() Placed -> Placed emits Submitted\n    command approve() Placed -> Placed emits Ready\n    command cancel()',
    )
    .replace('\n}', '\n  policy ApproveWhenSubmitted when Submitted -> Order.approve\n}');

const ROUTED_SHIPMENT = SHIPMENT.replace('    id: ShipmentId', '    id: ShipmentId\n    references order: Ordering.OrderId -> Ordering.Order unique')
    .replace('request(id: ShipmentId)', 'request(id: ShipmentId, order: Ordering.OrderId)')
    .replace('changes id = id', 'changes id = id, order = order')
    .replace('\n}', '\n  policy DispatchWhenReady when Ordering.Ready -> Shipment.dispatch\n}');

test('the two-hop route has its own finding items and direct calls to the middle and final commands', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-two-hop-'));
    try {
        await writeFile(join(root, 'ordering.dt'), ROUTED_ORDER);
        await writeFile(join(root, 'dispatch.dt'), ROUTED_SHIPMENT);
        const args = ['-r', root, 'check'];
        const json = await runDecisions(...args);
        expect(json.err).toEqual([]);
        const report = JSON.parse(json.out[0]!);
        await expectReportSchema(report);
        const finding = report.questions.find(({ policy }: { policy: string }) => policy === 'Dispatch.CancelShipmentOnOrderCancelled').findings[0];
        expect(
            finding.paths.map(({ kind, initiator, edges }: (typeof finding.paths)[number]) => [
                kind,
                initiator.id,
                edges.map(({ policy }: { policy: string }) => policy),
            ]),
        ).toEqual([
            ['from', 'Ordering.Order:submit', ['Ordering.ApproveWhenSubmitted', 'Dispatch.DispatchWhenReady']],
            ['direct', 'Ordering.Order:approve', ['Dispatch.DispatchWhenReady']],
            ['direct', 'Dispatch.Shipment:dispatch', []],
        ]);
        expect(finding.paths[0].edges.map(({ binding }: { binding: object }) => binding)).toMatchObject([
            { status: 'automatic', route: { targetField: 'id', eventField: 'orderId', fromEmitter: true, emitterField: 'id', unique: true } },
            { status: 'automatic', route: { targetField: 'order', eventField: 'orderId', fromEmitter: true, emitterField: 'id', unique: true } },
        ]);
        expect(finding.paths[0].targetRelation).toEqual({ kind: 'sameInstance', root: 'Ordering.Order', emitterField: 'id', initiatorField: 'id' });
        const rows = report.findingGroups.filter(({ evidence }: { evidence: { findingId: string }[] }) =>
            evidence.some(({ findingId }) => findingId === finding.id),
        );
        expect(new Set(rows.map(({ id }: { id: string }) => id)).size).toBe(12);
        expect(rows.filter(({ status }: { status: string }) => status === 'answered').length).toBeGreaterThan(0);
        const text = (await showTopics(args)).out.join('\n');
        expect(text).toContain('From “submit” → “approve” → “dispatch”');
        expect(text).toContain('Also reached directly via “approve” → “dispatch”');
        expect(text).toContain('Also reached directly via “dispatch”');
        await writeFile(join(root, 'ordering.dt'), `\n${ROUTED_ORDER}`);
        const moved = JSON.parse((await runDecisions(...args)).out[0]!);
        expect(moved.questions.find(({ policy }: { policy: string }) => policy === 'Dispatch.CancelShipmentOnOrderCancelled').findings).toEqual([finding]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test.each(['replacement', 'non-unique'])('keeps the selected route equality for %s', async (mode) => {
    const root = await mkdtemp(join(tmpdir(), 'dt-route-equality-'));
    try {
        const replacement = mode === 'replacement';
        const order = replacement
            ? ROUTED_ORDER.replace(
                  'event OrderCancelled { references orderId: OrderId -> Order from emitter }',
                  'event OrderReplaced { references orderId: OrderId -> Order from emitter references replacementFor: OrderId -> Order }',
              ).replace('emits OrderCancelled', 'emits OrderReplaced')
            : ROUTED_ORDER;
        const shipment = replacement
            ? ROUTED_SHIPMENT.replace(
                  'when Ordering.OrderCancelled -> Shipment.cancel',
                  'when Ordering.OrderReplaced -> Shipment.cancel by order = replacementFor',
              )
            : ROUTED_SHIPMENT.replace('Order unique', 'Order')
                  .replace('-> Shipment.cancel', '-> Shipment.cancel by order all')
                  .replace('-> Shipment.dispatch', '-> Shipment.dispatch by order all');
        await writeFile(join(root, 'ordering.dt'), order);
        await writeFile(join(root, 'dispatch.dt'), shipment);
        const args = ['-r', root, 'check'];
        const json = await runDecisions(...args);
        expect(json.err).toEqual([]);
        const report = JSON.parse(json.out[0]!);
        const finding = report.questions.find(({ policy }: { policy: string }) => policy === 'Dispatch.CancelShipmentOnOrderCancelled').findings[0];
        if (replacement) {
            expect(finding.edge.binding).toEqual({
                status: 'explicit',
                route: { aggregate: 'Ordering.Order', fromEmitter: false, eventField: 'replacementFor', targetField: 'order', unique: true },
            });
            expect(finding.paths.every(({ targetRelation }: { targetRelation: { kind: string } }) => targetRelation.kind === 'unknown')).toBe(true);
        } else {
            expect(finding.edge.binding).toMatchObject({ status: 'fanOut', route: { unique: false } });
            expect(finding.paths[0].targetRelation).toEqual({ kind: 'possiblyDifferent', root: 'Ordering.Order', emitterField: 'id', initiatorField: 'id' });
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('a new event role turns a policy automatic without editing its declaration', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-binding-base-'));
    try {
        const ordering = join(root, 'ordering.dt');
        await writeFile(ordering, ROUTED_ORDER.replace('references orderId: OrderId -> Order from emitter', 'orderId: OrderId'));
        await writeFile(
            join(root, 'dispatch.dt'),
            ROUTED_SHIPMENT.replace('\n}', '\n  policy Pinned when Ordering.OrderCancelled -> Shipment.cancel by application\n}'),
        );
        commitBaseline(root);
        const before = JSON.parse((await runDecisions('-r', root, 'check')).out[0]!);
        await writeFile(ordering, ROUTED_ORDER);
        const args = ['-r', root, 'check', '--base', 'HEAD'];
        const report = JSON.parse((await runDecisions(...args)).out[0]!);
        await expectReportSchema(report);
        expect(report.bindingChanges).toMatchObject([
            {
                id: 'Dispatch.CancelShipmentOnOrderCancelled',
                before: { binding: { status: 'application' }, routes: [] },
                after: { binding: { status: 'automatic', route: { eventField: 'orderId', fromEmitter: true } } },
            },
            {
                id: 'Dispatch.Pinned',
                before: { binding: { status: 'application' }, routes: [] },
                after: { binding: { status: 'application' }, routes: [{ eventField: 'orderId' }] },
            },
            { id: 'Ordering.OrderCancelled.orderId', after: { kind: 'role', fromEmitter: true } },
        ]);
        expect(report.affectedItemIds.length).toBeGreaterThan(0);
        expect(report.removedItems).toEqual([]);
        const ids = ({ findingGroups }: { findingGroups: { id: string }[] }) => findingGroups.map(({ id }) => id).sort();
        expect(ids(JSON.parse((await runDecisions('-r', root, 'check')).out[0]!))).toEqual(ids(before));
        const findPolicy = ({ questions }: { questions: { policy: string; findings: { id: string }[] }[] }) =>
            questions.find(({ policy }) => policy === 'Dispatch.CancelShipmentOnOrderCancelled')!.findings.map(({ id }) => id);
        expect(findPolicy(report)).toEqual(findPolicy(before));
        const sheet = JSON.parse((await runAsk(args, '--json')).out[0]!);
        await expectReportSchema(sheet);
        expect(sheet.bindingChanges).toEqual(report.bindingChanges);
        const { declarations, ...review }: BaseReview & { declarations: DeclarationDiff } = report.review;
        expect(declarations.schemaVersion).toBe(5);
        expect(sheet.review).toEqual(review);
        const topic = review.topics.find(({ bindingIds }) => bindingIds.includes('Dispatch.CancelShipmentOnOrderCancelled'))!;
        expect(topic.bindingIds).toContain('Ordering.OrderCancelled.orderId');
        const route = topic.routeChanges.find(({ before, after }) => before && after)!;
        expect(resolvedRoute(review, route, 'before')?.bindings[0].binding.status).toBe('application');
        expect(resolvedRoute(review, route, 'after')?.bindings[0].binding.status).toBe('automatic');
        const text = (await showTopics(args)).out.join('\n');
        expect(text).toContain(
            'Dispatch.CancelShipmentOnOrderCancelled [Ordering.OrderCancelled → Dispatch.Shipment.cancel, application] → [Ordering.OrderCancelled → Dispatch.Shipment.cancel, automatic',
        );
        const ask = (await runAsk(args)).out.join('\n');
        expect(ask).not.toContain('Dispatch.CancelShipmentOnOrderCancelled');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('X4 ordering graph groups open items and keeps outcome and kind evidence in JSON', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-questions-x4-'));
    try {
        const model = await readFile(join(import.meta.dir, 'fixtures/questions-x4/model.dt'), 'utf8');
        await writeFile(join(root, 'model.dt'), model);
        expect((await run('-r', root, 'check')).out).toContain('decisions: 55 open, 4 reported, 5 answered (0 stated).');
        const result = await runDecisions('-r', root, 'check');
        expect(result.err).toEqual([]);
        const report: ClosureReport = JSON.parse(result.out[0]!);
        await expectReportSchema(report);
        expect(report.totals).toEqual({ topics: 6, scenarios: 13, items: 60 });
        expect(report.findingGroups.some(({ evidence }: { evidence: object[] }) => evidence.length > 1)).toBe(true);
        type Finding = { id: string; edge: { emissions: object[] }; paths: { id: string }[] };
        const findings = report.questions.flatMap(({ findings }: { findings: Finding[] }) => findings) as Finding[];
        expect(findings.some(({ edge }) => edge.emissions.length > 1)).toBe(true);
        const evidence = new Set(findings.flatMap(({ id, paths }) => paths.map((path) => `${id}/${path.id}`)));
        const ids = new Set();
        const keys = new Set();
        for (const item of report.findingGroups) {
            ids.add(item.id);
            keys.add(JSON.stringify([item.topic, item.first, item.second, item.question]));
            for (const { findingId, pathId, result, row } of item.evidence) {
                expect(evidence.has(`${findingId}/${pathId}`)).toBe(true);
                if (!result) {
                    expect(row).toBeUndefined();
                    continue;
                }
                expect(row).toMatchObject({
                    order: { first: item.first, second: item.second },
                    attempt: item.second,
                    timing: item.question === 'admission' ? 'attempt' : 'afterFollowUps',
                    decision: result.answer?.decision ?? 'open',
                });
            }
        }
        expect(ids.size).toBe(report.totals.items);
        expect(keys.size).toBe(report.totals.items);
        for (const language of ['en', 'ja']) {
            const args = ['-r', root, 'ask', '--lang', language];
            const raw = await run(...args, '--json');
            const sheet = JSON.parse(raw.out[0]!);
            await expectReportSchema(sheet);
            expect(sheet.items).toHaveLength(6);
            const { out } = await run(...args);
            const topicPrompts = new Map<string, string[]>();
            const topicCounts: [number, number][] = [];
            let prompts: string[] | undefined;
            for (const line of out) {
                if (line.startsWith('## ')) break;
                const topic = /^\d+\. (.+)$/.exec(line)?.[1];
                if (topic) {
                    prompts = [];
                    topicPrompts.set(topic, prompts);
                    topicCounts.push([0, 0]);
                }
                if (topicCounts.length && /^ {3}\d+\. /.test(line)) topicCounts.at(-1)![0]++;
                if (topicCounts.length && /^ {6}\d+\) /.test(line)) topicCounts.at(-1)![1]++;
                const prompt = /^ {3,}(?:- |\d+\. |\s+)(.+)$/.exec(line)?.[1];
                if (prompt) prompts?.push(prompt);
            }
            expect(topicCounts).toEqual([
                [3, 2],
                [3, 1],
                [3, 4],
                [3, 2],
                [3, 2],
                [2, 5],
            ]);
            const directLines = out.filter((line) => line.startsWith('- ') && line.includes('reaction command'));
            expect(directLines.length).toBeGreaterThan(0);
            expect(directLines.every((line) => line.startsWith('- '))).toBe(true);
            expect(
                sheet.developer.readiness.filter(({ kind }: { kind: string }) => kind === 'directAlternative').map(({ effect }: { effect: string }) => effect),
            ).toEqual(directLines.map((line) => line.slice(2)));
            const quoted = language === 'en' ? /“[^”]+”/g : /「[^」]+」/g;
            for (const { topic, questions, followUps, obligations } of sheet.items) {
                expect(questions.length).toBeLessThanOrEqual(2);
                expect(new Set(followUps).size).toBe(followUps.length);
                const covered = new Set<string>([...questions, ...(obligations ?? [])].flatMap(({ itemIds }: { itemIds: string[] }) => itemIds));
                const requesterItems = report.findingGroups.filter(
                    ({ topic: id, alternative, status, evidence }) =>
                        id === topic.id &&
                        ((!alternative && status === 'open') || evidence.some(({ result }) => result?.obligations?.some(({ dischargedBy }) => !dischargedBy))),
                );
                expect([...covered].sort()).toEqual(requesterItems.map(({ id }) => id).sort());
                const commands = (topic.label as string).match(quoted)!.sort();
                const orderedCommands = questions.map(({ text }: { text: string }) =>
                    text
                        .split('\n')[0]
                        .split(language === 'en' ? 'Still to decide · ' : '残る判断 · ')
                        .at(-1)!
                        .match(quoted)
                        ?.slice(0, 2),
                );
                if (questions.length) expect(orderedCommands[0]?.toSorted()).toEqual(commands);
                if (questions.length === 2) expect(orderedCommands[1]).toEqual(orderedCommands[0]?.toReversed());
                const rendered = (topicPrompts.get(topic.label) ?? []).map((prompt) => prompt.trimStart());
                const expectedOrders = questions.flatMap(({ text }: { text: string }) => text.split('\n'));
                expect(rendered.slice(0, expectedOrders.length)).toEqual(expectedOrders);
                const rows = (sheet.rows as LedgerRow[]).filter((row) => row.topic === topic.id);
                const wording = rows.flatMap(({ text }) => text.split('\n'));
                const followUp =
                    language === 'en'
                        ? `Follow-up steps that may still be pending · ${followUps.join(', ')}`
                        : `まだ完了していない可能性がある後続処理 · ${followUps.join('、')}`;
                for (const line of rendered) {
                    const content = line.replace(/^\d+\) /, '');
                    expect(content === followUp || wording.some((text) => content === text || content.startsWith(`${text} [`))).toBe(true);
                }
                for (const row of rows) {
                    const [, failureQuestion, firstCase] = row.text.split('\n');
                    const line =
                        row.identity.includes('|previewDelivery|') || row.identity.includes('|skippedEffect|') || row.identity.includes('|lostReaction|')
                            ? (firstCase ?? failureQuestion ?? row.text)
                            : row.text.split('\n')[0];
                    expect(rendered.some((text) => text.replace(/^\d+\) /, '').startsWith(line))).toBe(true);
                }
            }
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('X4 event role removals keep the base review compact and the requester sheet in business terms', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-questions-x4-review-'));
    try {
        const model = await readFile(join(import.meta.dir, 'fixtures/questions-x4/model.dt'), 'utf8');
        const file = join(root, 'model.dt');
        await writeFile(file, model);
        commitBaseline(root);
        const args = ['-r', root, 'check', '--base', 'HEAD'];
        const unchangedJson = await runDecisions(...args);
        const sizes = [];
        for (const event of ['OrderCancelled', 'OrderLineCancelled', 'ShipmentDispatched']) {
            const changed = model.replace(new RegExp(`(event ${event} \\{[^}]*?)references (order(?:Id)?: [\\w.]+) -> [\\w.]+ from emitter`), '$1$2');
            expect(changed).not.toBe(model);
            await writeFile(file, changed);
            const jaArgs = [...args, '--lang', 'ja'];
            const [text, ask, json, japanese, japaneseCheck, japaneseShow] = await Promise.all([
                run(...args),
                runAsk(args),
                runDecisions(...args),
                runAsk(jaArgs),
                run(...jaArgs),
                showTopics(jaArgs),
            ]);
            expect(text.err).toEqual([]);
            const flipLines = text.out.filter((line) => /^ {4}(?! )/.test(line));
            expect(text.out.length - flipLines.length).toBeLessThanOrEqual(14);
            expect(flipLines.filter((line) => line.includes(' · ')).length).toBeLessThanOrEqual(5);
            expect(text.out.join('\n')).not.toMatch(/Route equality|Reachable states/);
            sizes.push(ask.out.join('\n').length);
            expect(ask.out.filter((line) => /^\s+- /.test(line)).length).toBeLessThanOrEqual(2 * ask.out.filter((line) => /^\d+\. /.test(line)).length);
            // Changed reports include the decision rows and their review entries for the orders affected by the binding edit.
            expect(Buffer.byteLength(json.out[0]!)).toBeLessThanOrEqual(Buffer.byteLength(unchangedJson.out[0]!) * 2.1);
            expect(ask.out.join('\n')).not.toMatch(/[0-9a-f]{16}|Route equality|Reachable states|\w+\.\w+:/);
            for (const lines of [japanese.out, japaneseCheck.out.slice(1), japaneseShow.out]) {
                expect(lines.join('\n').replace(/「[^」]*」|`[^`]*`/g, '')).not.toMatch(/[A-Za-z]/);
            }
            const report: ClosureReport = JSON.parse(json.out[0]!);
            const open = new Set(report.findingGroups.filter(({ status }) => status === 'open').map(({ id }) => id));
            expect(report.persistent?.some(({ id }) => open.has(id))).toBe(false);
            const evaluations = report.review!.evaluations;
            expect(evaluations.every(({ result, review }) => result || review)).toBe(true);
            expect(
                report.review!.topics.some(({ orders }) =>
                    orders.some(({ items }) => items.some(({ after }) => after?.evidence.some(({ evaluationId }) => !evaluationId))),
                ),
            ).toBe(true);
        }
        expect(sizes).toEqual([5259, 3946, 5694]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}, 30_000);

type ClosureReport = ReturnType<typeof decisions>;
type ClosureItem = ClosureReport['findingGroups'][number];

async function withQuestionsModel(action: (read: (model: string) => Promise<ClosureReport>, args: string[]) => Promise<void>) {
    const root = await mkdtemp(join(tmpdir(), 'dt-rule-closure-'));
    const args = ['-r', root, 'check'];
    try {
        await action(async (model) => {
            await writeFile(join(root, 'model.dt'), model);
            const result = await runDecisions(...args);
            if (result.code !== 0) {
                const diagnostic = await run(...args);
                throw new Error(diagnostic.err.join('\n'));
            }
            expect(result.err).toEqual([]);
            const report: ClosureReport = JSON.parse(result.out[0]!);
            return report;
        }, args);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}

function closureItem(report: ClosureReport, first: string, second: string, question: ClosureItem['question'], topic?: string) {
    const matches = report.findingGroups.filter(
        (item) => item.first === first && item.second === second && item.question === question && (!topic || item.topic === topic),
    );
    expect(matches).toHaveLength(1);
    return matches[0];
}

const results = (item: ClosureItem) => item.evidence.map(({ result }) => result);
const billing = (rules: string, orderCommands = '', invoiceCommands = '') => `
context Sales {
  id OrderId: UUID
  id InvoiceId: UUID
  id ShipmentId: UUID
  error Inactive {}
  event Waived { references orderId: OrderId -> Order from emitter }
  aggregate Order "Order" {
    id: OrderId
    invoiceWaived: Bool
    state Open
    create command place(id: OrderId) -> Open changes id = id, invoiceWaived = false
    command waiveInvoice() "Waive order invoice" Open -> Open changes invoiceWaived = true emits Waived
    ${orderCommands}
  }
  aggregate Invoice "請求書" {
    id: InvoiceId
    references order: OrderId -> Order unique
    state Issued
    state Paid "支払済み"
    state Voided "無効"
    state Refunded "返金済み"
    create command issue(id: InvoiceId, order: OrderId) -> Issued changes id = id, order = order
    command pay(orderActive: Bool) "支払を記録する" Issued -> Paid requires active { orderActive } else Inactive
    command void() Issued -> Voided
    ${invoiceCommands || 'command refund() Paid -> Refunded'}
  }
  aggregate Shipment "出荷指示" {
    id: ShipmentId
    references order: OrderId -> Order unique
    state Requested "出荷前"
    state Dispatched "出荷済み"
    create command request(id: ShipmentId, order: OrderId) -> Requested changes id = id, order = order
    command dispatch() Requested -> Dispatched
  }
  policy VoidOnWaiver when Waived -> Invoice.void
  ${rules}
}
`;

const WAIVER_SETTLED = `rule WaivedInvoiceIsNotCharged "Refund a paid invoice when waived" {
  for o: Order, i: Invoice by order
  settled (!o.invoiceWaived || i is Voided | Refunded)
}`;
const WAIVER_STEP = `rule NoPaymentOnWaivedInvoice "A waived invoice cannot be paid" {
  for o: Order, i: Invoice by order
  never (o.invoiceWaived && i becomes Paid)
}`;
const waive = 'Sales.Order:waiveInvoice';
const pay = 'Sales.Invoice:pay';

test('allow-only rules are omitted from unmatched rule coverage', async () => {
    await withQuestionsModel(async (read, args) => {
        const allow = WAIVER_SETTLED.replace('settled (!o.invoiceWaived || i is Voided | Refunded)', 'allow i.pay while !o.invoiceWaived');
        const report = await read(billing(allow));
        expect(report.unmatchedRules).toEqual([]);
        const listing = await run(...args);
        expect(listing.code).toBe(0);
        expect(listing.out.join('\n')).not.toContain('Rules with no matching finding');
    });
});

test('adding an allow clause preserves the paired settled outcomes', async () => {
    await withQuestionsModel(async (read, args) => {
        const settled = await read(billing(WAIVER_SETTLED));
        const report = await run(...args);
        const sheet = await runAsk(args, '--json');
        expect(report.code).toBe(0);
        expect(sheet.code).toBe(0);
        expect(JSON.parse(sheet.out[0]!).items.length).toBeGreaterThan(0);

        const combined = WAIVER_SETTLED.replace('  settled', '  allow i.pay while !o.invoiceWaived\n  settled');
        const paired = await read(billing(combined));
        expect(paired.findingGroups.filter(({ question }) => question === 'outcome')).toEqual(
            settled.findingGroups.filter(({ question }) => question === 'outcome'),
        );
        expect(results(closureItem(paired, waive, pay, 'admission'))[0]?.relatedRules).toEqual([
            expect.objectContaining({ clause: 'Sales.WaivedInvoiceIsNotCharged#allow', kind: 'partial' }),
        ]);
        expect(await run(...args)).toEqual(report);
        const after = await runAsk(args, '--json');
        const rows = (result: typeof sheet) => JSON.parse(result.out[0]!).rows as LedgerRow[];
        expect(rows(after)).toContainEqual(
            expect.objectContaining({ text: expect.stringContaining('Remaining conditions · it is not true that (invoice waived of Order)') }),
        );
        expect(rows(after).filter((row) => !row.identity.includes('|admission|') && !isPreview(row))).toEqual(
            rows(sheet).filter((row) => !row.identity.includes('|admission|') && !isPreview(row)),
        );
    });
});

test('waiver settlement projects both orders and a step refuses only payment after waiver', async () => {
    await withQuestionsModel(async (read, args) => {
        const settled = await read(billing(WAIVER_SETTLED));
        await expectReportSchema(settled);
        for (const [first, second] of [
            [waive, pay],
            [pay, waive],
        ]) {
            expect(closureItem(settled, first, second, 'admission').status).toBe('open');
            expect(results(closureItem(settled, first, second, 'outcome'))).toEqual([
                {
                    testCredit: 'bothSucceed',
                    answer: {
                        source: 'rule',
                        decision: 'required',
                        basis: 'evaluated',
                        rule: {
                            id: 'Sales.WaivedInvoiceIsNotCharged',
                            clause: 'Sales.WaivedInvoiceIsNotCharged#settled',
                            label: 'Refund a paid invoice when waived',
                            reading: expect.any(String),
                        },
                        reading: 'if both succeed, the settled 請求書 must be 返金済み',
                        reach: ['Paid', 'Refunded'],
                        assurance: 'stated, not tested',
                        witness: 'no execution witness',
                    },
                },
            ]);
        }
        const ask = await runAsk(args, '--json');
        const sheet = JSON.parse(ask.out[0]!);
        await expectReportSchema(sheet);
        expect(sheet.items[0].questions).toEqual(
            [
                [pay, waive, 'After “支払を記録する”, may “Waive order invoice” still go ahead?'],
                [waive, pay, 'After “Waive order invoice”, may “支払を記録する” still go ahead?'],
            ].map(([first, second, text]) => ({
                text: expect.stringContaining(text),
                identities: [expect.stringMatching(/^dtq\/1\|admission\|/)],
                itemIds: [closureItem(settled, first, second, 'admission').id],
            })),
        );
        for (const { text } of sheet.items[0].questions) {
            expect(text).toContain('Already decided');
            expect(text).toContain('“Refund a paid invoice when waived”');
            expect(text).not.toContain('what should happen if both succeed');
        }

        const stepped = await read(billing(WAIVER_SETTLED + WAIVER_STEP));
        expect(closureItem(stepped, waive, pay, 'admission').status).toBe('answered');
        expect(results(closureItem(stepped, waive, pay, 'admission'))[0]?.answer).toMatchObject({
            decision: 'refused',
            rule: { id: 'Sales.NoPaymentOnWaivedInvoice' },
            assurance: 'stated, not tested',
        });
        expect(results(closureItem(stepped, waive, pay, 'outcome'))[0]?.answer).toMatchObject({
            decision: 'notApplicable',
            rule: { id: 'Sales.NoPaymentOnWaivedInvoice' },
        });
        await expectReportSchema(stepped);
        const invalid = structuredClone(stepped);
        const evidence = closureItem(invalid, waive, pay, 'outcome').evidence[0];
        evidence.result!.answer!.reach = [];
        expect(
            await expectReportSchema(invalid).then(
                () => true,
                () => false,
            ),
        ).toBe(false);
        delete evidence.result;
        expect(
            await expectReportSchema(invalid).then(
                () => true,
                () => false,
            ),
        ).toBe(false);
        for (const question of ['admission', 'outcome'] as const) {
            expect(closureItem(stepped, pay, waive, question)).toEqual(closureItem(settled, pay, waive, question));
        }
        const remaining = (await runAsk(args)).out.join('\n');
        expect(remaining).toContain('After “支払を記録する”, may “Waive order invoice” still go ahead?');
        expect(remaining.match(/may .* still go ahead\?/g)).toHaveLength(1);
        expect(remaining).toContain('If a follow-up step does not run, what should happen?');
        expect((await showTopics(args)).code).toBe(0);
    });
});

test('definite facts survive same-literal writes and lose credit after a clear or unspecified write', async () => {
    await withQuestionsModel(async (read) => {
        for (const write of ['= true', '= false', '']) {
            const report = await read(billing(WAIVER_STEP, `command revise() Open -> Open changes invoiceWaived ${write}`));
            const item = closureItem(report, waive, pay, 'admission');
            expect(item.status).toBe('answered');
            expect(results(item)[0]?.answer?.decision).toBe(write === '= true' ? 'refused' : 'refusedWhen');
        }
        const unspecified = await read(billing(WAIVER_SETTLED + WAIVER_STEP).replace('changes invoiceWaived = true emits', 'changes invoiceWaived emits'));
        for (const [first, second] of [
            [waive, pay],
            [pay, waive],
        ]) {
            const admission = results(closureItem(unspecified, first, second, 'admission'))[0];
            expect(admission?.answer?.decision).toBe(first === waive ? 'refusedWhen' : undefined);
            expect(results(closureItem(unspecified, first, second, 'outcome'))[0]?.answer?.decision).toBeUndefined();
        }
    });
});

test('outcome projection leaves a case open when a required sibling can be absent', async () => {
    await withQuestionsModel(async (read, args) => {
        await read(billing(''));
        const ledger = join(args[1], 'outcome-asked.json');
        const prior = await ledgerRows(args, '--record', ledger);
        const rule = `rule Conditional "An outcome according to shipping" {
          for o: Order, i: Invoice by order, s: Shipment by order
          settled (!o.invoiceWaived || ((s is Dispatched && i is Paid) || (s is Requested && i is Refunded)))
        }`;
        for (const weakened of [false, true]) {
            const report = await read(billing(weakened ? rule.replace('(s is Requested && i is Refunded)', 's is Requested') : rule));
            for (const [first, second] of [
                [waive, pay],
                [pay, waive],
            ]) {
                const item = closureItem(report, first, second, 'outcome');
                const result = results(item)[0];
                expect(item.status).toBe('open');
                const reading = result?.answer?.reading ?? result?.openReason;
                expect(reading?.split('\n')).toHaveLength(3);
                expect(reading).toContain('when 出荷指示 is absent: the rule leaves all reachable states');
                expect(reading).toContain('when 出荷指示 is 出荷済み: the settled 請求書 must be 支払済み');
                expect(reading).toContain(weakened ? 'the rule leaves all reachable states' : 'when 出荷指示 is 出荷前: the settled 請求書 must be 返金済み');
            }
            const outcome = (row: LedgerRow) => {
                if (!row.identity.includes('|outcome|')) return false;
                const [, first, second] = JSON.parse(decodeURIComponent(row.identity.split('|')[2]));
                return first === pay && second === waive;
            };
            expect(prior.find(outcome)).toBeDefined();
            expect((await ledgerRows(args, '--asked', ledger)).find(outcome)).toMatchObject({
                annotation: 'narrowed from an earlier sheet',
                narrowedFrom: { residual: expect.stringContaining('“出荷指示” is absent') },
            });
        }
    });
});

test('an outcome rule can exclude a sibling state without contradicting the target behaviour', async () => {
    await withQuestionsModel(async (read) => {
        const report = await read(
            billing(`
            rule RefundBeforeDispatch "Refund only before dispatch" {
                for o: Order, i: Invoice by order, s: Shipment by order
                settled (!o.invoiceWaived || (i is Refunded && s is Requested))
            }
        `),
        );
        const item = closureItem(report, waive, pay, 'outcome');
        expect(item.status).toBe('open');
        expect(results(item)[0]?.openReason).toContain('when 出荷指示 is 出荷前: the settled 請求書 must be 返金済み');
        expect(results(item)[0]?.relatedRules?.map(({ kind }) => kind)).not.toContain('contradiction');
    });
});

test('a forced state is credited to behaviour and an incompatible rule is called out', async () => {
    await withQuestionsModel(async (read, args) => {
        const report = await read(
            billing(
                `
          rule Agree "Keep the paid state" { for o: Order, i: Invoice by order settled (!o.invoiceWaived || i is Paid) }
          rule Conflict "Expect void" { for o: Order, i: Invoice by order settled (!o.invoiceWaived || i is Voided) }
        `,
                '',
                'create command archive(id: InvoiceId, order: OrderId) -> Refunded changes id = id, order = order',
            ),
        );
        const blocked = closureItem(report, waive, pay, 'outcome');
        expect(blocked.status).toBe('answered');
        expect(results(blocked)[0]?.obligations).toEqual([
            expect.objectContaining({ kind: 'skippedEffect', dischargedBy: expect.objectContaining({ id: 'Sales.Agree' }) }),
        ]);
        const independent = await read(
            billing(
                `
          rule Agree "Keep the paid state" { for o: Order, i: Invoice by order settled (!o.invoiceWaived || i is Paid) }
          rule Conflict "Expect void" { for o: Order, i: Invoice by order settled (!o.invoiceWaived || i is Voided) }
        `,
                '',
                'create command archive(id: InvoiceId, order: OrderId) -> Voided changes id = id, order = order',
            ).replace('command void() Issued -> Voided', 'command void() Issued -> Issued'),
        );
        const item = closureItem(independent, waive, pay, 'outcome');
        expect(item.status).toBe('answered');
        expect(results(item)[0]).toMatchObject({
            answer: { source: 'behaviour', reading: 'behaviour: 請求書 is left only 支払済み', reach: ['Paid'] },
            relatedRules: [
                { id: 'Sales.Agree', kind: 'restatement', detail: 'restates behaviour' },
                { id: 'Sales.Conflict', kind: 'contradiction', detail: 'contradicts behaviour in every reachable case' },
            ],
        });
        expect((await showTopics(args)).out.join('\n')).toContain('contradicts behaviour');
    });
});

test('a blocked same-state write leaves the outcome open', async () => {
    await withQuestionsModel(async (read) => {
        const model = billing('', '', 'create command archive(id: InvoiceId, order: OrderId) -> Refunded changes id = id, order = order, touched = false')
            .replace('aggregate Invoice "請求書" {', 'event InvoiceTouched {}\n  aggregate Invoice "請求書" {\n    touched: Bool')
            .replace('changes id = id, order = order\n', 'changes id = id, order = order, touched = false\n')
            .replace('command void() Issued -> Voided', 'command void() Issued -> Issued changes touched = true');
        const item = closureItem(await read(model), waive, pay, 'outcome');
        expect(item.status).toBe('open');
        expect(results(item)[0]?.obligations).toEqual([expect.objectContaining({ kind: 'skippedEffect', detail: expect.stringContaining('void cannot run') })]);
    });
});

test('an intervening repeat of the emitting command can lift an admission prohibition', async () => {
    await withQuestionsModel(async (read, args) => {
        const model = billing('rule NoPaymentOnHold "Do not pay while held" { for o: Order, i: Invoice by order never (o is Held && i becomes Paid) }')
            .replace('    state Open', '    state Open\n    state Held')
            .replace(
                'Open -> Open changes invoiceWaived = true emits Waived',
                '\n      Open -> Held\n      Held -> Open\n      emits Waived when Open -> Held',
            );
        const item = closureItem(await read(model), waive, pay, 'admission');
        expect(item.status).toBe('open');
        expect(results(item)[0]?.openReason).toContain('some lasting states');
        expect((await showTopics(args)).out.join('\n').match(/covers only some lasting states or success outcomes/g)).toHaveLength(1);
    });
});

const lineOrder = 'Shipping.Order:cancelLine';
const dispatchShipment = 'Shipping.Shipment:dispatch';
const shipping = (rules: string, cancel = 'before.lines.filter(l => l != line)', dispatch = 'Requested -> Dispatched changes lines = [1]') => `
context Shipping {
  id OrderId: UUID
  id ShipmentId: UUID
  error Missing {}
  event LineCancelled { references orderId: OrderId -> Order from emitter }
  event OrderCancelled { references orderId: OrderId -> Order from emitter }
  aggregate Order {
    id: OrderId
    lines: Int[0..*]
    state Placed
    state Cancelled
    create command place(id: OrderId) -> Placed changes id = id, lines = [1, 2]
    command cancelLine(line: Int) Placed -> Placed changes lines = ${cancel} emits LineCancelled
    command cancel() Placed -> Cancelled emits OrderCancelled
  }
  aggregate Shipment {
    id: ShipmentId
    references order: OrderId -> Order unique
    lines: Int[0..*]
    state Requested
    state Dispatched
    state Cancelled
    create command request(id: ShipmentId, order: OrderId) -> Requested changes id = id, order = order, lines = []
    command dispatch() ${dispatch}
    command cancel() Requested -> Cancelled
    command removeLine() Requested -> Requested
  }
  policy RemoveLine when LineCancelled -> Shipment.removeLine
  policy CancelShipment when OrderCancelled -> Shipment.cancel
  ${rules}
}
`;
const LINE_STEP = `rule NoLineChangeAfterDispatch "Keep the same lines after dispatch" {
  for o: Order, s: Shipment by order
  never (s is Dispatched && o.lines changes)
}`;
const NO_DISPATCH = `rule CancelOrDispatch "A cancelled order cannot coexist with a dispatched shipment" {
  for o: Order, s: Shipment by order
  never (o is Cancelled && s is Dispatched)
}`;

type BaseReview = NonNullable<ClosureReport['review']>;

function resolvedRoute(review: BaseReview, change: BaseReview['topics'][number]['routeChanges'][number], phase: 'before' | 'after') {
    const reference = change[phase];
    const route = review.routes[phase].find(({ findingId, pathId }) => findingId === reference?.findingId && pathId === reference.pathId);
    return route && { ...route, bindings: route.edgeIds.map((id) => review.edges.find((edge) => edge.id === id)!) };
}

function evaluationOf(review: BaseReview, result: BaseReview['topics'][number]['orders'][number]['items'][number]['after']) {
    const id = result?.evidence[0]?.evaluationId;
    return review.evaluations.find((entry) => entry.id === id);
}

async function reviewModel(
    before: string,
    after: string,
    verify: (report: ClosureReport, review: BaseReview, text: string[], askJapanese: () => Promise<string>) => void | Promise<void>,
    expectedExit = 0,
    failOpen = false,
) {
    const root = await mkdtemp(join(tmpdir(), 'dt-rule-review-'));
    try {
        const file = join(root, 'model.dt');
        await writeFile(file, before);
        if (failOpen) {
            await writeFile(
                join(root, 'domaintrail.jsonc'),
                JSON.stringify({
                    language: 1,
                    rules: { default: 'questions', contexts: { Sales: { level: 'questions', open: 'fail' } } },
                }),
            );
        }
        const { git } = commitBaseline(root);
        const ref = git('rev-parse', 'HEAD');
        await writeFile(file, after);
        const args = ['-r', root, 'check', '--base', ref];
        const output = await runDecisions(...args);
        expect(output.code).toBe(expectedExit);
        expect(output.err).toEqual([]);
        const report: ClosureReport & { review: BaseReview & { declarations: DeclarationDiff } } = JSON.parse(output.out[0]!);
        const sheet = JSON.parse((await runAsk(args, '--json')).out[0]!);
        await expectReportSchema(JSON.parse(output.out[0]!));
        await expectReportSchema(sheet);
        const { declarations, ...review } = report.review;
        expect(declarations.schemaVersion).toBe(5);
        expect(sheet.review).toEqual(review);
        expect(sheet.bindingChanges).toEqual(report.bindingChanges);
        const text = (await Promise.all([showTopics(args), runAsk(args), run(...args)])).map(({ out }) => out.join('\n'));
        await verify(report, report.review!, text, async () => (await runAsk(args, '--lang', 'ja')).out.join('\n'));
        expect(git('rev-parse', 'HEAD')).toBe(ref);
        expect(git('status', '--porcelain')).toBe(before === after ? '' : 'M model.dt');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}

test('base review attributes a new emitter’s answers to an unchanged rule', async () => {
    const before = billing(WAIVER_STEP);
    await reviewModel(before, billing(WAIVER_STEP, 'command waiveAgain() Open -> Open changes invoiceWaived = true emits Waived'), (_report, review, text) => {
        expect(review.ruleChanges).toEqual([]);
        const topic = review.topics.find(({ id }) => id === 'Sales.Invoice.pay~Sales.Order.waiveAgain')!;
        expect(topic.orders).toHaveLength(2);
        const order = topic.orders.find(({ first, second }) => first === 'Sales.Order:waiveAgain' && second === pay)!;
        expect(order.items.map(({ question, change, after }) => [question, change, evaluationOf(review, after)?.result?.answer?.decision])).toEqual([
            ['admission', 'added', 'refused'],
            ['outcome', 'added', 'notApplicable'],
        ]);
        expect(evaluationOf(review, order.items[0].after)?.result?.answer?.ruleId).toBe('Sales.NoPaymentOnWaivedInvoice');
        expect(evaluationOf(review, order.items[1].after)?.review?.region).toBeDefined();
        const [reportText, ask] = text;
        expect(reportText).toContain('Sales.Order.waiveAgain → Sales.Invoice.pay');
        expect(reportText).toContain('refused: Sales.NoPaymentOnWaivedInvoice');
        expect(reportText).toContain('outcome: Sales.NoPaymentOnWaivedInvoice · not applicable because admission is refused');
        expect(reportText).toContain('“A waived invoice cannot be paid”');
        expect(ask).not.toContain('Sales.NoPaymentOnWaivedInvoice');
        expect(ask).not.toContain('not applicable');
    });
});

test('base review follows a role moved to another event field', async () => {
    const before = billing(WAIVER_STEP).replace('Order from emitter }', 'Order from emitter alternate: OrderId }');
    const after = before.replace(
        'references orderId: OrderId -> Order from emitter alternate: OrderId',
        'orderId: OrderId references alternate: OrderId -> Order',
    );
    await reviewModel(before, after, (report, review, text) => {
        const removed = report.bindingChanges?.find(({ id }) => id === 'Sales.Waived.orderId');
        const added = report.bindingChanges?.find(({ id }) => id === 'Sales.Waived.alternate');
        expect(removed?.before).toMatchObject({ kind: 'role', fromEmitter: true });
        expect(removed?.after).toBeUndefined();
        expect(added?.before).toBeUndefined();
        expect(added?.after).toMatchObject({ kind: 'role', fromEmitter: false });
        const moved = review.topics.flatMap(({ routeChanges }) => routeChanges)[0];
        expect(resolvedRoute(review, moved, 'before')?.bindings[0].binding.route).toMatchObject({ eventField: 'orderId', emitterField: 'id' });
        expect(resolvedRoute(review, moved, 'after')?.bindings[0].binding.route).toMatchObject({ eventField: 'alternate', fromEmitter: false });
        expect(resolvedRoute(review, moved, 'after')?.targetRelation).toEqual({ kind: 'unknown' });
        const order = review.topics[0].orders.find(({ first, second }) => first === waive && second === pay)!;
        expect(order.items.map(({ before, after }) => [before?.status, after?.status])).toEqual([
            ['answered', 'open'],
            ['answered', 'open'],
        ]);
        const [reportText, ask] = text;
        expect(reportText).toContain('Sales.Invoice.order = Sales.Waived.orderId = Sales.Order.id');
        expect(reportText).toContain('Sales.Invoice.order = Sales.Waived.alternate');
        expect(evaluationOf(review, order.items[1].after)?.review?.region).toBeUndefined();
        expect(reportText).toContain('The model cannot tell which');
        const [requester, developer] = ask.split('## For the developer (not for the requester)');
        expect(requester).not.toContain('The model cannot tell which');
        expect(developer).toContain('The model cannot tell which');
        expect(ask).toContain('“支払を記録する”');
        expect(ask).not.toMatch(/Sales\.|Route equality|[0-9a-f]{16}/);
    });
});

test('base review reports coverage and the same-child assumption when unique is removed', async () => {
    const before = billing(WAIVER_SETTLED);
    const after = before
        .replace('references order: OrderId -> Order unique', 'references order: OrderId -> Order')
        .replace('when Waived -> Invoice.void', 'when Waived -> Invoice.void by order all');
    await reviewModel(before, after, (report, review, text) => {
        expect(report.bindingChanges?.find(({ id }) => id === 'Sales.Invoice.order')).toMatchObject({ before: { unique: true }, after: { unique: false } });
        const topic = review.topics[0];
        expect(resolvedRoute(review, topic.routeChanges[0], 'before')?.targetRelation.kind).toBe('sameInstance');
        expect(resolvedRoute(review, topic.routeChanges[0], 'after')?.targetRelation.kind).toBe('possiblyDifferent');
        const order = topic.orders.find(({ first, second }) => first === waive && second === pay)!;
        expect(order.items.find(({ question }) => question === 'outcome')).toMatchObject({
            change: 'changed',
            before: { status: 'answered' },
            after: { status: 'open' },
        });
        expect(review.ruleChanges.every(({ fields }) => !fields.includes('participants'))).toBe(true);
        const detail = 'The follow-up actions can affect different “請求書” records';
        expect(text[0]).toContain(detail);
        expect(text[1].split('## For the developer (not for the requester)')[1]).toContain(detail);
    });
    await reviewModel(after, before, (_report, _review, [, ask]) => {
        expect(ask).toContain('Closed by Sales.Invoice.order [reference to Sales.Order] → [unique reference to Sales.Order]');
        expect(ask).toContain('Closed by Sales.VoidOnWaiver');
    });
});

test('check counts lost answers individually within the same topic', async () => {
    const topic = 'Sales.Invoice.pay~Sales.Order.waiveInvoice';
    await reviewModel(billing(''), billing(WAIVER_STEP), (_report, _review, [, , check]) => {
        expect(check).not.toContain('decision flip');
    });
    await reviewModel(billing(WAIVER_STEP), billing(''), (_report, _review, [, , check]) => {
        expect(check).toContain(`  2 decision flips\n    ${topic} · refused → open`);
        expect(check).toContain(`\n    ${topic} · notApplicable → open`);
    });
    await reviewModel(billing(WAIVER_SETTLED), billing(WAIVER_STEP), (_report, _review, [, , check]) => {
        expect(check).toContain(`  1 decision flip\n    ${topic} · required → open`);
    });
}, 30_000);

test('base review puts refusal-to-acceptance flips before obligation and declaration changes', async () => {
    const allow = WAIVER_STEP.replace('never (o.invoiceWaived && i becomes Paid)', 'allow i.pay while o.invoiceWaived');
    const before = billing(WAIVER_STEP);
    const after = billing(allow);
    await reviewModel(before, after, (report, review, [show, ask, check]) => {
        expect(review.changes[0]).toMatchObject({ kind: 'decision', before: 'refused', after: 'accepted', question: 'admission' });
        expect(review.changes).toContainEqual(
            expect.objectContaining({
                kind: 'refusalCatalog',
                change: 'removed',
                command: pay,
                rule: 'Sales.NoPaymentOnWaivedInvoice',
            }),
        );
        const clauses = review.ruleChanges[0].clauses;
        expect(clauses.map(({ form, change }) => [form, change])).toEqual([
            ['never', 'removed'],
            ['allow', 'added'],
        ]);
        expect(clauses[0].before?.reading).toContain('cannot enter');
        expect(clauses[1].after?.reading).toContain('accepted');
        const admission = review.topics
            .flatMap(({ orders }) => orders)
            .find(({ first, second }) => first === waive && second === pay)!
            .items.find(({ question }) => question === 'admission')!;
        expect(evaluationOf(review, admission.after)?.row).toEqual({
            order: { first: waive, second: pay },
            guard: [],
            attempt: pay,
            decision: 'accepted',
            basis: 'evaluated',
            requiredEffect: null,
            timing: 'attempt',
            obligations: [],
        });
        expect(show).toContain('Clause allow · added');
        expect(ask.indexOf('Decision flips')).toBeLessThan(ask.indexOf('Refusal catalog changes'));
        expect(check.slice(check.indexOf('changed:'), check.indexOf('next:'))).toMatchSnapshot('refusal changes to acceptance');
        expect(report.categories.failing).toBe(0);
    });
});

const ALLOW_UNWAIVED = `rule PayOnlyUnwaived "Pay only unwaived invoices" {
  for o: Order, i: Invoice by order
  allow i.pay while !o.invoiceWaived
}`;
const changeWaiver = (model: string, value: string) =>
    model.replace('changes invoiceWaived = true emits', value ? `changes invoiceWaived = ${value} emits` : 'emits');
const refusalRule = 'Sales.NoPaymentOnWaivedInvoice';
const allowRule = 'Sales.PayOnlyUnwaived';
const stepModel = billing(WAIVER_STEP);
const allowsModel = billing(ALLOW_UNWAIVED);
const bothRules = billing(`${ALLOW_UNWAIVED}
${WAIVER_STEP}`);
const refusalToAllow = billing(WAIVER_STEP.replace('never (o.invoiceWaived && i becomes Paid)', 'allow i.pay while o.invoiceWaived'));

test.each([
    ['e1', stepModel, refusalToAllow, 'refused', 'accepted', true, false],
    ['e2', stepModel, changeWaiver(stepModel, ''), 'refused', 'open', false, false],
    ['e2f', stepModel, changeWaiver(stepModel, ''), 'refused', 'open', false, true],
    ['e3', stepModel, changeWaiver(stepModel, '').replace(/\bWaived\b/g, 'Forgiven'), 'refused', 'open', false, false],
    ['e5', changeWaiver(allowsModel, 'false'), allowsModel, 'accepted', 'open', false, false],
    ['e5f', changeWaiver(allowsModel, 'false'), allowsModel, 'accepted', 'open', false, true],
    ['e6', changeWaiver(stepModel, 'false'), stepModel, 'open', 'refused', false, false],
    ['e7', stepModel, changeWaiver(stepModel, 'false'), 'refused', 'open', false, false],
    ['f1', bothRules, changeWaiver(bothRules, 'false'), 'refused', 'accepted', false, false],
    ['f2', bothRules, changeWaiver(bothRules, 'false').replace(/\bWaived\b/g, 'Forgiven'), 'refused', 'accepted', false, false],
] as const)('review case %s reports the admission transition', async (name, before, after, old, next, editedRule, failOpen) => {
    await reviewModel(
        before,
        after,
        async (report, review, [show, ask, check], askJapanese) => {
            const change = { kind: 'decision', question: 'admission', order: { first: waive, second: pay }, before: old, after: next, editedRule };
            expect(review.changes).toContainEqual(expect.objectContaining(change));
            expect(check).toContain(`${old} → ${next}  waiveInvoice → pay (admission)`);
            const requester = ask.split('## For the developer (not for the requester)')[0];
            expect(requester.match(/Is that intended\?/g) ?? []).toHaveLength(['e6', 'f1', 'f2'].includes(name) ? 1 : 0);
            for (const decision of review.changes.filter((change) => change.kind === 'decision')) {
                expect(review.changes).not.toContainEqual(expect.objectContaining({ kind: 'coverage', item: decision.item, evidence: decision.evidence }));
            }
            expect(report.categories.failing).toBe(failOpen ? 4 : 0);
            if (name === 'e3' || name === 'f2') {
                const order = review.topics.flatMap(({ orders }) => orders).find(({ first, second }) => first === waive && second === pay)!;
                const admission = order.items.find(({ question }) => question === 'admission')!;
                expect(admission.before?.evidence[0].findingId).not.toBe(admission.after?.evidence[0].findingId);
                expect(admission).toMatchObject({ before: { status: 'answered' }, after: { status: next === 'open' ? 'open' : 'answered' } });
            }
            if (name === 'e6') {
                expect(review.changes[0]).toMatchObject(change);
                expect(show).toContain('Untouched rule now decides');
                expect(requester).toContain('had no settled answer; now it is refused (rule “A waived invoice cannot be paid”). Is that intended?');
            }
            if (name === 'f1' || name === 'f2') {
                expect(review.changes[0]).toMatchObject({ ...change, beforeRule: refusalRule, afterRule: allowRule });
                expect(check).toContain('no edited rule clause');
                expect(requester).toMatch(
                    /^\d+\. Before this change, .*was refused \(rule “A waived invoice cannot be paid”\); now it is accepted \(rule “Pay only unwaived invoices”\)\. Is that intended\?/m,
                );
                expect(ask).toContain('refused → accepted');
                const japanese = (await askJapanese()).split('## 開発者向け')[0];
                expect(japanese).toContain(
                    '拒否（ルール「A waived invoice cannot be paid」）でしたが、現在は許可（ルール「Pay only unwaived invoices」）です。',
                );
                expect(japanese.match(/この変更は意図どおりですか？/g)).toHaveLength(1);
            }
        },
        failOpen ? 1 : 0,
        failOpen,
    );
});

test('ask retains the decision flip when multiple policy paths are renamed', async () => {
    const before = bothRules.replace(
        'policy VoidOnWaiver when Waived -> Invoice.void',
        'policy VoidOnWaiver when Waived -> Invoice.void\n  policy VoidOnWaiverAgain when Waived -> Invoice.void',
    );
    const after = changeWaiver(before, 'false').replaceAll('VoidOnWaiver', 'CancelVoidedInvoice');
    await reviewModel(before, after, (_report, review, [, ask]) => {
        expect(review.changes).toContainEqual(
            expect.objectContaining({
                kind: 'decision',
                question: 'admission',
                order: { first: waive, second: pay },
                before: 'refused',
                after: 'accepted',
                editedRule: false,
            }),
        );
        const order = review.topics.flatMap(({ orders }) => orders).find(({ first, second }) => first === waive && second === pay)!;
        const admission = order.items.find(({ question }) => question === 'admission')!;
        const prior = admission.before!.evidence.map(({ findingId }) => findingId);
        const next = admission.after!.evidence.map(({ findingId }) => findingId);
        expect(new Set(prior).size).toBeGreaterThan(1);
        expect(new Set(next).size).toBeGreaterThan(1);
        expect(next.every((id) => !prior.includes(id))).toBe(true);
        expect(ask.split('## For the developer')[0]).toMatch(/was refused .*now it is accepted .*Is that intended\?/);
    });
});

test('review case nf does not fail for unchanged open decisions', async () => {
    await reviewModel(
        stepModel,
        stepModel,
        (report, review, [, , check]) => {
            expect(report.categories.failing).toBe(0);
            expect(report.persistent).toHaveLength(2);
            expect(review.changes).toEqual([]);
            expect(check).not.toContain('changed:');
        },
        0,
        true,
    );
});

const renamedStep = WAIVER_STEP.replace('NoPaymentOnWaivedInvoice', 'NoPayOnWaived');

test.each([
    [
        'e4',
        stepModel.replace(/\bWaived\b/g, 'InvoiceWaived').replace('NoPaymentOnWaivedInvoice', 'NoPaymentOnInvoiceWaivedInvoice'),
        'NoPaymentOnInvoiceWaivedInvoice',
    ],
    ['r1', billing(renamedStep.replace('for o:', 'for order:').replace('o.invoiceWaived', 'order.invoiceWaived')), 'NoPayOnWaived'],
    ['r2', billing(renamedStep.replace('o.invoiceWaived && i becomes Paid', 'i becomes Paid && o.invoiceWaived')), 'NoPayOnWaived'],
] as const)('review case %s tracks the refusal reason identity', async (_name, after, id) => {
    await reviewModel(stepModel, after, (_report, review, [show, , check]) => {
        expect(review.changes).toContainEqual({
            kind: 'refusalIdentity',
            rule: refusalRule,
            renamedTo: `Sales.${id}`,
            commands: [pay],
        });
        expect(review.changes.some(({ kind }) => kind === 'refusalCatalog' || kind === 'refusalReplacement')).toBe(false);
        expect(show).toContain(`Refusal reason renamed: ${refusalRule} → Sales.${id}`);
        expect(check).toContain(`${refusalRule} → Sales.${id}`);
    });
});

test.each([
    ['fr1', 'NoPaymentOnUnwaived', 'An unwaived invoice cannot be paid', '!o.invoiceWaived && i becomes Paid', 'not (Order is invoiceWaived)'],
    ['fr2', 'NoRefundOnWaived', 'x', 'o.invoiceWaived && i becomes Paid && i is Issued', 'Order is invoiceWaived and 請求書 is Issued'],
] as const)('review case %s reports changed refusal meaning as a replacement with both readings', async (_name, id, label, body, condition) => {
    const replacement = WAIVER_STEP.replace('NoPaymentOnWaivedInvoice', id)
        .replace('A waived invoice cannot be paid', label)
        .replace('o.invoiceWaived && i becomes Paid', body);
    const beforeReading = '請求書 cannot enter 支払済み while Order is invoiceWaived';
    const afterReading = `請求書 cannot enter 支払済み while ${condition}`;
    await reviewModel(stepModel, billing(replacement), (_report, review, texts) => {
        expect(review.changes).toContainEqual({
            kind: 'refusalReplacement',
            command: pay,
            before: refusalRule,
            after: `Sales.${id}`,
            beforeReading,
            afterReading,
        });
        expect(review.changes.some(({ kind }) => kind === 'refusalIdentity')).toBe(false);
        for (const text of texts) {
            expect(text).toContain(`Refusal reason replaced: ${refusalRule} → Sales.${id}`);
            expect(text).toContain(`“${beforeReading}” → “${afterReading}”`);
            expect(text).not.toContain('renamed');
        }
    });
});

test('review case r3 shows the replacement reason for each command', async () => {
    const dispatch = `rule NoDispatchWaived "x" {
      for o: Order, s: Shipment by order
      never (o.invoiceWaived && s becomes Dispatched)
    }`;
    const swapped = `${WAIVER_STEP.replace('NoPaymentOnWaivedInvoice', 'NoDispatchWaived')}
${dispatch.replace('NoDispatchWaived', 'NoPaymentOnWaivedInvoice')}`;
    await reviewModel(
        billing(`${WAIVER_STEP}
${dispatch}`),
        billing(swapped),
        (_report, review, [show, ask, check]) => {
            expect(review.changes).toContainEqual(
                expect.objectContaining({ kind: 'refusalReplacement', command: pay, before: refusalRule, after: 'Sales.NoDispatchWaived' }),
            );
            expect(show).toContain(`Refusal reason replaced: ${refusalRule} → Sales.NoDispatchWaived · Sales.Invoice.pay`);
            expect(check).toContain(`Refusal reason replaced: Sales.NoDispatchWaived → ${refusalRule} · Sales.Shipment.dispatch`);
            expect(ask).toContain('Refusal catalog changes');
        },
    );
});

const FLAGGED_INVOICE = `context Sales {
  id InvoiceId: UUID
  event Flagged { references invoiceId: InvoiceId -> Invoice from emitter }
  aggregate Invoice {
    id: InvoiceId
    state Issued
    state Held
    state Paid
    state Voided
    create command issue(id: InvoiceId) -> Issued changes id = id
    command flag() Issued -> Issued emits Flagged
    command pay() Issued | Held -> Paid
    command void() Issued | Held -> Voided
  }
  policy VoidOnFlag when Flagged -> Invoice.void
}`;

test('review case s1 detects a state-machine flip and lists the lost obligation', async () => {
    const after = FLAGGED_INVOICE.replace('flag() Issued -> Issued', 'flag() Issued -> Held').replace('pay() Issued | Held', 'pay() Issued');
    await reviewModel(FLAGGED_INVOICE, after, (_report, review, [, ask, check]) => {
        expect(review.changes[0]).toMatchObject({ kind: 'decision', before: 'availability', after: 'refused', editedRule: false });
        expect(check).toContain('availability → refused  flag → pay (admission)');
        expect(ask).toContain('Obligation removed');
    });
});

test('base review reports delivering policies changed for an unchanged reaction command', async () => {
    const before = FLAGGED_INVOICE.replace('    command pay()', '    command hold() Issued -> Held\n    command pay()').replace(
        'command void()',
        'reaction command void()',
    );
    const after = before.replace('VoidOnFlag', 'VoidOnInvoiceFlag');
    await reviewModel(before, after, (report, review, [show, ask, check]) => {
        const change = {
            command: 'Sales.Invoice:void',
            before: expect.objectContaining({ policies: ['Sales.VoidOnFlag'] }),
            after: expect.objectContaining({ policies: ['Sales.VoidOnInvoiceFlag'] }),
        };
        expect(report.reactionChanges).toEqual([expect.objectContaining(change)]);
        expect(review.changes).toContainEqual(expect.objectContaining({ kind: 'reactionMarker', ...change }));
        for (const text of [show, ask, check]) expect(text).toContain('Sales.VoidOnFlag → Sales.VoidOnInvoiceFlag');
    });
});

test('base review isolates a change to one clause of a paired rule', async () => {
    const withAllow = WAIVER_SETTLED.replace('  settled', '  allow i.pay while !o.invoiceWaived\n  settled');
    const edited = withAllow.replace('!o.invoiceWaived\n', 'o.invoiceWaived\n');
    await reviewModel(billing(withAllow), billing(edited), (_report, review, [show]) => {
        expect(review.ruleChanges[0].clauses).toMatchObject([
            { form: 'allow', change: 'changed', before: { reading: expect.any(String) }, after: { reading: expect.any(String) } },
        ]);
        expect(show).not.toContain('Clause settled');
    });
});

test('base review puts obligation losses before coverage changed by an unchanged rule', async () => {
    await reviewModel(shipping(LINE_STEP), shipping(LINE_STEP, 'before.lines'), (_report, review, [show]) => {
        expect(review.ruleChanges).toEqual([]);
        const { changes } = review;
        expect(changes[0]).toMatchObject({ kind: 'decision', before: 'refusedOnChange', after: 'open' });
        expect(changes).toContainEqual(
            expect.objectContaining({
                kind: 'obligation',
                change: 'removed',
                before: expect.objectContaining({ kind: 'equalValue' }),
            }),
        );
        expect(changes.at(-1)).toMatchObject({
            kind: 'coverage',
            rule: 'Shipping.NoLineChangeAfterDispatch',
            metric: 'necessaryChange',
            before: [null],
            after: [false],
        });
        expect(show.indexOf('Decision flip')).toBeLessThan(show.indexOf('Obligation removed'));
        expect(show.indexOf('Obligation removed')).toBeLessThan(show.indexOf('Coverage changed'));
    });
});

test('base review reports the newly decided admission when a write makes an untouched guard bear', async () => {
    const after = billing(WAIVER_STEP)
        .replace('waiveInvoice()', 'waiveInvoice(flag: Bool)')
        .replace('invoiceWaived = true emits', 'invoiceWaived = flag emits');
    const before = after.replace(' changes invoiceWaived = flag emits', ' emits');
    await reviewModel(before, after, (_report, review, [, ask]) => {
        expect(review.ruleChanges).toEqual([]);
        expect(review.changes).toMatchObject([
            { kind: 'decision', question: 'admission', before: 'open', after: 'refusedWhen', editedRule: false, afterRule: refusalRule },
        ]);
        expect(ask).toContain('now it is refused under certain conditions (rule “A waived invoice cannot be paid”). Is that intended?');
    });
});

test('base review shows unmatched, removed and label-only rules and keeps unrelated open decisions in the report', async () => {
    const unmatched = `rule NoDispatchOnWaivedOrder "A waived order cannot dispatch" {
      for o: Order, s: Shipment by order
      never (o.invoiceWaived && s is Dispatched)
    }`;
    const removed = unmatched.replace('NoDispatchOnWaivedOrder', 'OldRule');
    const edited = WAIVER_SETTLED.replace('Refund a paid invoice when waived', 'Waived invoices must be refunded');
    await reviewModel(billing(WAIVER_SETTLED + removed), billing(edited + unmatched), (report, review, text) => {
        expect(review.ruleChanges).toMatchObject([
            { id: 'Sales.NoDispatchOnWaivedOrder', change: 'added', after: { unmatched: true } },
            { id: 'Sales.OldRule', change: 'removed', before: { unmatched: true } },
            { id: 'Sales.WaivedInvoiceIsNotCharged', change: 'changed', fields: ['label'] },
        ]);
        const { before, after } = review.ruleChanges[2];
        expect(before?.clauses).toEqual(after?.clauses);
        expect(before?.reading).toEqual(after?.reading);
        expect(review.topics.flatMap(({ orders }) => orders)).toEqual([]);
        expect(report.totals.topics).toBe(1);
        expect(report.persistent).toHaveLength(2);
        expect(review).not.toHaveProperty('persistent');
        const [reportText, ask, check] = text;
        expect(check).toContain('unmatched rules 1 Sales.NoDispatchOnWaivedOrder\nnext: `dt show Sales.NoDispatchOnWaivedOrder`');
        expect(reportText).toContain('“Refund a paid invoice when waived” — once settled');
        expect(reportText).toContain('“Waived invoices must be refunded” — once settled');
        expect(review.changes[0]).toMatchObject({
            kind: 'refusalIdentity',
            rule: 'Sales.OldRule',
            renamedTo: 'Sales.NoDispatchOnWaivedOrder',
            commands: expect.arrayContaining(['Sales.Shipment:dispatch']),
        });
        expect(reportText).toContain('Refusal reason renamed: Sales.OldRule → Sales.NoDispatchOnWaivedOrder, returned by');
        expect(reportText).toContain('2 open, 2 answered.');
        expect(reportText).not.toContain('cannot be stated yet');
        expect(ask).toStartWith('No open business questions for this change.');
        expect(ask).toContain('Refusal reason renamed: Sales.OldRule → Sales.NoDispatchOnWaivedOrder, returned by');
        expect(ask).toEndWith('- 2 open items are outside this change. Leave them open unless answered.');
    });
});

test('base review includes a newly matched conditional rule and edits to a rule body', async () => {
    const zero = `rule Subset "The shipped lines exist on the order" {
      for o: Order, s: Shipment by order
      never (s is Dispatched && s.lines.some(l => !o.lines.some(x => x == l)))
    }`;
    await reviewModel(
        shipping(NO_DISPATCH),
        shipping(NO_DISPATCH.replace('o is Cancelled && s is Dispatched', 'o is Placed && s is Dispatched') + zero),
        (_report, review, text) => {
            expect(review.ruleChanges).toMatchObject([
                { id: 'Shipping.CancelOrDispatch', change: 'changed', fields: ['body'] },
                { id: 'Shipping.Subset', change: 'added', after: { unmatched: false } },
            ]);
            const topic = review.topics.find(({ id }) => id === 'Shipping.Order.cancelLine~Shipping.Shipment.dispatch')!;
            const order = topic.orders.find(({ first, second }) => first === dispatchShipment && second === lineOrder)!;
            const item = order.items.find(({ question }) => question === 'admission')!;
            expect(item).toMatchObject({ change: 'changed', before: { status: 'open' } });
            expect(evaluationOf(review, item.after)?.review?.rules).toContainEqual({
                ruleId: 'Shipping.Subset',
                clause: 'Shipping.Subset#never',
                result: expect.objectContaining({
                    testCredit: 'conditionalRefusal',
                    answer: expect.objectContaining({ basis: 'stated', decision: 'refusedWhen' }),
                }),
            });
            const [reportText, ask] = text;
            expect(reportText).toContain('Rule Shipping.CancelOrDispatch · changed (body)');
            expect(reportText).toContain('conditional refusal: Shipping.Subset');
            expect(ask).not.toContain('Condition comes from rule Shipping.Subset');
        },
    );
}, 30_000);

test('N2/N7 distinguish identity writes, unknown changes, and provable changes', async () => {
    await withQuestionsModel(async (read) => {
        for (const change of ['before.lines', 'before.lines.map(l => l)', 'before.lines.filter(l => l != line)', '[...before.lines, line]']) {
            const report = await read(shipping(LINE_STEP, change));
            const item = closureItem(report, dispatchShipment, lineOrder, 'admission');
            const admission = results(item)[0];
            const outcome = results(closureItem(report, dispatchShipment, lineOrder, 'outcome'))[0];
            if (change.includes('filter')) {
                expect(admission).toMatchObject({
                    answer: { decision: 'refusedOnChange', basis: 'stated' },
                    testCredit: 'conditionalRefusal',
                });
                expect(outcome?.obligations).toContainEqual(
                    expect.objectContaining({
                        kind: 'equalValue',
                        closable: true,
                        subject: expect.objectContaining({ fields: ['lines'], events: ['Shipping.LineCancelled'] }),
                    }),
                );
                expect(outcome?.answer?.decision).not.toBe('notApplicable');
            } else if (change.startsWith('before.')) {
                expect(admission).toMatchObject({ testCredit: 'none', relatedRules: [{ kind: 'partial', detail: 'the declared change is an identity' }] });
                expect(admission?.answer).toBeUndefined();
                expect(item.status).toBe('open');
            } else {
                expect(admission).toMatchObject({ answer: { decision: 'refused', basis: 'evaluated' }, testCredit: 'refusal' });
                expect(outcome?.answer?.decision).toBe('notApplicable');
            }
        }
        const mixed = shipping(LINE_STEP)
            .replace('    state Placed', '    state Placed\n    initial Placed')
            .replace(
                'create command place(id: OrderId) -> Placed changes id = id, lines = [1, 2]',
                'create command place(id: OrderId) { outcome placed: -> Placed changes id = id, lines = [1, 2] }',
            )
            .replace(
                'Placed -> Placed changes lines = before.lines.filter(l => l != line) emits LineCancelled',
                `{
                outcome identity: Placed -> Placed select { line == 0 } changes lines = before.lines emits LineCancelled
                outcome opaque: Placed -> Placed select { line != 0 } changes lines emits LineCancelled
            }`,
            );
        const item = closureItem(await read(mixed), dispatchShipment, lineOrder, 'admission');
        const admission = results(item)[0];
        expect(admission).toMatchObject({ testCredit: 'none', relatedRules: [{ kind: 'partial', detail: 'the declared change is an identity' }] });
        expect(admission?.answer).toBeUndefined();
        expect(item.status).toBe('open');
    });
});

test('the guarded filter requires an unshadowed witness and proves every rejected disjunct', async () => {
    await withQuestionsModel(async (read) => {
        const guarded = shipping(LINE_STEP, 'before.lines.filter(x => line == 0 || x != line)');
        for (const [requirement, expected] of [
            ['line != 0 && lines.some(y => y == line)', 'refused'],
            ['lines.some(y => y == line && !(line == 0))', 'refused'],
            ['lines.some(y => y == line)', 'refusedOnChange'],
            ['line != 0 && lines.some(y => y != line)', 'refusedOnChange'],
        ] as const) {
            const model = guarded.replace('Placed -> Placed changes lines', `Placed -> Placed requires present { ${requirement} } else Missing changes lines`);
            expect(results(closureItem(await read(model), dispatchShipment, lineOrder, 'admission'))[0]?.answer?.decision).toBe(expected);
        }
        const otherCollection = guarded
            .replace('cancelLine(line: Int) Placed -> Placed', 'cancelLine(line: Int, other: Int[0..*]) Placed -> Placed')
            .replace(
                'Placed -> Placed changes lines',
                'Placed -> Placed requires present { line != 0 && other.some(y => y == line) } else Missing changes lines',
            );
        expect(results(closureItem(await read(otherCollection), dispatchShipment, lineOrder, 'admission'))[0]?.answer?.decision).toBe('refusedOnChange');
    });
});

const quantities = (model: string) =>
    model
        .replaceAll('lines: Int[0..*]', 'units: Int\n    lines: Int[0..*]')
        .replace('lines = [1, 2]', 'lines = [1, 2], units = 2')
        .replace('order = order, lines = []', 'order = order, lines = [], units = 0')
        .replace('command dispatch()', 'command dispatch(count: Int)')
        .replace('changes lines = [1]', 'changes lines = [1], units = count')
        .replace('command removeLine() Requested -> Requested', 'command removeLine(count: Int) Requested -> Requested changes units = count');

const isPreview = ({ identity }: { identity: string }) => /^dtq\/1\|preview(?:Window|Delivery)\|/.test(identity);

type LedgerRow = {
    topic: string;
    identity: string;
    text: string;
    covers?: PreviewCoverage;
    annotation?:
        | 'new'
        | 'covered by an earlier preview'
        | 'related to an earlier preview'
        | 'previously recorded, still open'
        | 'narrowed from an earlier sheet';
    narrowedFrom?: { sheet: number; row: number; text: string; residual: string };
    deferredBy?: { name: string; said: string; on: string };
    earlierPreview?: { identity: string; text: string; relation: 'related' | 'covered' };
};

async function ledgerRows(args: string[], ...options: string[]) {
    const result = await runAsk(args, ...options, '--json');
    expect(result.err).toEqual(options.includes('--record') ? [expect.stringMatching(/^Recorded sheet \d+ in /)] : []);
    expect(result.code).toBe(0);
    const sheet = JSON.parse(result.out[0]!);
    await expectReportSchema(sheet);
    return sheet.rows as LedgerRow[];
}

// Reconstruct the rows that were recorded for a particular exchange in the fixture's current scope.
async function replayLedger(file: string, template: string, rows: readonly LedgerRow[]) {
    const { format, scope } = JSON.parse(await readFile(template, 'utf8'));
    const sheets = [
        {
            seq: 1,
            rows: rows.map(({ identity, text }) => ({ identity, text, tier: 'exact' })),
        },
    ];
    const digest = createHash('sha256').update(JSON.stringify(sheets)).digest('hex');
    await writeFile(file, JSON.stringify({ format, scope, sheets, digest }));
}

async function evaluatedObligations(source: string | { path: string; text: string }[]) {
    const { model, sourceModel } = await analyzeDomain(typeof source === 'string' ? [{ path: 'model.dt', text: source }] : source);
    expect(model).toBeDefined();
    const occurrences = questionOccurrences();
    const coverage = questionAnswers(model!, sourceModel, undefined, occurrences);
    const open = (topic: string, lines: Parameters<typeof occurrences.obligations>[0]) =>
        occurrences.obligations(lines).flatMap((entry) => (entry.obligation.dischargedBy ? [] : [{ topic, ...entry }]));
    const obligations = policyQuestions(model!).flatMap(({ topics, findings }) =>
        topics.flatMap(({ id, emitter }) => {
            const command = emitter && commandId(emitter.aggregate, emitter.command);
            return findings
                .filter(({ edge }) => edge.emitter?.id === command)
                .flatMap((finding) =>
                    finding.paths.flatMap((path) =>
                        (['pathFirst', 'emitterFirst'] as const).flatMap((order) => {
                            const { admission, outcome } = coverage.evaluate(finding, path, order);
                            return [...open(id, admission.obligations), ...open(id, outcome.obligations)];
                        }),
                    ),
                );
        }),
    );
    for (const { topic, obligation } of coverage.externalReactions()) obligations.push(...open(topic, [obligation]));
    return obligations;
}

async function expectExactObligations(source: string, rows: LedgerRow[]) {
    const key = ({ topic, identity }: Pick<LedgerRow, 'topic' | 'identity'>) => JSON.stringify([topic, identity]);
    const expected = [...new Set((await evaluatedObligations(source)).map(key))].sort();
    const exact = rows
        .filter(({ identity }) => !/^dtq\/1\|(admission|outcome|review|previewWindow|previewDelivery)\|/.test(identity))
        .map(key)
        .sort();
    expect(exact).toEqual(expected);
}

test('X4q first-sheet ledger relates timing and outcomes and covers delivery failures across five rule sets', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-x4q-asked-'));
    try {
        const fixture = join(import.meta.dir, 'fixtures/decisions-x4q');
        const cases = join(fixture, 'rounds');
        const names = (await readdir(fixture)).filter((name) => name.endsWith('.dt')).sort();
        const originals = await Promise.all(
            names.map(async (path) => ({
                path,
                text: await readFile(
                    join(['dispatch.dt', 'stock.dt'].includes(path) ? cases : fixture, ['dispatch.dt', 'stock.dt'].includes(path) ? `${path}.txt` : path),
                    'utf8',
                ),
            })),
        );
        await writeFile(join(root, 'domaintrail.jsonc'), await readFile(join(fixture, 'domaintrail.jsonc')));
        const write = (sources: typeof originals) => Promise.all(sources.map(({ path, text }) => writeFile(join(root, path), text)));
        await write(originals);
        const args = ['-r', root, 'ask'];
        const file = join(root, 'asked.json');
        const english = await run(...args, '--record', file);
        const japanese = await run(...args, '--lang', 'ja');
        const recorded = JSON.parse(await readFile(file, 'utf8')).sheets[0].rows as LedgerRow[];
        expect(recorded).toHaveLength(140);
        expect(english.err).toEqual([`Recorded sheet 1 in ${file}`]);
        expect(japanese.err).toEqual([]);
        for (const [sheet, chars, guide] of [
            [english, 8_800, 'A leading status is the status already reached. Steps listed at the end are in the order they happen.'],
            [japanese, 6_400, '先頭の状態はすでに到達した状態です。末尾の順序は処理が行われる順番です。'],
        ] as const) {
            expect(sheet.code).toBe(0);
            const text = sheet.out.join('\n').split('\n## ')[0].trimEnd();
            expect(text.match(/^ +\d+\. /gm)).toHaveLength(23);
            expect(text.match(/^ +\d+\) /gm)).toHaveLength(21);
            expect(text).not.toMatch(/^\s*(?:Order [12]|順序 [12]|“[^”]+” → “[^”]+”|「[^」]+」 → 「[^」]+」)\s*$/m);
            expect(text.split('\n').filter((line) => line.trim() === guide)).toHaveLength(7);
            expect(text.length).toBeLessThanOrEqual(chars);
        }
        expect(english.out.join('\n')).not.toContain('In another case');
        const unchanged = (await run(...args, '--asked', file)).out.join('\n');
        expect(unchanged).not.toMatch(/Covered by an earlier preview|Related to an earlier question/);
        expect(english.out.join('\n')).toMatch(
            /Already decided in applicable cases · [^\n]* ends in [^\n]*Still to decide · [^\n]*\n(?:[^\n]*\n)?[^\n]*\(a\) when/,
        );
        const firstSheetLines = english.out.map((line) => line.trimStart().replace(/^\d+[.)] /, ''));
        for (const { text, covers } of recorded) {
            if (!covers) continue;
            for (const line of text.split('\n')) expect(firstSheetLines).toContain(line);
        }
        // As in the Y1q dispatch/refusal exchange, two different delivery failures share one order.
        const order = (row: LedgerRow) => JSON.parse(decodeURIComponent(row.identity.split('|')[2])).slice(0, 3);
        const deliveryOrder = recorded.find(
            (row) => row.covers?.kind === 'delivery' && order(row).includes('Billing.CreditLine:refuse') && order(row).includes('Dispatch.Shipment:dispatch'),
        );
        expect(deliveryOrder).toBeDefined();
        const orderKey = JSON.stringify(order(deliveryOrder!));
        const sameOrder = (row: LedgerRow) => JSON.stringify(order(row)) === orderKey;
        const firstAdmission = recorded.find((row) => row.identity.includes('|admission|') && sameOrder(row));
        expect(firstAdmission).toBeDefined();
        const partialSheet = join(root, 'partial-asked.json');
        await replayLedger(partialSheet, file, [firstAdmission!]);
        const freshDeliveries = (await ledgerRows(args, '--asked', partialSheet)).filter((row) => row.identity.includes('|previewDelivery|') && sameOrder(row));
        expect(new Set(freshDeliveries.map(({ identity }) => identity)).size).toBeGreaterThanOrEqual(2);
        expect(freshDeliveries.every(({ annotation }) => annotation === 'new')).toBe(true);

        const scenarioSpecs = JSON.parse(await readFile(join(cases, 'rules.json'), 'utf8')) as Record<
            string,
            {
                rules: Record<string, string>;
            }
        >;
        const withRules = (rules: Record<string, string>) =>
            originals.map(({ path, text }) => {
                const end = text.lastIndexOf('}');
                return { path, text: text.slice(0, end) + (rules[path] ?? '') + text.slice(end) };
            });

        // Hand-checked identities from the X4q exchange. Hash the full keys to keep
        // the expectations readable. The optional third value identifies the earlier prompt.
        type ExpectedRow = [string, string, string?];
        const expected: Record<string, { count: number; fresh: ExpectedRow[]; related: ExpectedRow[]; covered: ExpectedRow[]; narrowed?: ExpectedRow[] }> = {
            'trial-full': {
                count: 109,
                narrowed: [
                    ['cb5209c298641dca', 'admission'],
                    ['8452554613bd0acc', 'admission'],
                ],
                fresh: [
                    ['5d952ee82e2964e2', 'admission'],
                    ['1905a9b86949f86e', 'admission'],
                    ['27facd2e2f215adb', 'admission'],
                    ['c703b075f4840bda', 'admission'],
                ],
                related: [
                    ['a809870e4660288a', 'commitTime', '76f18254cb66cc5e'],
                    ['e30f095918caff9e', 'commitTime', '76f18254cb66cc5e'],
                    ['12cdfe57f4dd62dd', 'commitTime', 'dac03fbe9c03e4fd'],
                    ['99024b3e7ca54c82', 'commitTime', 'dac03fbe9c03e4fd'],
                    ['47cf32b7c7378e52', 'previewWindow', 'ad6c11270a0bd673'],
                    ['bda769651fa5c745', 'previewWindow', 'ad6c11270a0bd673'],
                ],
                covered: [
                    ['3f9e979fdc3a3f15', 'lostReaction', '0d2bf015c1827eb2'],
                    ['5c3be0f0ade5b8d8', 'lostReaction', '6baa50a493dda5dd'],
                    ['c722254cf9aa6f38', 'lostReaction', '68d162963ead30da'],
                    ['262fdee99dda04b2', 'lostReaction', '10af71418d155397'],
                ],
            },
            'settled-ship-lines': {
                count: 146,
                fresh: [],
                related: [
                    ['efce1eca43f3c252', 'outcome', '65c41d19b877936a'],
                    ['89d034a1950a3f01', 'outcome', '2e043ddee3367eb1'],
                    ['21dd4d7b05268ce2', 'outcome', '4fb54a85c38a6206'],
                    ['24a55d7a9c470e03', 'outcome', 'e2428c092eab153f'],
                    ['c097b63b5ee2be46', 'commitTime', 'a55768b9537e37a9'],
                    ['915ef8dabd9603d6', 'commitTime', '76f18254cb66cc5e'],
                ],
                covered: [],
            },
            'never-immediate-ship-lines': {
                count: 149,
                fresh: [
                    ['d52404b5352f5c20', 'admission'],
                    ['d2423688ff1190b5', 'admission'],
                    ['edb61e50d71fea1e', 'admission'],
                    ['a18c22c5393a9f02', 'admission'],
                ],
                related: [
                    ['efce1eca43f3c252', 'outcome', '65c41d19b877936a'],
                    ['89d034a1950a3f01', 'outcome', '2e043ddee3367eb1'],
                    ['21dd4d7b05268ce2', 'outcome', '4fb54a85c38a6206'],
                    ['24a55d7a9c470e03', 'outcome', 'e2428c092eab153f'],
                    ['7bc5683d30550dda', 'outcome', 'a55768b9537e37a9'],
                    ['067c1d1f44c19ca9', 'outcome', '76f18254cb66cc5e'],
                    ['47cf32b7c7378e52', 'previewWindow', 'ad6c11270a0bd673'],
                    ['bda769651fa5c745', 'previewWindow', 'ad6c11270a0bd673'],
                ],
                covered: [],
            },
            'never-cancel-after-dispatch': {
                count: 114,
                narrowed: [
                    ['cb5209c298641dca', 'admission'],
                    ['8452554613bd0acc', 'admission'],
                ],
                fresh: [
                    ['5d952ee82e2964e2', 'admission'],
                    ['1905a9b86949f86e', 'admission'],
                    ['27facd2e2f215adb', 'admission'],
                    ['c703b075f4840bda', 'admission'],
                ],
                related: [
                    ['47cf32b7c7378e52', 'previewWindow', 'ad6c11270a0bd673'],
                    ['bda769651fa5c745', 'previewWindow', 'ad6c11270a0bd673'],
                ],
                covered: [
                    ['3f9e979fdc3a3f15', 'lostReaction', '0d2bf015c1827eb2'],
                    ['5c3be0f0ade5b8d8', 'lostReaction', '6baa50a493dda5dd'],
                    ['c722254cf9aa6f38', 'lostReaction', '68d162963ead30da'],
                    ['262fdee99dda04b2', 'lostReaction', '10af71418d155397'],
                ],
            },
            'refuse-cancel-shipped': {
                count: 114,
                narrowed: [
                    ['2d144d82ac60fb51', 'admission'],
                    ['67046cd26a8576ee', 'admission'],
                ],
                fresh: [
                    ['9c990fad66be54ce', 'admission'],
                    ['649fe8b2a098c935', 'admission'],
                    ['819bff98881a0583', 'admission'],
                    ['07a25a1028c19446', 'admission'],
                ],
                related: [
                    ['47cf32b7c7378e52', 'previewWindow', 'ad6c11270a0bd673'],
                    ['bda769651fa5c745', 'previewWindow', 'ad6c11270a0bd673'],
                ],
                covered: [
                    ['3f9e979fdc3a3f15', 'lostReaction', '0d2bf015c1827eb2'],
                    ['5c3be0f0ade5b8d8', 'lostReaction', '6baa50a493dda5dd'],
                    ['c722254cf9aa6f38', 'lostReaction', '68d162963ead30da'],
                    ['262fdee99dda04b2', 'lostReaction', '10af71418d155397'],
                ],
            },
        };
        expect(Object.keys(scenarioSpecs)).toEqual(Object.keys(expected));
        const identityKey = (identity: string) => createHash('sha256').update(identity).digest('hex').slice(0, 16);
        const recordedByKey = new Map(recorded.map((row) => [identityKey(row.identity), row]));
        const oneLine = (text: string) => text.replaceAll(/\s+/g, ' ').trim();
        for (const [name, { rules }] of Object.entries(scenarioSpecs)) {
            await write(withRules(rules));
            const rows = await ledgerRows(args, '--asked', file);
            const rendered = await run(...args, '--asked', file);
            expect(rendered.code).toBe(0);
            expect(rendered.err).toEqual([]);
            const text = rendered.out.join('\n');
            const relatedSection = text.split('## Related to an earlier question\n')[1]?.split('\n## ')[0] ?? '';
            const { count, fresh, related, covered, narrowed = [] } = expected[name];
            expect(rows, name).toHaveLength(count);
            const toAsk = fresh.length + related.length + narrowed.length;
            expect(rendered.out[0]).toBe(
                `To ask or check: ${toAsk} (new ${fresh.length} + related ${related.length}${narrowed.length ? ` + narrowed ${narrowed.length}` : ''}) · covered: ${covered.length} · total: ${count}`,
            );
            const renderedJapanese = await run(...args, '--asked', file, '--lang', 'ja');
            expect(renderedJapanese.code).toBe(0);
            expect(renderedJapanese.out[0]).toBe(
                `質問・確認が必要: ${toAsk} 件（新規 ${fresh.length} 件 + 以前の質問に関連 ${related.length} 件${narrowed.length ? ` + 絞り込んだ質問 ${narrowed.length} 件` : ''}） · 確認済みの範囲: ${covered.length} 件 · 合計: ${count} 件`,
            );
            const rowsByKey = new Map(rows.map((row) => [identityKey(row.identity), row]));
            for (const [annotation, expectedRows, relation] of [
                ['new', fresh, undefined],
                ['narrowed from an earlier sheet', narrowed, undefined],
                ['related to an earlier preview', related, 'related'],
                ['covered by an earlier preview', covered, 'covered'],
            ] as const) {
                expect(
                    rows
                        .filter((row) => row.annotation === annotation)
                        .map((row) => identityKey(row.identity))
                        .sort(),
                    `${name}: ${annotation}`,
                ).toEqual(expectedRows.map(([key]) => key).sort());
                for (const [key, kind, earlier] of expectedRows) {
                    const row = rowsByKey.get(key)!;
                    expect(row.identity.split('|')[1]).toBe(kind);
                    if (annotation === 'narrowed from an earlier sheet') expect(row.narrowedFrom).toMatchObject({ sheet: 1, row: expect.any(Number) });
                    if (relation === 'related') expect(oneLine(relatedSection)).toContain(oneLine(row.text));
                    if (earlier && relation) {
                        const prompt = recordedByKey.get(earlier)!;
                        expect(row.earlierPreview).toEqual({ identity: prompt.identity, text: prompt.text, relation });
                        const quote = ` · “${oneLine(prompt.text)}”`;
                        expect(rendered.out.filter((line) => line.includes(quote))).toHaveLength(1);
                    }
                }
            }
            expect(rows.filter(({ annotation }) => annotation === 'previously recorded, still open')).toHaveLength(
                count - fresh.length - related.length - covered.length - narrowed.length,
            );
            if (related.length) expect(relatedSection).toContain('If the earlier answer states it, record it without asking again.');
            if (!covered.length) expect(text).not.toContain('Covered by an earlier preview');
        }

        const settledRule = (relation: string) =>
            withRules({
                'dispatch.dt': `\n  rule Adversarial "Adversarial" {\n    for o: Ordering.PurchaseOrder, s: Shipment by order\n    settled (!(s is Dispatched) || ${relation})\n  }\n`,
            });
        for (const [relation, kind, count] of [
            ['s.lines.length <= o.lines.length', 'commitTime', 2],
            ['s.lines.length == 0', 'commitTime', 2],
            ['o.lines.every(ol => s.lines.some(l => l.sku != ol.sku))', 'commitTime', 2],
            ['o.lines.length > 1', 'outcome', 6],
        ] as const) {
            await write(settledRule(relation));
            const rows = await ledgerRows(args, '--asked', file);
            const reopened = rows.filter(({ identity, annotation }) => identity.includes(`|${kind}|`) && annotation !== 'previously recorded, still open');
            expect(reopened, relation).toHaveLength(count);
            for (const row of reopened)
                expect(row).toMatchObject({
                    annotation: 'related to an earlier preview',
                    earlierPreview: { relation: 'related' },
                });
            expect(
                rows.some(({ annotation }) => annotation === 'covered by an earlier preview'),
                relation,
            ).toBe(false);
        }

        const changedFollowUps = settledRule('s.lines.length == o.lines.length').map(({ path, text }) => ({
            path,
            text: path === 'stock.dt' ? text.replace(/^ *policy ConsumeStockOnDispatch .*\n/m, '') : text,
        }));
        await write(changedFollowUps);
        const commits = (await ledgerRows(args, '--asked', file)).filter(({ identity }) => identity.includes('|commitTime|'));
        expect(commits).toHaveLength(2);
        for (const row of commits)
            expect(row).toMatchObject({
                annotation: 'related to an earlier preview',
                earlierPreview: { relation: 'related', text: expect.stringContaining('引当を出庫にする') },
            });

        const renamed = originals.map(({ path, text }) => ({
            path,
            text: path === 'stock.dt' ? text.replace(/(value AllocationLine[\s\S]*?\b)quantity: Quantity/, '$1pieceCount: Quantity') : text,
        }));
        expect(renamed).not.toEqual(originals);
        await write(renamed);
        const alternate = await ledgerRows(args);
        expect(alternate.some(({ text }) => text.includes('units per line for “引当を出庫にする” from “引当明細”'))).toBe(true);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}, 30_000);

test('the asked ledger preserves distinct commit relations, mixed reads and open conditionals', async () => {
    await withQuestionsModel(async (read, args) => {
        const file = join(args[1], 'asked.json');
        const equality = shipmentRule('AfterDispatch', 'settled (!(s is Dispatched) || s.units == o.units)');
        const inequality = shipmentRule('BoundAtDispatch', 'settled (!(s is Dispatched) || s.units <= o.units)');
        const source = quantities(shipping(equality));
        await read(source);
        const first = await ledgerRows(args, '--record', file);
        await expectExactObligations(source, first);
        const commitWith = (rows: LedgerRow[], op: string) =>
            rows.find(
                ({ identity }) =>
                    identity.includes('|commitTime|') && JSON.parse(decodeURIComponent(identity.split('|').at(-1)!))[6][0].includes(`"op":"${op}"`),
            );
        const firstCommit = commitWith(first, '==');
        expect(firstCommit).toBeDefined();
        const renamed = source
            .replace(/\bfor o:/g, 'for order:')
            .replace(/\bs: Shipment/g, 'shipment: Shipment')
            .replaceAll('o.units', 'order.units')
            .replaceAll('s.units', 'shipment.units')
            .replace('(s is Dispatched)', '(shipment is Dispatched)')
            .replace('aggregate Shipment {', 'aggregate Shipment "出荷" {');
        await read(renamed);
        const localized = await ledgerRows(args, '--asked', file, '--lang', 'ja');
        expect(localized.map(({ identity }) => identity).sort()).toEqual(first.map(({ identity }) => identity).sort());
        expect(localized.every(({ annotation }) => annotation === 'previously recorded, still open')).toBe(true);
        expect(localized.find(({ identity }) => identity === firstCommit?.identity)?.text).toContain('後続処理');

        const expanded = quantities(shipping(equality + inequality + shipmentRule('DispatchAfterLineChange', 'allow s.dispatch while o.lines.length > 0')));
        await read(expanded);
        const later = await ledgerRows(args, '--asked', file);
        await expectExactObligations(expanded, later);
        expect(later).toContainEqual({ ...firstCommit!, annotation: 'previously recorded, still open' });
        const newCommit = commitWith(later, '<=');
        expect(newCommit).toMatchObject({ text: expect.stringContaining('“BoundAtDispatch”'), annotation: 'related to an earlier preview' });
        expect(firstCommit!.text).toContain('“AfterDispatch”');
        const admissions = (rows: LedgerRow[]) => rows.filter(({ identity }) => identity.includes('|admission|'));
        expect(admissions(later).length).toBeLessThan(admissions(first).length);
        expect(admissions(later).length).toBeGreaterThan(0);
        expect(admissions(later).every(({ annotation }) => annotation === 'previously recorded, still open')).toBe(true);
        const text = (await runAsk(args, '--asked', file)).out.join('\n');
        const [earlierSections, presentedSection] = text.split('## Previously recorded, still open');
        expect(earlierSections.split('## Related to an earlier question')[1]).toContain('“BoundAtDispatch”');
        expect(presentedSection).toContain('“AfterDispatch”');
        expect(presentedSection).toContain('skipped under a condition');
    });
});

test('an open timing preview relates to new commit predicates over the same fields', async () => {
    await withQuestionsModel(async (read, args) => {
        const ledger = join(args[1], 'asked.json');
        const before = quantities(shipping(''));
        await read(before);
        const first = await ledgerRows(args, '--record', ledger);
        expect(first.some(({ identity }) => identity.includes('|previewWindow|'))).toBe(true);

        const later = quantities(
            shipping(
                shipmentRule('MatchUnits', 'settled (!(s is Dispatched) || s.units == o.units)') +
                    shipmentRule('LimitUnits', 'settled (!(s is Dispatched) || s.units <= o.units)'),
            ),
        );
        await read(later);
        const rows = await ledgerRows(args, '--asked', ledger);
        await expectExactObligations(later, rows);
        const commits = rows.filter(({ identity }) => identity.includes('|commitTime|'));
        expect(commits.length).toBeGreaterThanOrEqual(2);
        expect(commits.every(({ annotation }) => annotation !== 'covered by an earlier preview')).toBe(true);
        for (const title of ['MatchUnits', 'LimitUnits']) {
            expect(commits).toContainEqual(
                expect.objectContaining({
                    text: expect.stringContaining(title),
                    annotation: 'related to an earlier preview',
                    earlierPreview: expect.objectContaining({ relation: 'related', text: expect.stringContaining('(a) when') }),
                }),
            );
        }
    });
});

test('delivery credit requires the same case, transition, writes, emitted event and subscribers', async () => {
    await withQuestionsModel(async (read, args) => {
        const ledger = join(args[1], 'asked.json');
        const before = quantities(shipping(''))
            .replace('command cancel() Requested -> Cancelled', 'command cancel() Requested -> Cancelled\n    command returnShipment() Dispatched -> Cancelled')
            .replace('Requested -> Requested changes units = count', 'Requested -> Requested changes units = count emits LineRemoved')
            .replace('  policy RemoveLine', '  event LineRemoved {}\n  policy RemoveLine');
        await read(before);
        const recorded = await ledgerRows(args, '--record', ledger);
        expect(recorded.some(({ identity }) => identity.includes('|previewDelivery|'))).toBe(true);

        const withRule = before.replace(
            '  event LineRemoved',
            `
          rule RefuseRemoval "The reaction cannot update the shipment" {
            for o: Order, s: Shipment by order
            never (o is Placed && s.units changes)
          }
          event LineRemoved`,
        );
        await read(withRule);
        const rows = await ledgerRows(args, '--asked', ledger);
        await expectExactObligations(withRule, rows);
        expect(rows.filter(({ identity }) => identity.includes('|lostReaction|')).map(({ identity: _, ...row }) => row)).toContainEqual(
            expect.objectContaining({
                annotation: 'covered by an earlier preview',
                earlierPreview: expect.objectContaining({ relation: 'covered', text: expect.stringContaining('Line removed') }),
            }),
        );

        const withSubscriber = withRule.replace('  policy RemoveLine', '  policy FollowRemoval when LineRemoved -> Shipment.cancel\n  policy RemoveLine');
        await read(withSubscriber);
        const changed = await ledgerRows(args, '--asked', ledger);
        await expectExactObligations(withSubscriber, changed);
        expect(changed).toContainEqual(
            expect.objectContaining({
                identity: expect.stringContaining('|lostReaction|'),
                annotation: 'new',
                text: expect.stringContaining('would not reach'),
            }),
        );
    });
});

test('evaluated refusal removes the window and conditional refusal preserves the equal-value row', async () => {
    await withQuestionsModel(async (read, args) => {
        const previews = (rows: LedgerRow[]) =>
            rows.filter(({ identity }) => {
                if (!identity.includes('|previewWindow|')) return false;
                const [, first, second] = JSON.parse(decodeURIComponent(identity.split('|')[2]));
                return first === dispatchShipment && second === lineOrder;
            });
        const withEffects = (rule: string, write?: string) => quantities(shipping(rule, write));
        const open = withEffects('');
        await read(open);
        expect(previews(await ledgerRows(args)).length).toBeGreaterThan(0);

        const conditional = withEffects(LINE_STEP);
        await read(conditional);
        const conditionalRows = await ledgerRows(args);
        await expectExactObligations(conditional, conditionalRows);
        expect(previews(conditionalRows).some(({ text }) => text.includes('goes ahead'))).toBe(true);
        expect(conditionalRows.some(({ identity }) => identity.includes('|equalValue|'))).toBe(true);

        const refused = withEffects(LINE_STEP, '[...before.lines, line]');
        const report = await read(refused);
        expect(results(closureItem(report, dispatchShipment, lineOrder, 'outcome'))[0]?.answer?.decision).toBe('notApplicable');
        const rows = await ledgerRows(args);
        expect(previews(rows)).toEqual([]);
        await expectExactObligations(refused, rows);
    });
});

test('an equal-value obligation becomes new when its side effect changes', async () => {
    await withQuestionsModel(async (read, args) => {
        const ledger = join(args[1], 'asked.json');
        const source = (units: number) =>
            quantities(shipping(LINE_STEP)).replace(
                'changes lines = before.lines.filter(l => l != line) emits LineCancelled',
                `changes lines = before.lines.filter(l => l != line), units = ${units} emits LineCancelled`,
            );
        await read(source(0));
        const initial = (await ledgerRows(args, '--record', ledger)).filter(({ identity }) => identity.includes('|equalValue|'));
        expect(initial.length).toBeGreaterThan(0);
        expect(initial.every(({ text }) => !text.includes('units = 0'))).toBe(true);
        await read(source(1));
        const rows = await ledgerRows(args, '--asked', ledger);
        const changed = rows.filter(({ identity }) => identity.includes('|equalValue|'));
        expect(changed).toHaveLength(initial.length);
        expect(changed.every(({ text, annotation }) => !text.includes('units = 1') && annotation === 'new')).toBe(true);
        await expectExactObligations(source(1), rows);
    });
});

test('opposite commit predicates survive the evaluator merge with distinct requester wording', async () => {
    await withQuestionsModel(async (read, args) => {
        const source = quantities(
            shipping(
                shipmentRule('MatchWhenDispatched', 'settled (!(s is Dispatched) || (s.units == o.units))') +
                    shipmentRule('DifferWhenDispatched', 'settled (!(s is Dispatched) || !(s.units == o.units))'),
            ),
        );
        const report = await read(source);
        const item = closureItem(report, lineOrder, dispatchShipment, 'outcome');
        expect(results(item)[0]?.obligations?.filter(({ kind }) => kind === 'commitTime')).toHaveLength(1);
        const rows = await ledgerRows(args);
        await expectExactObligations(source, rows);
        const commits = rows.filter(({ identity }) => identity.includes('|commitTime|'));
        expect(commits.some(({ text }) => text.includes('“MatchWhenDispatched”'))).toBe(true);
        expect(commits.some(({ text }) => text.includes('“DifferWhenDispatched”'))).toBe(true);
        expect(commits.map(({ text }) => text).join('\n')).not.toContain('s.units');
    });
});

test('state-only skipped effects, new writes and new orders change only their own rows', async () => {
    await withQuestionsModel(async (read, args) => {
        const ledger = join(args[1], 'asked.json');
        const original = billing('', '', 'create command archive(id: InvoiceId, order: OrderId) -> Refunded changes id = id, order = order');
        await read(original);
        const first = (await ledgerRows(args, '--record', ledger)).filter((row) => !isPreview(row));
        await expectExactObligations(original, first);
        const skipped = first.filter(({ identity }) => identity.includes('|skippedEffect|'));
        expect(skipped.length).toBeGreaterThan(0);
        expect(
            skipped.some(({ identity }) => {
                const payload = JSON.parse(decodeURIComponent(identity.split('|').at(-1)!))[6];
                return payload[1].some(([, writes, emits]: [unknown, unknown[], unknown[]]) => !writes.length && !emits.length) && payload[2] === true;
            }),
        ).toBe(true);

        const newWrite = original
            .replace('    state Issued', '    voided: Bool\n    state Issued')
            .replace('changes id = id, order = order\n    command pay', 'changes id = id, order = order, voided = false\n    command pay')
            .replace('-> Refunded changes id = id, order = order', '-> Refunded changes id = id, order = order, voided = false')
            .replace('command void() Issued -> Voided', 'command void() Issued -> Voided changes voided = true');
        await read(newWrite);
        const afterWrite = (await ledgerRows(args, '--asked', ledger)).filter((row) => !isPreview(row));
        await expectExactObligations(newWrite, afterWrite);
        const changed = afterWrite.filter(({ annotation }) => annotation === 'new');
        expect(changed).toHaveLength(skipped.length);
        expect(changed.every(({ identity }) => identity.includes('|skippedEffect|') && decodeURIComponent(identity).includes('"voided"'))).toBe(true);
        expect(
            afterWrite
                .filter(({ annotation }) => annotation !== 'new')
                .map(({ identity }) => identity)
                .sort(),
        ).toEqual(
            first
                .filter(({ identity }) => !identity.includes('|skippedEffect|'))
                .map(({ identity }) => identity)
                .sort(),
        );

        const newOrder = original.replace('    command void()', '    command settle() Issued -> Paid\n    command void()');
        await read(newOrder);
        const afterOrder = (await ledgerRows(args, '--asked', ledger)).filter((row) => !isPreview(row));
        expect(
            afterOrder
                .filter(({ annotation }) => annotation !== 'new')
                .map(({ identity }) => identity)
                .sort(),
        ).toEqual(first.map(({ identity }) => identity).sort());
        const newRows = afterOrder.filter(({ annotation }) => annotation === 'new');
        expect(newRows.length).toBeGreaterThan(0);
        expect(newRows.every(({ identity }) => decodeURIComponent(identity).includes('Sales.Invoice:settle'))).toBe(true);
        await read(newOrder.replace('command settle()', 'command settleInvoice()'));
        const afterRename = (await ledgerRows(args, '--asked', ledger)).filter((row) => !isPreview(row));
        expect(
            afterRename
                .filter(({ annotation }) => annotation === 'new')
                .map(({ identity }) => identity)
                .sort(),
        ).toEqual(
            newRows
                .map(({ identity }) => identity.replaceAll(encodeURIComponent('Sales.Invoice:settle'), encodeURIComponent('Sales.Invoice:settleInvoice')))
                .sort(),
        );
    });
});

// Y1q round 2: payment leaves the invoice Paid, and refund can move it to Refunded before the waiver.
const paidWaiver = (guard: string) => `rule PaidInvoiceCanBeWaived "Accept a waiver after payment" {
  for o: Order, i: Invoice by order
  allow o.waiveInvoice while ${guard}
}`;
const waiverReplay = (rules: string) => billing(rules, '', 'command refund() "返金する" Paid -> Refunded');
const payThenWaive = ({ identity }: { identity: string }) => {
    if (!identity.startsWith('dtq/1|admission|')) return false;
    const [, first, second] = JSON.parse(decodeURIComponent(identity.split('|')[2]));
    return first === pay && second === waive;
};

test('Y1q payment then waiver moves the immediate guard residual to the developer section', async () => {
    await withQuestionsModel(async (read, args) => {
        const report = await read(waiverReplay(paidWaiver('i is Paid')));
        expect(closureItem(report, pay, waive, 'admission').status).toBe('open');
        const ledger = join(args[1], 'asked.json');
        const json = JSON.parse((await runAsk(args, '--json', '--record', ledger)).out[0]!);
        await expectReportSchema(json);
        expect(json.rows.filter(payThenWaive)).toEqual([]);
        const hint = json.developer.immediateHints.find(payThenWaive);
        expect(hint?.text).toContain('Rule Sales.PaidInvoiceCanBeWaived');
        expect(hint?.text).toContain('“請求書 is 支払済み”');
        expect(hint?.text).toContain('“返金する” (請求書 支払済み → 返金済み)');
        expect(hint?.text).toContain('Otherwise leave it open and report it.');
        expect(JSON.parse(await readFile(ledger, 'utf8')).sheets[0].rows.filter(payThenWaive)).toEqual([]);
        expect((await runAsk(args, '--asked', ledger)).out.join('\n')).toContain('Open items with guard hints: 1');

        await read(waiverReplay(paidWaiver('i is Paid') + paidWaiver('i is Paid && !o.invoiceWaived').replace('PaidInvoiceCanBeWaived', 'CanWaiveOnce')));
        const mixed = JSON.parse((await runAsk(args, '--json')).out[0]!);
        expect(mixed.developer.immediateHints.find(payThenWaive)).toBeDefined();
        expect(mixed.rows.find(payThenWaive)?.text).toContain('invoice waived');
        expect(mixed.rows.find(payThenWaive)?.text).not.toContain('when follow-up steps can change the decision');

        await read(waiverReplay(paidWaiver('i is Paid').replace('Invoice by order', 'Invoice by order, s: Shipment by order')));
        const missing = JSON.parse((await runAsk(args, '--json')).out[0]!);
        expect(missing.developer.immediateHints?.find(payThenWaive)?.text).toContain('widen the guard');
        expect(missing.rows.find(payThenWaive)?.text).toContain('when a related record cannot be identified');

        const widened = await read(waiverReplay(paidWaiver('i is Paid | Refunded')));
        expect(closureItem(widened, pay, waive, 'admission').status).toBe('answered');
        expect((await runAsk(args)).out.join('\n')).not.toContain('Open items with guard hints');
        expect((await ledgerRows(args)).filter(payThenWaive)).toEqual([]);
    });
});

test('Y1q non-immediate residual narrows a whole recorded row while exact matches keep precedence', async () => {
    await withQuestionsModel(async (read, args) => {
        await read(waiverReplay(''));
        const ledger = join(args[1], 'asked.json');
        const initial = await ledgerRows(args, '--record', ledger);
        const earlier = initial.find(payThenWaive);
        expect(earlier).toBeDefined();
        const partial = paidWaiver('i is Paid && !o.invoiceWaived');
        await read(waiverReplay(partial));
        const [narrowed] = (await ledgerRows(args, '--asked', ledger)).filter(payThenWaive);
        expect(narrowed).toMatchObject({
            annotation: 'narrowed from an earlier sheet',
            narrowedFrom: { sheet: 1, row: initial.indexOf(earlier!) + 1, text: earlier!.text, residual: expect.stringContaining('invoice waived') },
        });
        const sheet = (await runAsk(args, '--asked', ledger)).out.join('\n');
        expect(sheet).toContain('Narrowed from an earlier sheet (sheet 1, row');
        expect(sheet).toContain('Still to decide:');
        expect(sheet.split('## Narrowed from an earlier sheet')[0]).not.toContain('Remaining conditions · 請求書 is 支払済み');
        const residualLedger = join(args[1], 'residual.json');
        await ledgerRows(args, '--record', residualLedger);
        expect((await ledgerRows(args, '--asked', residualLedger)).find(payThenWaive)?.annotation).toBe('previously recorded, still open');
        await read(waiverReplay(paidWaiver('i is Refunded && o.invoiceWaived')));
        expect((await ledgerRows(args, '--asked', residualLedger)).find(payThenWaive)?.annotation).toBe('new');
    });
});

test('recording the same whole question twice keeps its earliest sheet and row when narrowed', async () => {
    await withQuestionsModel(async (read, args) => {
        await read(waiverReplay(''));
        const ledger = join(args[1], 'asked.json');
        const first = await ledgerRows(args, '--record', ledger);
        await ledgerRows(args, '--asked', ledger, '--record', ledger);
        expect(JSON.parse(await readFile(ledger, 'utf8')).sheets).toHaveLength(2);
        await read(waiverReplay(paidWaiver('i is Paid && !o.invoiceWaived')));
        expect((await ledgerRows(args, '--asked', ledger)).find(payThenWaive)).toMatchObject({
            annotation: 'narrowed from an earlier sheet',
            narrowedFrom: { sheet: 1, row: first.findIndex(payThenWaive) + 1, text: first.find(payThenWaive)!.text },
        });
    });
});

test('Y1q waiver rule leaks into the cancel-line then cancel admission from round 3', async () => {
    // As in Y1q, both cancellation commands affect invoice follow-ups, but neither writes invoiceWaived.
    const model = (rule: string) =>
        billing(
            `policy RefundOnCancel when Cancelled -> Invoice.refund
             policy AdjustOnCancelLine when LineCancelled -> Invoice.adjust
             policy CancelShipment when Cancelled -> Shipment.cancel
             policy RemoveShipmentLine when LineCancelled -> Shipment.removeLine
             ${rule}`,
            `command cancelLine() Open -> Open changes hasLines = false emits LineCancelled
             command cancel() Open -> Cancelled emits Cancelled`,
            'command adjust() Paid -> Paid changes adjusted = true\n             command refund() Paid -> Refunded',
        )
            .replace(
                '  aggregate Order',
                '  event Cancelled { references orderId: OrderId -> Order from emitter }\n  event LineCancelled { references orderId: OrderId -> Order from emitter }\n  aggregate Order',
            )
            .replace('    state Open', '    hasLines: Bool\n    state Open\n    state Cancelled')
            .replace('place(id: OrderId)', 'place(id: OrderId, waived: Bool)')
            .replace('invoiceWaived = false', 'invoiceWaived = waived, hasLines = true')
            .replace('    state Issued', '    adjusted: Bool\n    state Issued')
            .replace('-> Issued changes id = id, order = order', '-> Issued changes id = id, order = order, adjusted = false')
            .replace('    state Requested', '    state Cancelled\n    state Requested')
            .replace(
                '    command dispatch()',
                '    command cancel() Requested -> Cancelled\n    command removeLine() Requested -> Requested\n    command dispatch()',
            );
    const deferred = `undecided CancelAfterLineCancel {
      between Order.cancelLine -> Order.cancel
      about admission
      said "I have no decision." on 2026-12-03
    }`;
    const rule = `rule WaiverRequiresInvoice "Only orders with an invoice can be waived" {
      for o: Order, i: Invoice? by order
      never (o.invoiceWaived && i == null)
    }`;
    const cancel = 'Sales.Order:cancel';
    const cancelLine = 'Sales.Order:cancelLine';
    const afterLineCancellation = ({ identity }: { identity: string }) => {
        if (!identity.startsWith('dtq/1|admission|')) return false;
        const [, first, second] = JSON.parse(decodeURIComponent(identity.split('|')[2]));
        return first === cancelLine && second === cancel;
    };
    await withQuestionsModel(async (read, args) => {
        const previous = await read(model(deferred).replaceAll('references orderId: OrderId -> Order from emitter', 'orderId: OrderId'));
        expect(closureItem(previous, cancelLine, cancel, 'admission').status).toBe('open');
        commitBaseline(args[1]);
        const base = [...args, '--base', 'HEAD'];
        const roundOne = await read(model(deferred + rule.replace('o.invoiceWaived && i == null', 'i == null && o.invoiceWaived changes')));
        expect(closureItem(roundOne, cancelLine, cancel, 'admission').status).toBe('answered');
        const ledger = join(args[1], 'asked.json');
        await ledgerRows(base, '--record', ledger);
        const current = await read(model(deferred + rule));
        expect(closureItem(current, cancelLine, cancel, 'admission')).toMatchObject({ status: 'open' });
        const reopened = (await ledgerRows(base, '--asked', ledger)).find(afterLineCancellation);
        expect(reopened?.deferredBy).toBeUndefined();
        expect(reopened).toMatchObject({
            annotation: 'new',
            reopenedBy: [
                'Condition comes from rule Sales.WaiverRequiresInvoice (Only orders with an invoice can be waived), added in this change for another question. If no requester answer asked for Sales.WaiverRequiresInvoice, revisit Sales.WaiverRequiresInvoice; otherwise ask the remaining condition.',
            ],
        });
        const revisited = (await ledgerRows(base, '--asked', ledger, '--revisit')).filter(afterLineCancellation);
        expect(revisited.find(({ identity }) => identity === reopened?.identity)).toEqual(reopened);
        expect(revisited.filter(({ identity }) => identity === reopened?.identity)).toHaveLength(1);
    });
});

test('Y1q waiver rules that partly answer the waiver question are not flagged', async () => {
    await withQuestionsModel(async (read, args) => {
        await read(waiverReplay(''));
        commitBaseline(args[1]);
        const base = [...args, '--base', 'HEAD'];
        await read(waiverReplay(paidWaiver('i is Paid')));
        const sheet = JSON.parse((await runAsk(base, '--json')).out[0]!);
        const hint = sheet.developer.immediateHints.find(payThenWaive);
        expect(hint?.text).toContain('Rule Sales.PaidInvoiceCanBeWaived');
        expect(hint?.text).not.toContain('another question');
        await read(waiverReplay(paidWaiver('i is Paid && !o.invoiceWaived')));
        const row = (await ledgerRows(base)).find(payThenWaive);
        expect(row?.text).toContain('invoice waived');
        expect(row).not.toHaveProperty('reopenedBy');
    });
});

test('base sheet audits rules that close an order, using only exact ledger identities', async () => {
    const whole = paidWaiver('i is Paid | Refunded');
    const partial = paidWaiver('i is Paid && !o.invoiceWaived');
    await withQuestionsModel(async (read, args) => {
        await read(waiverReplay(partial));
        commitBaseline(args[1]);
        const base = [...args, '--base', 'HEAD'];
        const ledger = join(args[1], 'asked.json');
        const report = await read(waiverReplay(partial));
        const id = closureItem(report, pay, waive, 'admission').id;
        // Replay the exact residual as a row recorded in this base scope.
        const residual = (await ledgerRows(args)).find(payThenWaive);
        expect(residual).toBeDefined();
        await ledgerRows(base, '--record', ledger);
        await replayLedger(ledger, ledger, [residual!]);
        await read(waiverReplay(whole));
        const json = JSON.parse((await runAsk(base, '--json')).out[0]!);
        await expectReportSchema(json);
        const declaration = 'rule Sales.PaidInvoiceCanBeWaived (Accept a waiver after payment)';
        expect(json.developer.closedByDeclaration).toContainEqual({
            declaration,
            itemIds: expect.arrayContaining([id]),
            text: expect.stringContaining('Closed by rule Sales.PaidInvoiceCanBeWaived (Accept a waiver after payment) — confirm the basis'),
        });
        const annotated = JSON.parse((await runAsk(base, '--json', '--asked', ledger)).out[0]!);
        expect(annotated.developer.closedByDeclaration ?? []).not.toContainEqual(expect.objectContaining({ itemIds: expect.arrayContaining([id]) }));
    });
});

test('base sheet attributes order closures to an emitter role that supplies the missing binding', async () => {
    const bound = billing(WAIVER_STEP);
    const unbound = bound.replace('references orderId: OrderId -> Order from emitter', 'orderId: OrderId');
    await withQuestionsModel(async (read, args) => {
        const previous = await read(unbound);
        commitBaseline(args[1]);
        const current = await read(bound);
        const affected = previous.findingGroups.filter(
            ({ id, status }) => status === 'open' && current.findingGroups.some((item) => item.id === id && item.status === 'answered'),
        );
        expect(affected.length).toBeGreaterThan(0);
        const sheet = JSON.parse((await runAsk([...args, '--base', 'HEAD'], '--json')).out[0]!);
        await expectReportSchema(sheet);
        const declaration = 'Sales.Waived.orderId [absent] → [role for Sales.Order from emitter]';
        expect(sheet.developer.closedByDeclaration.filter((entry: { declaration: string }) => entry.declaration === declaration)).toEqual([
            { declaration, itemIds: expect.arrayContaining(affected.map(({ id }) => id)), text: expect.stringContaining(`Closed by ${declaration}`) },
        ]);
    });
});

test('opting into rule tests after recording a sheet retains the ledger scope', async () => {
    await withQuestionsModel(async (read, args) => {
        await read(billing(''));
        const config = join(args[1], 'domaintrail.jsonc');
        const ledger = join(args[1], 'asked.json');
        await writeFile(config, '{}');
        const initial = await ledgerRows(args, '--record', ledger);
        expect(initial.length).toBeGreaterThan(0);
        await writeFile(config, '{"rules":{"contexts":{"Sales":"tests"}}}');
        const annotated = await ledgerRows(args, '--asked', ledger);
        expect(annotated.map(({ identity }) => identity)).toEqual(initial.map(({ identity }) => identity));
        expect(annotated.every(({ annotation }) => annotation === 'previously recorded, still open')).toBe(true);
        await writeFile(config, '{"rules":{"contexts":{"Sales":"off"}}}');
        expect((await runAsk(args, '--asked', ledger)).code).toBe(3);
    });
});

test('ask warns about other ledger formats and refuses to append to them', async () => {
    await withQuestionsModel(async (read, args) => {
        await read(billing(''));
        const current = join(args[1], 'asked.json');
        const recorded = await ledgerRows(args, '--record', current);
        expect(recorded.length).toBeGreaterThan(0);
        const ledger = JSON.parse(await readFile(current, 'utf8'));
        const [sources, respectGitignore] = JSON.parse(ledger.scope.selection);
        const legacy = {
            ...ledger,
            format: 'dt-asked/1',
            scope: { ...ledger.scope, selection: JSON.stringify([sources, respectGitignore, 'questions', false, []]) },
        };
        for (const fixture of [legacy, { format: 'dt-asked/999', scope: { workspace: ledger.scope.root }, questions: [] }]) {
            const file = join(args[1], fixture.format.replace('/', '-') + '.json');
            const saved = JSON.stringify(fixture);
            await writeFile(file, saved);
            const result = await runAsk(args, '--asked', file, '--json');
            expect(result.code).toBe(0);
            expect(result.err).toEqual([
                `Warning: ledger ${file} uses format ${fixture.format}; this dt reads dt-asked/2 — ignoring it, every row is treated as new`,
            ]);
            const sheet = JSON.parse(result.out[0]!);
            await expectReportSchema(sheet);
            const rows = sheet.rows as LedgerRow[];
            expect(rows.map(({ identity }) => identity)).toEqual(recorded.map(({ identity }) => identity));
            expect(rows.every(({ annotation }) => annotation === 'new')).toBe(true);

            for (const flags of [
                ['--record', file],
                ['--asked', file, '--record', file],
            ]) {
                const rejected = await runAsk(args, ...flags);
                expect(rejected).toMatchObject({ code: 3, out: [] });
                expect(rejected.err.join('\n')).toContain(
                    `uses format ${fixture.format}; this dt records dt-asked/2. Delete the file or record into a new file.`,
                );
                expect(await readFile(file, 'utf8')).toBe(saved);
            }
        }
        const file = join(args[1], 'dt-asked-1.json');
        for (const [invalid, reason] of [
            [{ ...legacy, digest: 'bad' }, 'ledger digest'],
            [{ ...legacy, scope: { ...legacy.scope, base: 'other' } }, 'scope differs'],
        ] as const) {
            await writeFile(file, JSON.stringify(invalid));
            const result = await runAsk(args, '--asked', file);
            expect(result).toMatchObject({ code: 3, out: [] });
            expect(result.err.join('\n')).toContain(reason);
            expect(result.err.join('\n')).not.toContain('ignoring it');
        }
    });
});

test('the asked ledger keeps base review rows and binds to the resolved base, model root and config path', async () => {
    await withQuestionsModel(async (read, args) => {
        await read(billing(WAIVER_STEP).replace('changes invoiceWaived = true emits', 'changes invoiceWaived = false emits'));
        const { git } = commitBaseline(args[1]);
        const sha = git('rev-parse', 'HEAD');
        const current = billing(WAIVER_STEP);
        await read(current);
        const file = join(args[1], 'asked.json');
        const against = [...args, '--base', 'HEAD'];
        const plain = await ledgerRows(against);
        await rejects(readFile(file, 'utf8'), /ENOENT/);
        const recorded = await ledgerRows(against, '--record', file);
        expect(recorded).toEqual(plain);
        const review = recorded.find(({ identity }) => identity.includes('|review|'));
        expect(review?.text).toContain('Is that intended?');
        const later = await ledgerRows([...args, '--base', sha], '--asked', file, '--record', file);
        expect(later).toContainEqual({ ...review!, annotation: 'previously recorded, still open' });
        const saved = await readFile(file, 'utf8');
        const ledger = JSON.parse(saved);
        expect(ledger.scope.base).toBe(sha);
        expect(ledger.scope.root).toBe(await realpath(args[1]));
        expect(ledger.sheets.map(({ seq }: { seq: number }) => seq)).toEqual([1, 2]);
        expect(ledger.sheets[0].rows).toEqual(
            recorded.map(({ identity, text, covers }) => (covers ? { identity, text, tier: 'preview', covers } : { identity, text, tier: 'exact' })),
        );

        expect(ledger.scope).toMatchObject({ config: null, localConfig: null });
        await writeFile(file + '.lock', '');
        const conflict = await runAsk(against, '--record', file);
        expect(conflict).toMatchObject({ code: 3, out: [] });
        expect(conflict.err.join('\n')).toContain(file + '.lock');
        expect(conflict.err.join('\n')).toContain('Check its age and the recorded PID');
        expect(await readFile(file, 'utf8')).toBe(saved);
        await rm(file + '.lock');

        const project = join(args[1], 'domaintrail.jsonc');
        const localConfig = join(args[1], 'domaintrail.local.jsonc');
        const scopedLedger = join(args[1], 'scoped-asked.json');
        await writeFile(project, '{}');
        await ledgerRows(args, '--record', scopedLedger);
        await writeFile(project, '{"language":1}');
        const changedLanguage = await ledgerRows(args, '--asked', scopedLedger);
        expect(changedLanguage.length).toBeGreaterThan(0);
        expect(changedLanguage.every(({ annotation }) => annotation === 'previously recorded, still open')).toBe(true);
        await writeFile(localConfig, '{}');
        expect(await runAsk(args, '--asked', scopedLedger)).toMatchObject({ code: 3, out: [] });
        await writeFile(localConfig, '{"sources":["model.dt"]}');
        await ledgerRows(args, '--record', scopedLedger + '.local');
        await writeFile(localConfig, '{"sources":["*.dt"]}');
        expect(await runAsk(args, '--asked', scopedLedger + '.local')).toMatchObject({ code: 3, out: [] });
        await rm(project);
        await rm(localConfig);

        const config = join(args[1], 'other.jsonc');
        await writeFile(config, '{}');
        const otherRoot = await mkdtemp(join(tmpdir(), 'dt-ledger-other-'));
        try {
            await writeFile(join(otherRoot, 'model.dt'), current);
            const local = join(otherRoot, 'local-asked.json');
            expect((await run('-r', otherRoot, 'ask', '--record', local)).code).toBe(0);
            const rejected = [
                [args, file, 'scope differs'],
                [['--config', config, ...against], file, 'scope differs'],
                [args, local, 'scope differs'],
            ] as const;
            for (const [check, path, reason] of rejected) {
                const result = await runAsk([...check], '--asked', path, '--record', path);
                expect(result).toMatchObject({ code: 3, out: [] });
                expect(result.err.join('\n')).toContain(reason);
            }
        } finally {
            await rm(otherRoot, { recursive: true, force: true });
        }
        for (const contents of ['{', JSON.stringify({ ...ledger, digest: 'bad' }), JSON.stringify({ ...ledger, format: null })]) {
            await writeFile(file, contents);
            for (const flag of ['--asked', '--record']) {
                expect(await runAsk(against, flag, file)).toMatchObject({ code: 3, out: [] });
                expect(await readFile(file, 'utf8')).toBe(contents);
            }
        }
    });
});

test('N3 requires the same commit-time relation and preserves a skipped event with a subscriber', async () => {
    await withQuestionsModel(async (read, args) => {
        const rule = (name: string, body: string) => `rule ${name} "${name}" { for o: Order, s: Shipment by order ${body} }`;
        const quiescent = rule('AfterDispatch', 'settled (!(s is Dispatched) || s.units == o.units)');
        const decoy = rule('Nonempty', 'never (s is Dispatched && s.units == 0)');
        const allow =
            rule('DispatchAfterLineChange', 'allow s.dispatch while o.lines.length > 0') +
            rule('LineChangeAfterDispatch', 'allow o.cancelLine while s is Dispatched');
        const exact = rule('MatchAtCommit', 'never (shipment is Dispatched && !(shipment.units == order.units))').replace(
            'for o: Order, s: Shipment by order',
            'for order: Order, shipment: Shipment by order',
        );
        const itemFor = async (rules: string) => closureItem(await read(quantities(shipping(rules))), lineOrder, dispatchShipment, 'outcome');
        const item = await itemFor(quiescent);
        expect(item.status).toBe('open');
        const result = results(item)[0];
        expect(result?.answer).toMatchObject({ decision: 'required', basis: 'stated', unknownTerms: ['s.units == o.units'] });
        expect(result?.testCredit).toBe('bothSucceed');
        const commitTime = result?.obligations?.find(({ kind }) => kind === 'commitTime');
        expect(commitTime?.closable).toBe(true);
        expect(commitTime?.dischargedBy).toBeUndefined();
        const nearSource = quantities(shipping(quiescent + decoy + allow));
        const nearReport = await read(nearSource);
        const nearItem = closureItem(nearReport, lineOrder, dispatchShipment, 'outcome');
        const near = results(nearItem)[0]?.obligations?.find(({ kind }) => kind === 'commitTime');
        expect(nearItem.status).toBe('open');
        expect(near?.nearMisses).toEqual([expect.objectContaining({ id: 'Shipping.Nonempty' })]);
        expect(near?.dischargedBy).toBeUndefined();
        expect(
            nearReport.findingGroups
                .filter(({ topic, evidence }) => topic === nearItem.topic && evidence.some(({ result }) => !result?.answer))
                .map(({ first, second, question }) => ({ first, second, question })),
        ).toEqual([]);
        const compact = (await run('-r', args[1], 'show', nearItem.topic)).out.join('\n');
        expect(compact).toMatch(/admission answered · accepted/);
        expect(compact).toMatch(/outcome open · required[^\n]+unknown: s\.units == o\.units/);
        expect(compact).toMatch(/commitTime · open[^\n]+near miss Shipping\.Nonempty · does not discharge commitTime/);
        const checkOpen = async (...flags: string[]) => {
            const result = await runDecisions(...args, '--only-open', ...flags);
            const filtered = JSON.parse(result.out[0]!);
            await expectReportSchema(filtered);
            expect(filtered.open).toContainEqual(expect.objectContaining({ topic: nearItem.topic, lines: expect.any(Number) }));
            expect(filtered.lines).toContainEqual({ topic: nearItem.topic, itemId: nearItem.id, obligation: near });
        };
        await checkOpen();
        const exactItem = await itemFor(quiescent + exact);
        const exactResult = results(exactItem)[0];
        expect(exactItem.status).toBe('answered');
        expect(exactResult?.obligations?.find(({ kind }) => kind === 'commitTime')?.dischargedBy?.id).toBe('Shipping.MatchAtCommit');
        expect(exactResult?.obligations?.find(({ kind }) => kind === 'skippedEffect')?.dischargedBy?.id).toBe('Shipping.AfterDispatch');

        const subscribed = quantities(shipping(quiescent + exact + rule('FinalState', 'settled (s is Dispatched)')))
            .replace(
                '  error Missing {}',
                `
            error Missing {}
            event Released { references orderId: OrderId -> Order from emitter }
            policy OnRelease when Released -> Order.cancel by id
        `,
            )
            .replace('Requested -> Requested changes units = count', 'Requested -> Requested changes units = count emits Released');
        const report = await read(subscribed);
        const subscribedItem = closureItem(report, lineOrder, dispatchShipment, 'outcome');
        const obligation = results(subscribedItem)[0]?.obligations?.find(({ kind }) => kind === 'skippedEffect');
        expect(obligation).toMatchObject({ closable: false, subject: { events: ['Shipping.Released'] } });
        expect(obligation?.dischargedBy).toBeUndefined();
        expect(subscribedItem.status).toBe('answered');
        expect(report.categories.reported.filter((row) => row.kind === 'lines').find(({ topic }) => topic === subscribedItem.topic)?.unknownTerms).toContain(
            's.units == o.units',
        );
        expect(report.categories.answered).toBe(report.findingGroups.filter(({ status }) => status === 'answered').length);
        expect(report.categories.stated).toBeGreaterThan(0);
        const totals = report.topicResults.find(({ topic }) => topic === subscribedItem.topic)!;
        const shown = await run('-r', args[1], 'show', subscribedItem.topic, '--json');
        expect(shown.code).toBe(0);
        const shownReport: ClosureReport = JSON.parse(shown.out[0]!);
        await expectReportSchema(shownReport);
        expect(shownReport.topicResults).toEqual([totals]);
        expect(report.categories.open.find(({ topic }) => topic === subscribedItem.topic)?.items ?? 0).toBe(totals.openItems);
        const reportedCompact = (await run('-r', args[1], 'show', subscribedItem.topic)).out.join('\n');
        expect(reportedCompact).toMatch(/outcome reported · required[^\n]+unknown: s\.units == o\.units/);

        commitBaseline(args[1]);
        await writeFile(join(args[1], 'model.dt'), nearSource);
        await checkOpen('--base', 'HEAD');

        await writeFile(join(args[1], 'domaintrail.jsonc'), '{"rules":{"contexts":{"Shipping":{"level":"questions","open":"fail"}}}}');
        await writeFile(join(args[1], 'model.dt'), quantities(shipping(quiescent)));
        const check = await runDecisions(...args);
        const { categories }: ClosureReport = JSON.parse(check.out[0]!);
        expect(check.code).toBe(1);
        expect(categories.open.some(({ lines }) => lines > 0)).toBe(true);
        expect(categories.failing).toBe(categories.open.reduce((sum, { items }) => sum + items, 0));
    });
});

test.each(['!o.waived || s.units == o.units', 's.units == o.units || !o.waived'])('N5 leaves the outcome open with settled (%s)', async (body) => {
    await withQuestionsModel(async (read) => {
        const model = quantities(shipping(`rule Decides "Waived lines" { for o: Order, s: Shipment by order settled (${body}) }`))
            .replace('    units: Int', '    waived: Bool\n    units: Int')
            .replace('lines = [1, 2], units = 2', 'lines = [1, 2], units = 2, waived = false')
            .replace('    command cancel()', '    command waive(flag: Bool) Placed -> Placed changes waived = flag\n    command cancel()');
        const report = await read(model);
        for (const [first, second] of [
            [lineOrder, dispatchShipment],
            [dispatchShipment, lineOrder],
        ]) {
            const item = closureItem(report, first, second, 'outcome');
            const result = results(item)[0];
            expect(item.status).toBe('open');
            expect(result?.testCredit).toBe('none');
            expect(result?.answer?.source).not.toBe('rule');
            expect(
                result?.relatedRules
                    ?.filter(({ kind }) => kind === 'unknownTerm')
                    .map(({ term }) => term)
                    .sort(),
            ).toEqual(['o.waived', 's.units == o.units']);
        }
    });
});

test('N4 requires a bindable restore target and a settled equality on the written field', async () => {
    await withQuestionsModel(async (read, args) => {
        const model = shipping('')
            .replace(
                'event OrderCancelled',
                `
            event Shipped { references orderId: OrderId -> Order from emitter }
            id CreditLineId: UUID
            aggregate CreditLine {
                id: CreditLineId
                references order: OrderId -> Order unique
                used: Int
                state Active
                create command open(id: CreditLineId, order: OrderId) -> Active changes id = id, order = order, used = 10
                command restore(amount: Int) Active -> Active changes used = before.used - amount
            }
            policy RestoreOnDispatch when Shipped -> CreditLine.restore by order
            policy RestoreOnCancel when OrderCancelled -> CreditLine.restore by order
            event OrderCancelled`,
            )
            .replace('changes lines = [1]', 'changes lines = [1] emits Shipped');
        const itemFor = (report: ClosureReport) => closureItem(report, 'Shipping.Order:cancel', dispatchShipment, 'outcome');
        const repeated = (item: ClosureItem) => results(item)[0]?.obligations?.find(({ kind }) => kind === 'repeatedEffect');
        const unbound = model
            .replace('references order: OrderId -> Order unique\n                used: Int', 'order: OrderId\n                used: Int')
            .replaceAll('-> CreditLine.restore by order', '-> CreditLine.restore by application');
        const differing = model
            .replace('                used: Int', '                references alternate: OrderId -> Order unique\n                used: Int')
            .replace(
                'order: OrderId) -> Active changes id = id, order = order',
                'order: OrderId, alternate: OrderId) -> Active changes id = id, order = order, alternate = alternate',
            )
            .replace('when Shipped -> CreditLine.restore by order', 'when Shipped -> CreditLine.restore by alternate');
        const ledger = join(args[1], 'asked.json');
        await read(model);
        const rows = await ledgerRows(args, '--record', ledger);
        const repeatedDelivery = (entries: LedgerRow[]) =>
            entries.find(
                ({ identity }) =>
                    identity.includes('|repeatedEffect|') && decodeURIComponent(identity).includes('"Shipping.Order:cancel","Shipping.Shipment:dispatch"'),
            );
        const original = repeatedDelivery(rows);
        expect(decodeURIComponent(original!.identity)).toContain('"Shipping.RestoreOnCancel","Shipping.OrderCancelled","Shipping.CreditLine:restore"');
        expect(decodeURIComponent(original!.identity)).toContain('"Shipping.RestoreOnDispatch","Shipping.Shipped","Shipping.CreditLine:restore"');
        const withTarget = (field: string) => `${model}
context Shipping {
  undecided RestoreTwice {
    between Order.cancel -> Shipment.dispatch
    about repeatedEffect target CreditLine.${field}
    said "No decision." on 2026-12-03
  }
}
`;
        await read(withTarget('used'));
        expect(repeatedDelivery(await ledgerRows(args))).toMatchObject({ identity: original!.identity, deferredBy: { name: 'RestoreTwice' } });
        await read(withTarget('id'));
        expect(repeatedDelivery(await ledgerRows(args))?.deferredBy).toBeUndefined();
        await read(differing);
        const rerouted = repeatedDelivery(await ledgerRows(args, '--asked', ledger));
        expect(rerouted?.annotation).toBe('new');
        expect(decodeURIComponent(rerouted!.identity)).toContain('"Shipping.Order","alternate"');
        for (const source of [unbound, differing]) {
            const report = await read(source);
            const item = itemFor(report);
            expect(repeated(item)).toMatchObject({ closable: false, subject: { aggregate: 'Shipping.CreditLine', fields: ['used'] } });
            expect(report.categories.reported).toContainEqual(expect.objectContaining({ topic: item.topic, lines: expect.any(Number) }));
        }

        const rule = (relation: string) =>
            model.replace(
                '  error Missing {}',
                `
            error Missing {}
            rule CreditAfterCancel "Restore credit" {
                for o: Order, c: CreditLine by order
                settled (!(o is Cancelled) || ${relation})
            }
        `,
            );
        const decoy = repeated(itemFor(await read(rule('c.used >= 0'))));
        expect(decoy).toMatchObject({ closable: true, nearMisses: [{ id: 'Shipping.CreditAfterCancel' }] });
        expect(decoy?.dischargedBy).toBeUndefined();
        expect(repeated(itemFor(await read(rule('c.used == 0'))))?.dischargedBy?.id).toBe('Shipping.CreditAfterCancel');
        await reviewModel(rule('c.used >= 0'), rule('c.used == 0'), (_report, review, [show]) => {
            expect(review.changes).toContainEqual(
                expect.objectContaining({
                    kind: 'obligation',
                    change: 'changed',
                    before: expect.objectContaining({ kind: 'repeatedEffect', closable: true }),
                    after: expect.objectContaining({ dischargedBy: expect.objectContaining({ id: 'Shipping.CreditAfterCancel' }) }),
                }),
            );
            expect(show).toContain('open → Shipping.CreditAfterCancel#settled');
        });
        await reviewModel(unbound, model, (_report, review) => {
            expect(review.changes).toContainEqual(
                expect.objectContaining({
                    kind: 'obligation',
                    change: 'changed',
                    before: expect.objectContaining({ kind: 'repeatedEffect', closable: false }),
                    after: expect.objectContaining({ kind: 'repeatedEffect', closable: true }),
                }),
            );
        });

        const tautology = itemFor(await read(rule('c.used == c.used + 0')));
        expect(tautology.status).toBe('open');
        expect(repeated(tautology)).toMatchObject({ closable: true, subject: { fields: ['used'] } });
        expect(repeated(tautology)?.dischargedBy).toBeUndefined();

        const otherField = rule('c.touched == true')
            .replace('                used: Int', '                used: Int\n                touched: Bool')
            .replace('used = 10', 'used = 10, touched = false')
            .replace('used = before.used - amount', 'used = before.used - amount, touched = true');
        const multiWrite = itemFor(await read(otherField));
        expect(multiWrite.status).toBe('open');
        expect(repeated(multiWrite)).toMatchObject({ closable: true, subject: { fields: ['used', 'touched'] } });
        expect(repeated(multiWrite)?.dischargedBy).toBeUndefined();
    });
});

const shipmentRule = (name: string, clause: string) => `rule ${name} "${name}" { for o: Order, s: Shipment by order ${clause} }`;

test.each([
    ['s.units == o.units', 's is Dispatched && s.units != o.units', ['s.units == o.units']],
    ['s.units == o.units', 's.units != o.units', ['s.units == o.units']],
    ['s.units == o.units || s.units == 0', 's is Dispatched && s.units != o.units && s.units != 0', ['s.units == o.units', 's.units == 0']],
] as const)('commit time stays open for %s when never requires %s and VIP status', async (relation, violation, terms) => {
    await withQuestionsModel(async (read) => {
        const model = quantities(
            shipping(shipmentRule('AfterDispatch', `settled (!(s is Dispatched) || ${relation})`) + shipmentRule('VipOnly', `never (${violation} && o.vip)`)),
        )
            .replace('    units: Int', '    vip: Bool\n    units: Int')
            .replace('lines = [1, 2], units = 2', 'lines = [1, 2], units = 2, vip = false');
        const item = closureItem(await read(model), lineOrder, dispatchShipment, 'outcome');
        expect(item.status).toBe('open');
        const result = results(item)[0];
        expect(result?.answer?.unknownTerms).toEqual([...terms]);
        const obligations = result?.obligations?.filter(({ kind }) => kind === 'commitTime') ?? [];
        expect(obligations).toHaveLength(terms.length);
        for (const obligation of obligations) {
            expect(obligation).toMatchObject({ closable: true, nearMisses: [{ id: 'Shipping.VipOnly' }] });
            expect(obligation.dischargedBy).toBeUndefined();
        }
    });
});

test.each([
    ['&&', undefined],
    ['||', 'Shipping.AtCommit'],
] as const)('commit time checks whether forbidding simultaneous violations covers settled terms joined by %s', async (operator, discharge) => {
    await withQuestionsModel(async (read) => {
        const settled = shipmentRule('AfterDispatch', `settled (!(s is Dispatched) || (s.units == o.units ${operator} s.units == 0))`);
        const never = shipmentRule('AtCommit', 'never (s is Dispatched && s.units != o.units && s.units != 0)');
        const item = closureItem(await read(quantities(shipping(settled + never))), lineOrder, dispatchShipment, 'outcome');
        const obligations = results(item)[0]?.obligations?.filter(({ kind }) => kind === 'commitTime') ?? [];
        expect(obligations).toHaveLength(2);
        for (const obligation of obligations) expect(obligation.dischargedBy?.id).toBe(discharge);
    });
});

test('a comparison against the same field cannot settle a skipped write', async () => {
    await withQuestionsModel(async (read) => {
        const settled = shipmentRule('SettledUnits', 'settled (!(s is Dispatched) || s.units == s.units * 1)');
        const never = shipmentRule('CommitUnits', 'never (s is Dispatched && s.units != s.units * 1)');
        const report = await read(quantities(shipping(settled + never)));
        for (const [first, second] of [
            [lineOrder, dispatchShipment],
            [dispatchShipment, lineOrder],
        ]) {
            const item = closureItem(report, first, second, 'outcome');
            expect(item.status).toBe('open');
            const skipped = results(item)[0]?.obligations?.find(({ kind }) => kind === 'skippedEffect');
            expect(skipped).toMatchObject({ closable: true, subject: { fields: ['units'] } });
            expect(skipped?.dischargedBy).toBeUndefined();
        }
    });
});

test.each(['!o.invoiceWaived || !(i is Refunded)', 'o.invoiceWaived || !i.touched'])(
    'a skipped emission without a subscriber adds no obligation with settled (%s)',
    async (body) => {
        await withQuestionsModel(async (read) => {
            const model = billing(
                `rule U "Invoice settlement" { for o: Order, i: Invoice by order settled (${body}) }`,
                '',
                'create command archive(id: InvoiceId, order: OrderId) -> Refunded changes id = id, order = order, touched = false',
            )
                .replace('aggregate Invoice "請求書" {', 'event InvoiceTouched {}\n  aggregate Invoice "請求書" {\n    touched: Bool')
                .replace('changes id = id, order = order\n', 'changes id = id, order = order, touched = false\n')
                .replace('command void() Issued -> Voided', 'command void() Issued -> Issued emits InvoiceTouched');
            const item = closureItem(await read(model), waive, pay, 'outcome');
            expect(item.status).toBe('answered');
            expect(results(item)[0]?.answer?.basis).toBe('evaluated');
            expect(results(item)[0]?.obligations).toBeUndefined();
        });
    },
);

test.each([true, false])('admission preserves equal-value obligations with the step clause first = %s', async (stepFirst) => {
    await withQuestionsModel(async (read) => {
        const conditional = shipmentRule('Hold', 'never (s.hold && o is Placed)');
        const step = shipmentRule('ChangeLines', 'never (s is Dispatched && o.lines changes)');
        const model = shipping(stepFirst ? step + conditional : conditional + step)
            .replace('references order: OrderId -> Order unique\n    lines', 'references order: OrderId -> Order unique\n    hold: Bool\n    lines')
            .replace('order = order, lines = []', 'order = order, lines = [], hold = false')
            .replace('dispatch() Requested -> Dispatched changes lines = [1]', 'dispatch(h: Bool) Requested -> Dispatched changes lines = [1], hold = h');
        const report = await read(model);
        const item = closureItem(report, dispatchShipment, lineOrder, 'outcome');
        expect(item.status).toBe('open');
        expect(results(item)[0]?.obligations).toContainEqual(
            expect.objectContaining({
                kind: 'equalValue',
                closable: true,
                subject: expect.objectContaining({ fields: ['lines'], events: ['Shipping.LineCancelled'] }),
            }),
        );
    });
});

test.each([true, false])('outcome keeps commit-time obligations from both settled rules with agreement first = %s', async (agreementFirst) => {
    await withQuestionsModel(async (read) => {
        const agreement = shipmentRule('Agreement', 'settled (!(s is Dispatched) || s.units == o.units)');
        const zero = shipmentRule('Zero', 'settled (!(s is Dispatched) || s.units == 0)');
        const report = await read(quantities(shipping(agreementFirst ? agreement + zero : zero + agreement)));
        const item = closureItem(report, lineOrder, dispatchShipment, 'outcome');
        expect(item.status).toBe('open');
        const obligations = results(item)[0]?.obligations?.filter(({ kind }) => kind === 'commitTime') ?? [];
        expect(obligations.map(({ detail }) => detail).sort()).toEqual([
            'When dispatch commits before the follow-up steps run, what must hold for s.units == 0?',
            'When dispatch commits before the follow-up steps run, what must hold for s.units == o.units?',
        ]);
    });
});

test.each([
    ['never (o.invoiceWaived == o.invoiceWaived && i becomes Paid)', 'M043'],
    ['allow i.pay while o.invoiceWaived == o.invoiceWaived', 'M045'],
    ['allow i.pay while o.invoiceWaived != o.invoiceWaived', 'M045'],
    ['allow i.pay while o.units <= o.units', 'M045'],
    ['settled (o.invoiceWaived == o.invoiceWaived || i is Paid)', 'M043'],
] as const)('validation rejects the constant comparison in %s', async (body, code) => {
    await withQuestionsModel(async (_read, args) => {
        const model = billing(`rule R "Payment" { for o: Order, i: Invoice by order ${body} }`)
            .replace('waiveInvoice()', 'waiveInvoice(flag: Bool)')
            .replace('invoiceWaived = true emits', 'invoiceWaived = flag emits')
            .replace('invoiceWaived: Bool', 'invoiceWaived: Bool\n    units: Int')
            .replace('invoiceWaived = false', 'invoiceWaived = false, units = 0');
        await writeFile(join(args[1], 'model.dt'), model);
        const result = await run(...args, '--json');
        expect(result.code).toBe(2);
        expect(JSON.parse(result.out[0]!).diagnostics).toContainEqual(
            expect.objectContaining({ code, severity: 'error', message: expect.stringContaining('always') }),
        );
    });
});

test.each(['!o.waived || s.units == o.units', 's.units == o.units || !o.waived'])(
    'N5 keeps specific obligations open when cancelLine writes waived and settlement is %s',
    async (body) => {
        await withQuestionsModel(async (read) => {
            const model = quantities(shipping(shipmentRule('Decides', `settled (${body})`)))
                .replace('    units: Int', '    waived: Bool\n    units: Int')
                .replace('lines = [1, 2], units = 2', 'lines = [1, 2], units = 2, waived = false')
                .replace(
                    'cancelLine(line: Int) Placed -> Placed changes lines',
                    'cancelLine(line: Int, flag: Bool) Placed -> Placed changes waived = flag, lines',
                );
            const report = await read(model);
            for (const [first, second] of [
                [lineOrder, dispatchShipment],
                [dispatchShipment, lineOrder],
            ]) {
                const item = closureItem(report, first, second, 'outcome');
                expect(item.status).toBe('open');
                const result = results(item)[0];
                expect(result?.answer?.unknownTerms?.sort()).toEqual(['o.waived', 's.units == o.units']);
                expect(
                    result?.obligations
                        ?.filter(({ closable, dischargedBy }) => closable && !dischargedBy)
                        .map(({ kind, subject }) => [kind, subject.fields])
                        .sort(),
                ).toEqual([
                    ['commitTime', ['units']],
                    ['commitTime', ['waived']],
                    ['skippedEffect', ['units']],
                ]);
            }
        });
    },
);

test('an external delivery needs a lost effect and a relevant refusal guard', async () => {
    await withQuestionsModel(async (read) => {
        const external = (rule: string) =>
            shipping(rule).replace(
                'policy RemoveLine when LineCancelled -> Shipment.removeLine',
                `event ExternalReminder { references orderId: OrderId -> Order }
             policy Remind when ExternalReminder -> Shipment.removeLine by order`,
            );
        const effectFree = external(shipmentRule('NoRemoval', 'never (o is Cancelled && s is Requested)'));
        const unrelated = quantities(external(shipmentRule('NoRemoval', 'never (o is Placed && s.hold)')))
            .replace('references order: OrderId -> Order unique\n    units', 'references order: OrderId -> Order unique\n    hold: Bool\n    units')
            .replace('lines = [], units = 0', 'lines = [], units = 0, hold = false');
        for (const model of [
            effectFree,
            effectFree
                .replace('Requested -> Requested\n', 'Requested -> Requested emits Unused\n')
                .replace('event ExternalReminder', 'event Unused {}\n  event ExternalReminder'),
            unrelated,
        ]) {
            const report = await read(model);
            expect(report.externalReactions?.some(({ policy }) => policy === 'Shipping.Remind') ?? false).toBe(false);
        }
        const relevant = await read(unrelated.replace('o is Placed && s.hold', 'o is Placed && s.units > 0'));
        expect(relevant.externalReactions).toContainEqual(
            expect.objectContaining({
                policy: 'Shipping.Remind',
                obligation: expect.objectContaining({ kind: 'lostReaction', subject: expect.objectContaining({ fields: ['units'] }) }),
            }),
        );
    });
});

test('a rule can refuse a modelled delivery in the both-succeeded region', async () => {
    await withQuestionsModel(async (read) => {
        const never = `rule RefuseRemoval "The reaction cannot update the shipment" {
            for o: Order, s: Shipment by order
            never (o is Placed && s.units changes)
        }`;
        const settled = `rule KeepUnits "Keep the units in agreement" {
            for o: Order, s: Shipment by order
            settled (!(s is Dispatched) || s.units == o.units)
        }`;
        const outcome = async (rules: string) => results(closureItem(await read(quantities(shipping(rules))), lineOrder, dispatchShipment, 'outcome'))[0];
        const lost = (result: Awaited<ReturnType<typeof outcome>>) => result?.obligations?.find(({ kind }) => kind === 'lostReaction');
        expect(lost(await outcome(never))).toMatchObject({
            subject: { commands: ['Shipping.Shipment:removeLine'], fields: ['units'] },
            closable: true,
        });
        expect(lost(await outcome(never + settled))?.dischargedBy?.id).toBe('Shipping.KeepUnits');
    });
});

test('a refused external delivery is reported even without a competing command', async () => {
    await withQuestionsModel(async (read, args) => {
        await writeFile(join(args[1], 'domaintrail.jsonc'), '{"rules":{"contexts":{"Shipping":{"level":"questions","open":"fail"}}}}');
        const model = shipping(NO_DISPATCH)
            .replace(
                'policy RemoveLine when LineCancelled -> Shipment.removeLine',
                `
                event ExternalCancellation { references orderId: OrderId -> Order }
                policy CancelExternally when ExternalCancellation -> Order.cancel by id
            `,
            )
            .replace('policy CancelShipment when OrderCancelled -> Shipment.cancel', '');
        const report = await read(model);
        expect(report.externalReactions).toContainEqual(
            expect.objectContaining({
                topic: 'Shipping.ExternalCancellation~Shipping.Order.cancel',
                obligation: expect.objectContaining({ kind: 'lostReaction', subject: expect.objectContaining({ commands: ['Shipping.Order:cancel'] }) }),
            }),
        );
        expect(report.categories.open).toEqual([]);
        expect(report.categories.failing).toBe(0);
        expect(report.categories.reported).toContainEqual({ kind: 'lines', topic: 'Shipping.ExternalCancellation~Shipping.Order.cancel', lines: 1 });
        expect((await run('-r', args[1], 'show', 'Shipping.ExternalCancellation~Shipping.Order.cancel')).out.join('\n')).toContain('lostReaction · reported');
        const file = join(args[1], 'asked.json');
        const recorded = await ledgerRows(args, '--record', file);
        await expectExactObligations(model, recorded);
        const prior = recorded.find(({ identity }) => identity.startsWith('dtq/1|externalLostReaction|'));
        expect(prior).toBeDefined();
        expect(prior!.text).toContain('Placed → Cancelled');
        expect(await ledgerRows(args, '--asked', file)).toContainEqual({ ...prior!, annotation: 'previously recorded, still open' });
        const annotated = (await runAsk(args, '--asked', file)).out.map((line) => line.trimStart()).join('\n');
        expect(annotated).toContain('External follow-up failures identified after rules are written');
        expect(annotated).toContain(prior!.text);
        await expectReportSchema(report);
    });
});

test('base ask finds a changed external delivery even when the legacy obligation wording is identical', async () => {
    await withQuestionsModel(async (read, args) => {
        const source = shipping(NO_DISPATCH)
            .replace(
                'policy RemoveLine when LineCancelled -> Shipment.removeLine',
                `
                event ExternalCancellation {
                    references orderId: OrderId -> Order
                    references alternate: OrderId -> Order
                }
                policy CancelExternally when ExternalCancellation -> Order.cancel by id = orderId
            `,
            )
            .replace('policy CancelShipment when OrderCancelled -> Shipment.cancel', '');
        await read(source);
        commitBaseline(args[1]);
        const against = [...args, '--base', 'HEAD'];
        expect((await ledgerRows(against)).filter(({ identity }) => identity.includes('|externalLostReaction|'))).toEqual([]);
        const changed = source.replace('by id = orderId', 'by id = alternate');
        await read(changed);
        const check: ClosureReport = JSON.parse((await runDecisions(...against)).out[0]!);
        expect(check.externalReactions ?? []).toEqual([]);
        const rows = await ledgerRows(against);
        const external = rows.filter(({ identity }) => identity.includes('|externalLostReaction|'));
        expect(external).toHaveLength(1);
        expect(external[0]?.text).not.toContain('alternate → id');
        const before = new Set((await evaluatedObligations(source)).map(({ identity }) => identity));
        const expected = (await evaluatedObligations(changed))
            .filter(({ identity }) => identity.includes('|externalLostReaction|') && !before.has(identity))
            .map(({ identity, topic }) => ({ identity, topic }));
        expect(external.map(({ identity, topic }) => ({ identity, topic }))).toEqual(expected);
    });
});

test('N9 admits an input-guarded refusal without making the outcome inapplicable', async () => {
    await withQuestionsModel(async (read) => {
        const input = (rules: string) =>
            billing(rules).replace('waiveInvoice()', 'waiveInvoice(flag: Bool)').replace('invoiceWaived = true emits', 'invoiceWaived = flag emits');
        const refused = await read(input(WAIVER_STEP));
        expect(results(closureItem(refused, waive, pay, 'admission'))[0]).toMatchObject({
            answer: { decision: 'refusedWhen', basis: 'stated', unknownTerms: ['o.invoiceWaived'] },
            testCredit: 'conditionalRefusal',
        });
        const outcome = closureItem(refused, waive, pay, 'outcome');
        expect(outcome.status).toBe('open');
        expect(results(outcome)[0]?.answer?.decision).not.toBe('notApplicable');
        const allow = WAIVER_STEP.replace('never (o.invoiceWaived && i becomes Paid)', 'allow i.pay while o.invoiceWaived');
        const conditional = results(closureItem(await read(input(allow)), waive, pay, 'admission'))[0];
        expect(conditional).toMatchObject({ answer: { decision: 'acceptedWhen', basis: 'stated' }, testCredit: 'success' });
        const evaluated = results(closureItem(await read(billing(allow)), waive, pay, 'admission'))[0];
        expect(evaluated).toMatchObject({ answer: { decision: 'accepted', basis: 'evaluated' }, testCredit: 'success' });
    });
});

test('data-guarded refusals leave both outcomes open for missing and unshipped lines', async () => {
    await withQuestionsModel(async (read, args) => {
        const subset = `rule Subset "The shipped lines exist on the order" {
          for o: Order, s: Shipment by order
          never (s is Dispatched && s.lines.some(l => !o.lines.some(x => x == l)))
        }`;
        const equality = `rule ShippedLinesMatchOrder "All surviving lines ship" {
          for o: Order, s: Shipment by order
          never (s is Dispatched && (s.lines.some(l => !o.lines.some(x => x == l))
            || o.lines.some(x => !s.lines.some(l => l == x)) || !s.lines.unique(l => l)))
        }`;
        const unmatched = `
          id ParcelId: UUID
          aggregate Parcel {
            id: ParcelId
            references order: OrderId -> Order unique
            state Ready
            create command register(id: ParcelId, order: OrderId) -> Ready changes id = id, order = order
          }
          rule Unrelated "A cancelled order has no parcel" {
            for o: Order, p: Parcel? by order never (o is Cancelled && p is Ready)
          }`;
        // Order starts with [1, 2], shipment writes [1], cancellation removes 2.
        const model = shipping(subset + equality + unmatched, 'before.lines.filter(l => l != 2)').replace(
            '  policy CancelShipment when OrderCancelled -> Shipment.cancel',
            '',
        );
        const report = await read(model);
        for (const [first, second] of [
            [dispatchShipment, lineOrder],
            [lineOrder, dispatchShipment],
        ]) {
            const admission = results(closureItem(report, first, second, 'admission'))[0];
            expect(admission?.answer?.decision).toBe('refusedWhen');
            expect(closureItem(report, first, second, 'outcome').status).toBe('open');
        }
        expect(report.unmatchedRules.map(({ id }) => id)).toEqual(['Shipping.Unrelated']);
        const listing = (await showTopics(args)).out.join('\n');
        expect(listing).toContain('question open');
    });
});

test('state rules answer only when lasting states, every success and the binding support the refusal', async () => {
    await withQuestionsModel(async (read, args) => {
        const orderCancel = 'Shipping.Order:cancel';
        const closed = shipping(NO_DISPATCH).replace('  policy RemoveLine when LineCancelled -> Shipment.removeLine', '');
        const report = await read(closed);
        expect(report.topicResults).toEqual([expect.objectContaining({ openItems: 0, answeredItems: 4 })]);
        expect((await run(...args)).code).toBe(0);
        expect((await runAsk(args, '--json')).out[0]).toBe('{\n  "items": [],\n  "rows": []\n}');
        expect((await showTopics(args)).out.join('\n')).toContain('0 open, 4 answered.');
        const fanOut = await read(
            closed
                .replace('-> Order unique', '-> Order')
                .replace('when OrderCancelled -> Shipment.cancel', 'when OrderCancelled -> Shipment.cancel by order all'),
        );
        expect(fanOut.unmatchedRules).toEqual([]);
        expect(closureItem(fanOut, orderCancel, dispatchShipment, 'admission').status).toBe('answered');
        expect(results(closureItem(fanOut, orderCancel, dispatchShipment, 'admission'))[0]?.answer?.rule?.id).toBe('Shipping.CancelOrDispatch');
        for (const [model, first, second, reason] of [
            [
                closed.replace('    state Dispatched', '    state Delivered\n    command deliver() Dispatched -> Delivered\n    state Dispatched'),
                dispatchShipment,
                orderCancel,
                'some lasting states',
            ],
            [
                closed.replace('Requested -> Dispatched changes lines = [1]', 'Requested -> Dispatched | Cancelled changes lines = [1]'),
                orderCancel,
                dispatchShipment,
                'some lasting states',
            ],
            [
                closed.replace('when OrderCancelled -> Shipment.cancel', 'when OrderCancelled -> Shipment.cancel by application'),
                orderCancel,
                dispatchShipment,
                'cannot identify',
            ],
            [
                closed
                    .replace(
                        'Order from emitter }\n  aggregate Order',
                        'Order from emitter\n    references replacementFor: OrderId -> Order\n  }\n  aggregate Order',
                    )
                    .replace('when OrderCancelled -> Shipment.cancel', 'when OrderCancelled -> Shipment.cancel by order = replacementFor'),
                orderCancel,
                dispatchShipment,
                'cannot identify',
            ],
        ]) {
            const mutated = await read(model);
            const item = closureItem(mutated, first, second, 'admission');
            expect(item.status).toBe('open');
            expect(results(item)[0]?.openReason).toContain(reason);
        }
    });
});

test('shipping and cancelling leave outcome open when either blocked reaction changes the result', async () => {
    await withQuestionsModel(async (read) => {
        const report = await read(shipping('').replace('  policy RemoveLine when LineCancelled -> Shipment.removeLine', ''));
        const cancel = 'Shipping.Order:cancel';
        for (const [first, second] of [
            [cancel, dispatchShipment],
            [dispatchShipment, cancel],
        ]) {
            const outcome = closureItem(report, first, second, 'outcome');
            expect(outcome.status).toBe('open');
            expect(results(outcome)[0]?.obligations).toContainEqual(
                expect.objectContaining({ kind: 'skippedEffect', detail: expect.stringContaining('cancel cannot run') }),
            );
        }
    });
});

test('N1: direct consume needs an answer even when dispatch is refused', async () => {
    await withQuestionsModel(async (read, args) => {
        const x4 = await readFile(join(import.meta.dir, 'fixtures/questions-x4/model.dt'), 'utf8');
        const rules = NO_DISPATCH.replace('o: Order, s: Shipment by order', 'o: Ordering.PurchaseOrder, s: Shipment by order');
        const model = x4.replace('context Dispatch {', `context Dispatch { ${rules}`);
        const cancel = 'Ordering.PurchaseOrder:cancel';
        const dispatch = 'Dispatch.Shipment:dispatch';
        const consume = 'Stock.Allocation:consume';
        const topic = 'Dispatch.Shipment.dispatch~Ordering.PurchaseOrder.cancel';
        const before = await read(model);
        for (const [first, second] of [
            [dispatch, cancel],
            [cancel, dispatch],
        ]) {
            expect(closureItem(before, first, second, 'admission', topic).status).toBe('answered');
        }
        for (const [first, second] of [
            [consume, cancel],
            [cancel, consume],
        ]) {
            for (const question of ['admission', 'outcome'] as const) {
                expect(closureItem(before, first, second, question, topic)).toMatchObject({ status: 'open', alternative: 'direct' });
            }
        }
        const after = await read(
            model.replace(
                'context Stock {',
                `context Stock {
          rule CancelledOrderNeverConsumes "No consumption for a cancelled order" {
            for o: Ordering.PurchaseOrder, a: Allocation by order
            never (o is Cancelled && a is Consumed)
          }`,
            ),
        );
        for (const [first, second] of [
            [consume, cancel],
            [cancel, consume],
        ]) {
            expect(results(closureItem(after, first, second, 'admission', topic))[0]?.answer?.rule?.id).toBe('Stock.CancelledOrderNeverConsumes');
            expect(results(closureItem(after, first, second, 'outcome', topic))[0]?.answer?.decision).toBe('notApplicable');
        }
        expect(
            after.findingGroups.some(
                (item) => item.first === 'Billing.CreditLine:refuse' && results(item).some((result) => result?.openReason?.includes('CreditRefused')),
            ),
        ).toBe(true);
        const marked = model.replace('command consume()', 'reaction command consume()');
        const pruned = await read(marked);
        await expectReportSchema(pruned);
        const paths = (report: ClosureReport) =>
            report.questions.find(({ topic: current, policy }) => current.id === topic && policy === 'Stock.ReleaseStockOnOrderCancelled')!.findings[0].paths;
        const [rootPath, directPath] = paths(before);
        expect(paths(pruned)).toEqual([rootPath]);
        expect(rootPath).toMatchObject({ initiator: { id: dispatch }, edges: [{ policy: 'Stock.ConsumeStockOnDispatch', target: { id: consume } }] });
        const removed = pruned.prunedPaths.find(({ command, pathId }) => command === consume && pathId === directPath.id)!;
        expect(removed.policies).toEqual(['Stock.ConsumeStockOnDispatch']);
        expect(pruned.categories.reported).toContainEqual({ kind: 'reactionAssumption', command: consume });
        const topicResult = (report: ClosureReport) => report.topicResults.find((result) => result.topic === topic)!;
        expect(topicResult(pruned).rootOrders).toEqual(topicResult(before).rootOrders);
        expect(topicResult(pruned).directAlternatives.open).toBe(topicResult(before).directAlternatives.open - 4);
        for (const report of [before, pruned]) {
            const { open, answered } = report.categories;
            expect(open.reduce((count, row) => count + row.items, 0) + answered).toBe(report.totals.items);
        }
        for (const [first, second, order] of [
            [dispatch, cancel, 'pathFirst'],
            [cancel, dispatch, 'emitterFirst'],
        ] as const) {
            expect(closureItem(pruned, first, second, 'admission', topic).evidence).toContainEqual(expect.objectContaining({ pathId: rootPath.id, order }));
        }
        const { model: typed, sourceModel } = await analyzeDomain([{ path: 'model.dt', text: marked }]);
        const scenarios = ruleObservations(typed!, sourceModel!).get('Dispatch.CancelOrDispatch#never')!;
        expect(scenarios.filter(({ pathId, topic: id, question }) => pathId === rootPath.id && id === topic && question === 'admission')).toMatchObject([
            { order: 'pathFirst', pathPolicies: ['Stock.ConsumeStockOnDispatch'], policy: 'Stock.ReleaseStockOnOrderCancelled' },
            { order: 'emitterFirst', pathPolicies: ['Stock.ConsumeStockOnDispatch'], policy: 'Stock.ReleaseStockOnOrderCancelled' },
        ]);
        const sheet = JSON.parse((await runAsk(args, '--json')).out[0]!);
        await expectReportSchema(sheet);
        expect(sheet.developer.reactionAssumptions.filter((line: string) => line.includes('Stock.Allocation.consume'))).toHaveLength(1);
        expect((await run(...args)).out.join('\n')).toContain('1 reaction command relied on');
        await reviewModel(model, marked, (report, _review, [, ask, check]) => {
            expect(report.reactionChanges?.map(({ command }) => command)).toEqual([consume]);
            expect(check).toContain('1 direct path no longer asked because Stock.Allocation.consume became a reaction command');
            expect(ask).toContain('Closed by reaction command Stock.Allocation:consume — confirm the basis');
        });
        const released = model.replace('command release()', 'reaction command release()');
        await reviewModel(marked, released, (report, _review, [, , check]) => {
            expect(report.reactionChanges?.map(({ command }) => command)).toEqual([consume, 'Stock.Allocation:release']);
            expect(check).toContain('1 direct path asked again because Stock.Allocation.consume is directly startable again');
            expect(check).toMatch(/\d+ direct paths? no longer asked because Stock\.Allocation\.release became a reaction command/);
        });
        await reviewModel(marked, marked, (report, _review, [, ask, check]) => {
            expect(report.reactionChanges).toEqual([]);
            expect(check).not.toContain('reaction assumption');
            expect(ask).not.toContain('Reaction assumption');
        });
    });
}, 30_000);

test('repeated path evidence counts once and leaves the reaction marker unchanged in base review', async () => {
    await withQuestionsModel(async (read, args) => {
        const x4 = await readFile(join(import.meta.dir, 'fixtures/questions-x4/model.dt'), 'utf8');
        const marked = x4.replace('command consume()', 'reaction command consume()');
        const newEmitter = marked.replace('    command cancel()', '    command abort() Placed -> Cancelled emits OrderCancelled\n    command cancel()');
        const extraEvidence = await read(newEmitter);
        expect(extraEvidence.prunedPaths.filter(({ command }) => command === 'Stock.Allocation:consume').length).toBeGreaterThan(1);
        expect((await run(...args)).out.join('\n')).toContain('1 direct path excluded');
        await reviewModel(marked, newEmitter, (report) => expect(report.reactionChanges).toEqual([]));
    });
});

test('N1: a two-edge trace preserves policy order in generated scenarios', async () => {
    const x4 = await readFile(join(import.meta.dir, 'fixtures/questions-x4/model.dt'), 'utf8');
    const model = x4
        .replace(
            'context Dispatch {',
            `context Dispatch { ${NO_DISPATCH.replace('o: Order, s: Shipment by order', 'o: Ordering.PurchaseOrder, s: Shipment by order')}`,
        )
        .replace(
            '    command removeLine() Requested',
            '    reaction command confirmDispatch() Dispatched -> Dispatched emits DispatchConfirmed\n    command removeLine() Requested',
        )
        .replace(
            '  policy RequestShipmentForInvoicedOrder',
            `  event DispatchConfirmed {
    references order: Ordering.OrderId -> Ordering.PurchaseOrder from emitter
  }
  policy ConfirmDispatch when ShipmentDispatched -> Shipment.confirmDispatch
  policy RequestShipmentForInvoicedOrder`,
        )
        .replace('StockOnDispatch when Dispatch.ShipmentDispatched', 'StockOnDispatch when Dispatch.DispatchConfirmed')
        .replace('command consume()', 'reaction command consume()');
    const { model: typed, sourceModel, diagnostics } = await analyzeDomain([{ path: 'model.dt', text: model }]);
    expect(diagnostics.filter(({ severity }) => severity === 'error')).toEqual([]);
    const scenarios = ruleObservations(typed!, sourceModel!).get('Dispatch.CancelOrDispatch#never')!;
    const orders = scenarios.filter(
        ({ topic, question, policy }) =>
            topic === 'Dispatch.Shipment.dispatch~Ordering.PurchaseOrder.cancel' && question === 'admission' && policy === 'Stock.ReleaseStockOnOrderCancelled',
    );
    expect(orders.map(({ order, pathPolicies }) => ({ order, pathPolicies }))).toEqual([
        { order: 'pathFirst', pathPolicies: ['Dispatch.ConfirmDispatch', 'Stock.ConsumeStockOnDispatch'] },
        { order: 'emitterFirst', pathPolicies: ['Dispatch.ConfirmDispatch', 'Stock.ConsumeStockOnDispatch'] },
    ]);
});

test('N6: a step rule keeps the reverse root order when direct release is pruned', async () => {
    await withQuestionsModel(async (read) => {
        const x4 = await readFile(join(import.meta.dir, 'fixtures/questions-x4/model.dt'), 'utf8');
        const rule = `rule DispatchedCannotCancel "A dispatched order cannot be cancelled" {
            for o: Ordering.PurchaseOrder, s: Shipment by order
            never (s is Dispatched && o becomes Cancelled)
        }`;
        const model = x4.replace('context Dispatch {', `context Dispatch { ${rule}`);
        const topic = 'Dispatch.Shipment.dispatch~Ordering.PurchaseOrder.cancel';
        const cancel = 'Ordering.PurchaseOrder:cancel';
        const dispatch = 'Dispatch.Shipment:dispatch';
        const release = 'Stock.Allocation:release';
        const before = await read(model);
        expect(closureItem(before, dispatch, release, 'admission', topic)).toMatchObject({ status: 'open', alternative: 'direct' });
        const marked = model.replace('command release()', 'reaction command release()');
        const after = await read(marked);
        expect(closureItem(after, cancel, dispatch, 'admission', topic).status).toBe('open');
        expect(after.findingGroups.some(({ topic: id, second }) => id === topic && second === release)).toBe(false);
        const { findings } = after.questions.find(({ topic: current, policy }) => current.id === topic && policy === 'Stock.ConsumeStockOnDispatch')!;
        expect(findings[0].paths).toMatchObject([
            { initiator: { id: cancel }, edges: [{ policy: 'Stock.ReleaseStockOnOrderCancelled', target: { id: release } }] },
        ]);
        const [finding] = findings;
        const [path] = finding.paths;
        const policies = ['Stock.ReleaseStockOnOrderCancelled'];
        const direct = before.questions
            .find(({ policy, topic: current }) => policy === 'Stock.ConsumeStockOnDispatch' && current.id === topic)!
            .findings[0].paths.find(({ initiator }) => initiator.id === release)!;
        expect(finding.prunedPaths).toContainEqual({ findingId: finding.id, pathId: direct.id, command: release, policies });
        expect(after.categories.reported).toContainEqual({ kind: 'reactionAssumption', command: release });
        expect(after.reactionAssumptions).toContainEqual({
            command: release,
            policies,
            paths: expect.arrayContaining([{ findingId: finding.id, pathId: direct.id }]),
        });
        const { model: typed, sourceModel } = await analyzeDomain([{ path: 'model.dt', text: marked }]);
        const items = ruleObservations(typed!, sourceModel!).get('Dispatch.DispatchedCannotCancel#never')!;
        expect(items.filter(({ findingId, pathId, question }) => findingId === finding.id && pathId === path.id && question === 'admission')).toMatchObject([
            { order: 'emitterFirst', pathPolicies: policies },
        ]);
        expect(closureItem(after, dispatch, cancel, 'admission', topic).evidence).toContainEqual(
            expect.objectContaining({ pathId: path.id, order: 'emitterFirst' }),
        );
        expect(closureItem(after, cancel, dispatch, 'admission', topic).evidence).toContainEqual(
            expect.objectContaining({ pathId: path.id, order: 'pathFirst' }),
        );
    });
});

test('a reaction emitter retains static answers and reports the missing scenario delivery', async () => {
    await withQuestionsModel(async (read, args) => {
        const model = shipping(NO_DISPATCH)
            .replace('    command cancel() Placed', '    reaction command cancel() Placed')
            .replace(
                '  policy CancelShipment when',
                '  event CancellationRequested { references orderId: OrderId -> Order }\n  policy CancelOrder when CancellationRequested -> Order.cancel\n  policy CancelShipment when',
            );
        const report = await read(model);
        const cancel = 'Shipping.Order:cancel';
        const topic = 'Shipping.Order.cancel~Shipping.Shipment.dispatch';
        const admission = closureItem(report, dispatchShipment, cancel, 'admission', topic);
        expect(admission.status).toBe('answered');
        const reason = 'Shipping.Order.cancel is a reaction emitter with no delivering policy on this path.';
        expect(report.questions.find(({ topic: current }) => current.id === topic)?.findings[0].paths[0].reactionEmitter).toEqual({ reason });
        const compact = (await run('-r', args[1], 'show', topic)).out.join('\n');
        expect(compact).toContain(`Scenario notes:\n  Scenario skipped · ${reason}`);
        const japanese = (await runAsk(args, '--lang', 'ja')).out.join('\n');
        expect(japanese).toContain('シナリオをスキップ · Shipping.Order.cancel');
        expect(japanese).toContain('この経路にはそれを実行するポリシーがありません');
        const { model: typed, sourceModel } = await analyzeDomain([{ path: 'model.dt', text: model }]);
        const items = ruleObservations(typed!, sourceModel!).get('Shipping.CancelOrDispatch#never')!;
        expect(items.filter(({ topic: id }) => id === topic)).toMatchObject([
            { skip: reason, credit: { kind: 'none' } },
            { skip: reason, credit: { kind: 'none' } },
            { skip: reason, credit: { kind: 'none' } },
            { skip: reason, credit: { kind: 'none' } },
        ]);
    });
});

test('a startable dispatch stays a root order when its trace reaches a reaction with multiple triggers', async () => {
    await withQuestionsModel(async (read, args) => {
        const model = SHIPMENT.replace(
            '  policy CancelShipmentOnOrderCancelled',
            `  id PickingId: UUID
  aggregate Picking {
    id: PickingId
    create command open(id: PickingId) changes id = id
    reaction command pick() emits Picked
  }
  event Picked { shipmentId: ShipmentId }
  event PickRequested { shipmentId: ShipmentId }
  event PickRetried { shipmentId: ShipmentId }
  policy StartPicking when PickRequested -> Picking.pick by application
  policy RetryPicking when PickRetried -> Picking.pick by application
  policy DispatchPicked when Picked -> Shipment.dispatch by application
  policy CancelShipmentOnOrderCancelled`,
        );
        const report = await read(ORDER + model);
        const topic = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
        const dispatch = 'Dispatch.Shipment:dispatch';
        const cancel = 'Ordering.Order:cancel';
        const orders = [
            [dispatch, cancel],
            [cancel, dispatch],
        ] as const;
        for (const [first, second] of orders) {
            const decision = closureItem(report, first, second, 'admission', topic);
            expect(decision.status).toBe('open');
            expect(decision.alternative).toBeUndefined();
        }
        expect(report.questions.find(({ policy }) => policy === 'Dispatch.CancelShipmentOnOrderCancelled')?.findings[0].paths).toMatchObject([
            { kind: 'direct', initiator: { id: dispatch }, edges: [] },
        ]);
        expect(JSON.stringify(report)).not.toContain('truncatedTrace');
        const ask = JSON.parse((await runAsk(args, '--json')).out[0]!);
        const item = ask.items.find((item: { topic: { id: string } }) => item.topic.id === topic);
        expect(item.questions).toHaveLength(2);
        expect(item.questions.map(({ text }: { text: string }) => text.match(/“[^”]+”/g)?.slice(0, 2))).toEqual([
            ['“dispatch”', '“cancel”'],
            ['“cancel”', '“dispatch”'],
        ]);
        expect(ask.developer?.readiness.map(({ effect }: { effect: string }) => effect).join('\n') ?? '').not.toContain('Dispatch.Shipment.dispatch');
    });
});

test('truncated reaction traces stay open and S035 retains direct starts in check and show', async () => {
    await withQuestionsModel(async (read, args) => {
        const model = SHIPMENT.replace(
            '  policy CancelShipmentOnOrderCancelled',
            '  policy DispatchOnCancellation when Ordering.OrderCancelled -> Shipment.dispatch\n  policy DispatchAgain when Ordering.OrderCancelled -> Shipment.dispatch\n  policy CancelShipmentOnOrderCancelled',
        ).replace('command dispatch()', 'reaction command dispatch()');
        const direct = model.replace('reaction command dispatch()', 'command dispatch()');
        await read(ORDER + direct);
        const [, root] = args;
        commitBaseline(root);
        const report = await read(ORDER + model);
        const topic = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
        const reason = 'Dispatch.Shipment.dispatch is a reaction command but the model cannot trace it to one initiating command';
        expect(report.questions.find(({ policy }) => policy === 'Dispatch.CancelShipmentOnOrderCancelled')?.findings[0].paths).toMatchObject([
            { unresolved: 'truncatedTrace', unresolvedReason: expect.stringContaining(reason) },
        ]);
        expect(closureItem(report, 'Dispatch.Shipment:dispatch', 'Ordering.Order:cancel', 'admission', topic).status).toBe('open');
        expect(report.prunedPaths).toEqual([]);
        expect(report.categories.reported).toEqual([]);
        expect(report.reactionAssumptions).toEqual([]);
        const ask = JSON.parse((await runAsk(args, '--json')).out[0]!);
        expect(ask.developer.readiness).toContainEqual(expect.objectContaining({ kind: 'unresolvedPath', effect: expect.stringContaining(reason) }));
        expect(ask.developer.reactionAssumptions).toBeUndefined();
        expect((await runAsk(args, '--lang', 'ja')).out.join('\n')).toContain('モデルから起点となるコマンドを一つに特定できません');
        const truncated = JSON.parse((await runDecisions(...args, '--base', 'HEAD')).out[0]!) as ClosureReport;
        expect(truncated.review?.changes).toContainEqual(expect.objectContaining({ kind: 'unresolved', topic, change: 'added' }));
        const japaneseReview = (await run(...args, '--base', 'HEAD', '--lang', 'ja')).out.join('\n');
        expect(japaneseReview).toContain('リアクション指定を追加');
        expect(japaneseReview).not.toContain('直接実行の経路を 0 件');
        expect((await run('-r', root, 'show', topic)).out.filter((line) => line.includes(reason))).toHaveLength(1);
        const showJa = (await run('-r', root, 'show', topic, '--lang', 'ja')).out.join('\n');
        expect(showJa).toContain('シナリオをスキップ');
        expect(showJa).toContain('モデルから起点となるコマンドを一つに特定できません');
        commitBaseline(root);
        await read(ORDER + direct);
        const restored = JSON.parse((await runDecisions(...args, '--base', 'HEAD')).out[0]!) as ClosureReport;
        expect(restored.review?.changes).toContainEqual(expect.objectContaining({ kind: 'unresolved', topic, change: 'removed' }));
        expect(restored.review?.changes).toContainEqual(expect.objectContaining({ kind: 'reactionMarker', command: 'Dispatch.Shipment:dispatch' }));
        await read(ORDER + model);
        await writeFile(
            join(root, 'flow.dtes'),
            `storming Fulfilment {
          actor Clerk "Warehouse clerk"
          command Dispatch { ref Dispatch.Shipment.dispatch by Clerk }
          hotspot DispatchHandling "Confirm dispatch handling" { on Dispatch }
        }`,
        );
        const contradicted = await runDecisions(...args, '--base', 'HEAD');
        expect(contradicted.code).toBe(2);
        for (const raw of [contradicted, await run('-r', root, 'show', topic, '--base', 'HEAD', '--json')]) {
            const updated: ClosureReport = JSON.parse(raw.out[0]!);
            await expectReportSchema(updated);
            expect(updated.questions.find(({ policy }) => policy === 'Dispatch.CancelShipmentOnOrderCancelled')?.findings[0].paths).toMatchObject([
                { kind: 'direct', initiator: { id: 'Dispatch.Shipment:dispatch' } },
            ]);
            expect(updated.prunedPaths).toEqual([]);
            expect(updated.review?.changes).toContainEqual(
                expect.objectContaining({
                    kind: 'stormingConflict',
                    command: 'Dispatch.Shipment:dispatch',
                }),
            );
            expect(updated.review?.changes).toContainEqual(expect.objectContaining({ kind: 'unresolved', topic, change: 'removed' }));
        }
        await read(ORDER + model.replace('reaction command dispatch()', 'command dispatch()'));
        expect((await runAsk(args)).out.join('\n')).toContain('After Warehouse clerk does “dispatch”');
        expect((await runAsk(args, '--lang', 'ja')).out.join('\n')).toContain('Warehouse clerkが「dispatch」');
        await writeFile(
            join(root, 'other.dtes'),
            `storming Shipping {
          external Coordinator
          command Dispatch { ref Dispatch.Shipment.dispatch by Coordinator }
          hotspot DispatchHandling "Confirm dispatch handling" { on Dispatch }
        }`,
        );
        const ambiguous = await runAsk(args);
        expect(ambiguous.code).toBe(0);
        expect(ambiguous.out.join('\n')).not.toMatch(/Warehouse clerk|Coordinator/);
        await rm(join(root, 'flow.dtes'));
        expect((await runAsk(args)).out.join('\n')).toContain('After Coordinator does “dispatch”');
    });
});

const SEQUENTIAL = `context Sales {
  id OrderId: UUID
  id MarkerId: UUID
  event LineCancelled { references orderId: OrderId -> Order from emitter }
  error AlreadyShipped {}
  aggregate Order {
    id: OrderId
    state Draft
    state Placed "確定済み"
    state Shipped "出荷済み"
    state Cancelled "取消済み"
    create command draft(id: OrderId) -> Draft changes id = id
    command place() Draft -> Placed
    command cancelLine() Placed -> Placed emits LineCancelled
    command ship() Placed -> Shipped
    command cancel(shipped: Bool) Draft | Placed -> Cancelled requires beforeDispatch { !shipped } else AlreadyShipped
    command recordLine() Placed -> Placed
  }
  aggregate Marker {
    id: MarkerId
    references order: OrderId -> Order unique
    state Live
    state Disabled
    create command register(id: MarkerId, order: OrderId) -> Live changes id = id, order = order
    command disable() Live -> Disabled
  }
  policy RecordLine when LineCancelled -> Order.recordLine
  RULE
}`;

test('base review shows an outcome region changed by behaviour alone', async () => {
    const before = SEQUENTIAL.replace('RULE', '');
    const after = before.replace('    state Cancelled', '    state Archived\n    command archive() Cancelled -> Archived\n    state Cancelled');
    await reviewModel(before, after, (_report, review, text) => {
        expect(review.ruleChanges).toEqual([]);
        const order = review.topics[0].orders.find(({ first, second }) => first === 'Sales.Order:cancelLine' && second === 'Sales.Order:cancel')!;
        const outcome = order.items.find(({ question }) => question === 'outcome')!;
        expect(outcome).toMatchObject({
            change: 'changed',
            before: { status: 'answered' },
            after: { status: 'open' },
        });
        expect(evaluationOf(review, outcome.before)?.review).toEqual({ region: ['取消済み'], rules: [] });
        expect(evaluationOf(review, outcome.after)?.review).toEqual({ region: ['Archived', '取消済み'], rules: [] });
        expect(text[0]).toContain('Reachable states · Archived, 取消済み');
        expect(text[1]).not.toContain('Reachable states');
    });
});

test('same-instance decision points compose first and second and prioritise a directional rule', async () => {
    await withQuestionsModel(async (read) => {
        const first = 'Sales.Order:cancelLine';
        const second = 'Sales.Order:cancel';
        const before = await read(SEQUENTIAL.replace('RULE', ''));
        expect(results(closureItem(before, first, second, 'admission'))[0]?.answer).toMatchObject({
            source: 'behaviour',
            decision: 'availability',
            reading:
                'immediately after: accepted in 確定済み (requirements: beforeDispatch); after other commands: not available in 出荷済み, not available in 取消済み',
        });
        expect(results(closureItem(before, first, second, 'outcome'))[0]?.answer).toMatchObject({ reach: ['Cancelled'] });
        expect(results(closureItem(before, second, first, 'admission'))[0]?.answer?.reading).toBe('refused by the state machine');
        expect(results(closureItem(before, second, first, 'outcome'))[0]?.answer?.decision).toBe('notApplicable');
        const after = await read(
            SEQUENTIAL.replace(
                'RULE',
                `rule Refuse "Do not cancel now" {
          for o: Order, m: Marker? by order
          never (o becomes Cancelled && ((o is Placed) || m is Disabled))
        }`,
            ),
        );
        const answer = results(closureItem(after, first, second, 'admission'))[0]?.answer;
        expect(answer).toMatchObject({ source: 'rule', decision: 'refused', rule: { id: 'Sales.Refuse' } });
        expect(answer?.reading).not.toContain('accepted');
    });
});

test('cancelLine then cancel projects each target and leaves a blocked line write open', async () => {
    await withQuestionsModel(async (read) => {
        const reduced = await readFile(join(import.meta.dir, 'fixtures/questions-x4/model.dt'), 'utf8');
        const report = await read(
            reduced.replaceAll('state Cancelled', 'state Cancelled "取消済み"').replace(
                'context Billing {',
                `context Billing {
          rule CancelledOrderIsNotCharged "Void or refund invoices of cancelled orders" {
            for o: Ordering.PurchaseOrder, i: Invoice by order
            settled (!(o is Cancelled) || i is Voided | Refunded)
          }`,
            ),
        );
        const first = 'Ordering.PurchaseOrder:cancelLine';
        const second = 'Ordering.PurchaseOrder:cancel';
        expect(closureItem(report, first, second, 'admission').status).toBe('answered');
        const outcome = closureItem(report, first, second, 'outcome');
        expect(outcome.status).toBe('open');
        const findings = new Map(report.questions.flatMap((scenario) => scenario.findings).map((finding) => [finding.id, finding.edge.target.aggregate]));
        const shipment = outcome.evidence.find(({ findingId }) => findings.get(findingId) === 'Dispatch.Shipment');
        expect(shipment?.result?.obligations).toContainEqual(
            expect.objectContaining({ kind: 'skippedEffect', detail: expect.stringContaining('removeLine cannot run') }),
        );
        const invoice = outcome.evidence.filter(({ findingId }) => findings.get(findingId) === 'Billing.Invoice');
        expect(invoice).toHaveLength(2);
        expect(invoice.flatMap(({ result }) => result?.answer?.reach ?? []).sort()).toEqual(['Refunded', 'Voided']);
        expect(closureItem(report, 'Billing.Invoice:pay', second, 'admission').status).toBe('open');
    });
});

test('show and baseline review report the same command dependency entries', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-base-dependencies-'));
    try {
        const config = join(root, 'domaintrail.json');
        const dispatch = join(root, 'dispatch.dt');
        const shipments = SHIPMENT.replace(
            'id: ShipmentId',
            'id: ShipmentId\n    references order: Ordering.OrderId -> Ordering.Order unique\n    references previousOrder: Ordering.OrderId -> Ordering.Order unique',
        ).replace(
            'request(id: ShipmentId) -> Requested changes id = id',
            'request(id: ShipmentId, order: Ordering.OrderId) -> Requested changes id = id, order = order, previousOrder = order',
        );
        const rule = (name: string, state: string) => `context Dispatch {
          rule ${name} "${name}: cancelled orders cannot ship" {
            for o: Ordering.Order, s: Shipment by order
            never (o is Cancelled && s is ${state})
          }
        }`;
        const keep = 'NoCancelledDispatch';
        const removed = 'RemoveOnReview';
        const added = 'AddOnReview';
        await writeFile(config, '{"rules":{"dependencies":false}}');
        await writeFile(join(root, 'ordering.dt'), ORDER);
        await writeFile(dispatch, [shipments, rule(keep, 'Dispatched'), rule(removed, 'Dispatched')].join('\n'));
        const repo = commitBaseline(root);

        const check = (...args: string[]) => runDecisions('-r', root, 'check', '--base', 'HEAD', ...args);
        const show = (...args: string[]) => run('-r', root, 'show', 'Order.cancel', ...args);
        const disabledReview = await show('--base', 'HEAD');
        expect(disabledReview.code).toBe(0);
        expect(disabledReview.out).toContain('  rules.dependencies is off on both sides');
        await writeFile(config, '{"rules":{"dependencies":true}}');
        repo.git('add', '.');
        repo.commit('enable dependencies');

        const expectShowCommandSchema = await showValidator('command');
        const baseView = await show('--json');
        expect(baseView.code).toBe(0);
        const baseEntries = JSON.parse(baseView.out[0]!);
        expectShowCommandSchema(baseEntries);
        expect(baseEntries.dependencies[0]).toEqual({
            rule: 'Dispatch.NoCancelledDispatch',
            clause: 'never',
            purpose: 'refuse',
            participant: 's',
            aggregate: 'Dispatch.Shipment',
            from: { via: 'id' },
            key: { via: 'order', root: 'Ordering.Order' },
            cardinality: 'one',
            reads: { states: ['Dispatched'], fields: [] },
            changedBy: ['Dispatch.Shipment.dispatch', 'Dispatch.Shipment.request'],
            coordination: 'bothMove',
        });
        expect(baseEntries.dependencyNotes[0]).toEqual({
            pairs: [['Ordering.Order.cancel', 'Dispatch.Shipment.dispatch']],
            hint: 'If a late correction is acceptable, state allow + settled.',
        });
        const compact = (await show()).out.join('\n');
        expect(compact).toContain('bothMove · ↔ Dispatch.Shipment.dispatch');
        expect(compact).toContain('If a late correction is acceptable, state allow + settled.');
        expect(compact).not.toContain('changedBy');
        const text = (await show('--full')).out.join('\n');
        expect(text).toContain('Dispatch.Shipment via order → Ordering.Order (one) · mover via id');
        expect(text).toContain('Potential coordination conflict · Ordering.Order.cancel ↔ Dispatch.Shipment.dispatch');
        expect(text).toContain('If a late correction is acceptable, state allow + settled.');
        expect(text).not.toContain('redrawing');
        const unchanged = JSON.parse((await show('--base', 'HEAD', '--json')).out[0]!);
        expectShowCommandSchema(unchanged);
        expect(unchanged.dependencyChanges).toEqual([]);

        await writeFile(dispatch, [shipments, rule(keep, 'Dispatched').replace('by order', 'by previousOrder'), rule(removed, 'Dispatched')].join('\n'));
        const moverReview = await run('-r', root, 'show', 'Shipment.dispatch', '--base', 'HEAD', '--json');
        expect(moverReview.code).toBe(0);
        const moverOutput = JSON.parse(moverReview.out[0]!);
        expectShowCommandSchema(moverOutput);
        const changedMoverEntry = moverOutput.dependencies[0];
        expect(changedMoverEntry.from).toEqual({ via: 'previousOrder' });
        expect(moverOutput.dependencyChanges).toEqual([
            {
                kind: 'dependency',
                command: 'Dispatch.Shipment:dispatch',
                change: 'changed',
                before: { ...changedMoverEntry, from: { via: 'order' } },
                after: changedMoverEntry,
            },
        ]);

        await writeFile(dispatch, [shipments, rule(keep, 'Dispatched | Requested'), rule(added, 'Dispatched')].join('\n'));
        const report = await check();
        expect(report.code).toBe(0);
        const json = JSON.parse(report.out[0]!);
        await expectReportSchema(json);
        const orderChanges = json.review.changes.filter(
            ({ kind, command }: { kind: string; command?: string }) => kind === 'dependency' && command === 'Ordering.Order:cancel',
        );
        expect(orderChanges).toEqual([
            {
                kind: 'dependency',
                command: 'Ordering.Order:cancel',
                change: 'changed',
                before: baseEntries.dependencies[0],
                after: expect.objectContaining({ reads: { states: ['Dispatched', 'Requested'], fields: [] } }),
            },
            { kind: 'dependency', command: 'Ordering.Order:cancel', change: 'added', after: expect.objectContaining({ rule: `Dispatch.${added}` }) },
            { kind: 'dependency', command: 'Ordering.Order:cancel', change: 'removed', before: expect.objectContaining({ rule: `Dispatch.${removed}` }) },
        ]);
        const changed = JSON.parse((await show('--base', 'HEAD', '--json')).out[0]!);
        expectShowCommandSchema(changed);
        expect(changed.dependencyChanges).toEqual(orderChanges);
        const review = (await show('--base', 'HEAD', '--full')).out.join('\n');
        expect(review).toContain('Dependency changed · Ordering.Order.cancel · Dispatch.NoCancelledDispatch');
        expect(review).toContain('states [Dispatched, Requested]');
        const summary = (await run('-r', root, 'check', '--base', 'HEAD')).out.join('\n');
        for (const action of ['added', 'removed', 'changed']) expect(summary).toMatch(new RegExp(`dependency entr(?:y|ies) ${action} .*Ordering.Order.cancel`));

        const current = JSON.parse((await runDecisions('-r', root, 'check')).out[0]!) as ReturnType<typeof decisions>;
        expect(current.topicResults.length).toBeGreaterThan(0);
        const topics = await Promise.all(current.topicResults.map(({ topic }) => run('-r', root, 'show', topic, '--base', 'HEAD')));
        expect(topics.flatMap(({ out }) => out).join('\n')).toContain('Dependency changed · Ordering.Order.cancel · Dispatch.NoCancelledDispatch');

        await writeFile(config, '{"rules":{"default":"off"}}');
        expect(JSON.parse((await show('--json')).out[0]!)).not.toHaveProperty('dependencies');
        const disabled = JSON.parse((await show('--base', 'HEAD', '--json')).out[0]!);
        expect(disabled.dependencyChanges.map(({ change }: { change: string }) => change)).toEqual(['removed', 'removed']);

        await writeFile(join(root, 'ordering.dt'), ORDER.replace('    command cancel() Placed -> Cancelled\n      emits OrderCancelled\n', ''));
        const removedCommand = await show('--base', 'HEAD', '--json');
        expect(removedCommand.code).toBe(0);
        const removedOutput = JSON.parse(removedCommand.out[0]!);
        expectShowCommandSchema(removedOutput);
        expect(removedOutput).toMatchObject({ removed: true, dependencyChanges: disabled.dependencyChanges });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('show suggests a boundary change only for a pair in the same context and protects all matches', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-dependency-boundary-'));
    try {
        const shipments = SHIPMENT.slice(SHIPMENT.indexOf('\n'), SHIPMENT.indexOf('  policy'))
            .replace('id: ShipmentId', 'id: ShipmentId\n    references order: OrderId -> Order')
            .replace(
                'request(id: ShipmentId) -> Requested changes id = id',
                'request(id: ShipmentId, order: OrderId) -> Requested changes id = id, order = order',
            );
        await writeFile(join(root, 'domaintrail.json'), '{"rules":{"default":"off","dependencies":true}}');
        await writeFile(
            join(root, 'order.dt'),
            `${ORDER.trimEnd().slice(0, -1)}${shipments}
          rule NoCancelledDispatch "Cancelled orders cannot ship" {
            for o: Order, s: Shipment by order
            never (o is Cancelled && s is Dispatched)
          }
        }`,
        );
        const result = await run('-r', root, 'show', 'Order.cancel', '--full');
        expect(result.code).toBe(0);
        expect(result.err).toEqual([]);
        const output = result.out.join('\n');
        expect(output).toContain('Ordering.Order.cancel ↔ Ordering.Shipment.dispatch');
        expect(output).toContain('Protect the whole matching set.');
        expect(output).toContain('Consider redrawing the aggregate boundary');
        expect(output).not.toContain('late correction');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

const refundPolicyModel = `context Sales {
  id OrderId: UUID
  id InvoiceId: UUID
  aggregate Order {
    id: OrderId
    state Open
    state Cancelled
    initial Open
    command cancel() Open -> Cancelled emits OrderCancelled
  }
  event OrderCancelled { references orderId: OrderId -> Order from emitter }
  aggregate Invoice {
    id: InvoiceId
    references order: OrderId -> Order unique
    state Issued
    state Paid
    state Refunded
    initial Issued
    command pay() Issued -> Paid
    reaction command refund() Paid -> Refunded
  }
  policy RefundOnCancel when OrderCancelled -> Invoice.refund
}`;

const refundRule = (body: string) =>
    refundPolicyModel.replace(
        /}$/,
        `
  rule NoCancelledPaid "Refund eligibility" {
    for o: Order, i: Invoice by order
    never (${body})
  }
}`,
    );

test.each([
    ['a plain field', (source: string) => source],
    [
        'a constrained primitive',
        (source: string) =>
            source
                .replace('  aggregate Order', '  primitive Qty: Int { value >= 1 }\n  aggregate Order')
                .replace('    id: OrderId', '    id: OrderId\n    qty: Qty'),
    ],
])('base review reports policy narrowing alongside reaction-assumption changes with %s', async (_name, constrain) => {
    const before = constrain(refundPolicyModel.replace('reaction command refund', 'command refund'));
    const after = constrain(refundRule('i is Paid && o becomes Cancelled'));
    await reviewModel(
        before,
        after,
        (report, _review, [, , check]) => {
            expect(report.reactionChanges).toMatchObject([{ command: 'Sales.Invoice:refund' }]);
            expect(report.policyNarrowing).toEqual([
                {
                    policy: 'Sales.RefundOnCancel',
                    target: 'Sales.Invoice:refund',
                    event: 'Sales.OrderCancelled',
                    rows: [expect.stringContaining('Invoice Paid')],
                    rules: ['Sales.NoCancelledPaid'],
                },
            ]);
            expect(report.categories.failing).toBe(0);
            expect(check).toContain('Policy Sales.RefundOnCancel delivery narrowed');
            expect(check).toContain(`\n    ${report.policyNarrowing![0].rows[0]}`);
            expect(check).toMatch(/next: `dt check --base \w+ --json`/);
            expect(check).not.toContain('M049');
        },
        0,
        true,
    );
});

test('proven M049 exits 2 and an externally sourced event skips M049', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-reaction-conflicts-'));
    try {
        const args = ['-r', root, 'check', '--json'];
        await writeFile(join(root, 'model.dt'), refundPolicyModel);
        const { git } = commitBaseline(root);
        const ref = git('rev-parse', 'HEAD');
        const source = refundRule('o is Cancelled && i is Paid');
        await writeFile(join(root, 'model.dt'), source);
        const result = await run(...args, '--base', ref);
        expect(result.code).toBe(2);
        const standalone = await run(...args);
        expect(standalone.code).toBe(2);
        const report = JSON.parse(result.out[0]!);
        expect(report.diagnostics).toContainEqual(
            expect.objectContaining({
                code: 'M049',
                severity: 'error',
                message: expect.stringContaining('cannot deliver'),
                related: expect.objectContaining({ message: "Policy 'Sales.RefundOnCancel'" }),
            }),
        );
        expect(JSON.parse(standalone.out[0]!).diagnostics).toEqual(report.diagnostics);
        const schema = new Ajv({ strict: false })
            .addSchema(await Bun.file(join(import.meta.dir, '../schema/decisions.schema.json')).json())
            .compile(await Bun.file(join(import.meta.dir, '../schema/diagnostics.schema.json')).json());
        expect(schema(report)).toBe(true);
        await writeFile(
            join(root, 'external.dtes'),
            `storming Cancellation {
          external Gateway
          event Cancelled { ref Sales.OrderCancelled from Gateway }
        }`,
        );
        const external = JSON.parse((await run(...args)).out[0]!);
        expect(external.diagnostics.some(({ code }: { code: string }) => code === 'M049')).toBe(false);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('shows written questions about current rules and counts them as open decisions', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-undecided-rules-'));
    const model = join(root, 'ordering.dt');
    const args = ['-r', root];
    const original = (ORDER + 'context Review {}\n').replace(
        '  id OrderId',
        '  function permitted "Decide whether the worker is allowed"(worker: Bool): Bool { worker }\n  function mayCancel(worker: Bool): Bool { permitted(worker) }\n  id OrderId',
    );
    const declaration = `context Review {
  undecided WhoMayCancel "Who may cancel an order" { about command Ordering.Order.cancel said "We have not decided." on 2027-01-02 }
  undecided WorkerPolicy "Should workers be allowed" { about function Ordering.permitted said "Ask again." on 2027-01-02 }
  undecided CancellationData "What cancellations retain" { about state Ordering.Order.Cancelled said "Still open." on 2027-01-02 }
}
`;
    const generate = async () => {
        expect((await run(...args, 'generate', 'ts')).code).toBe(0);
        return readFile(join(root, 'generated/domain/Ordering.ts'), 'utf8');
    };
    try {
        await writeFile(model, original);
        expect((await run(...args, 'fmt')).code).toBe(0);
        const originalCode = await generate();
        expect((await run(...args, 'ask', '--json')).out.join('\n')).not.toContain('ruleQuestions');
        await writeFile(join(root, 'questions.dt'), declaration);
        expect((await run(...args, 'fmt')).code).toBe(0);
        expect(await readFile(join(root, 'questions.dt'), 'utf8')).toContain(
            '  undecided WhoMayCancel "Who may cancel an order" {\n    about command Ordering.Order.cancel\n    said "We have not decided." on 2027-01-02\n  }',
        );
        const showed = await run(...args, 'show', 'Ordering.Order');
        expect(showed.out.join('\n')).toContain('undecided Review.CancellationData');
        expect(showed.out.join('\n')).toContain('undecided Review.WhoMayCancel');
        const showedAggregate = JSON.parse((await run(...args, 'show', 'Ordering.Order', '--json')).out[0]!);
        expect(showedAggregate.undecidedRules.map(({ id }: { id: string }) => id)).toEqual(['Review.WhoMayCancel', 'Review.CancellationData']);
        const ask = JSON.parse((await run(...args, 'ask', '--json')).out[0]!);
        await expectReportSchema(ask);
        expect(ask.ruleQuestions).toHaveLength(3);
        for (const [index, name, kind, label] of [
            [0, 'Ordering.Order.cancel', 'command', 'Who may cancel an order'],
            [1, 'Ordering.permitted', 'function', 'Should workers be allowed'],
            [2, 'Ordering.Order.Cancelled', 'state', 'What cancellations retain'],
        ] as const) {
            const shown = await run(...args, 'show', name, '--json');
            expect(shown.code).toBe(0);
            const details = JSON.parse(shown.out[0]!);
            if (kind === 'command' || kind === 'function') {
                const validate = await showValidator(kind);
                validate(details);
                if (kind === 'function') expect(() => validate({ ...details, undecidedRules: [{}] })).toThrow();
            }
            const [question] = details.undecidedRules;
            expect(question).toMatchObject({ label, on: '2027-01-02', targetKind: kind });
            expect(ask.ruleQuestions[index]).toMatchObject({ ...question, question: 'Is the current behavior the decision?' });
            const shownText = (await run(...args, 'show', name)).out;
            for (const line of ask.ruleQuestions[index].current) expect(shownText).toContain(line);
            if (kind === 'function') {
                expect(details.usedBy).toMatchObject([{ kind: 'function', owner: 'Ordering.mayCancel' }]);
                expect(shownText.join('\n')).toMatch(/undecided Review\.WorkerPolicy[^\n]+\n\nused by\n  function\n    Ordering\.mayCancel/);
                expect(ask.ruleQuestions[index].current).toEqual([
                    expect.stringMatching(/^"Decide whether the worker is allowed" · Ordering\.permitted  \/\/ ordering\.dt:\d+$/),
                    '  inputs',
                    '    worker: Bool',
                    '  results: Bool',
                ]);
            }
        }
        const asked = (await run(...args, 'ask')).out.join('\n');
        expect(asked).toContain('## Open questions about commands, functions and states');
        expect(asked).toContain('“We have not decided.” · 2027-01-02');
        expect(asked).toContain('Is the current behavior the decision?');
        expect(await generate()).toBe(originalCode);
        expect((await run(...args, 'check')).out).toContain('decisions: 3 open, 0 reported, 0 answered (0 stated).');
        await writeFile(join(root, 'domaintrail.jsonc'), '{"rules":{"contexts":{"Review":{"level":"questions","open":"fail"}}}}');
        expect((await run(...args, 'check')).code).toBe(0);
        await writeFile(join(root, 'domaintrail.jsonc'), '{"rules":{"contexts":{"Ordering":{"level":"questions","open":"fail"}}}}');
        expect(await run(...args, 'check', '--only-open')).toMatchObject({
            code: 1,
            out: expect.arrayContaining(['decisions: 3 open (3 fail this check).']),
        });
        for (const flags of [[], ['--only-open']]) {
            const report = await run(...args, 'check', '--json', ...flags);
            expect(report.code).toBe(1);
            const parsed = JSON.parse(report.out[0]!).decisions;
            expect(parsed.undecidedRules).toHaveLength(3);
            expect(flags.length ? parsed.failing : parsed.categories.failing).toBe(3);
            await expectReportSchema(parsed);
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('reports invalid rule questions and keeps existing target errors', async () => {
    const { diagnostics } = await analyzeDomain([
        {
            path: 'questions.dt',
            text: `context Review {
  function recur(n: Int): Int { recur(n) }
  aggregate Task { command reopen() state Dropped }
  undecided Missing "Who may reopen" { about command Task.missing said on }
  undecided First "Can it recur" { about function recur said "Still open." on 2027-01-02 }
  undecided Duplicate "Can it recur" { about function Review.recur said "Still open." on 2027-01-02 }
  undecided Mixed "Who may reopen" { between Task.reopen -> Task.reopen about command Task.reopen said "Still open." on 2027-01-02 }
  undecided MoreThanOne "Two questions" { about command Task.reopen, state Task.Dropped said "Still open." on 2027-01-02 }
  undecided InvalidDate "A different question" { about state Task.Dropped said "Still open." on 2027-02-30 }
}
`,
        },
    ]);
    const invalid = diagnostics.filter(({ code }) => code === 'M050');
    expect(invalid).toHaveLength(7);
    expect(invalid.every(({ hint }) => hint)).toBe(true);
    expect(invalid.map(({ message }) => message)).toEqual(
        expect.arrayContaining([
            "Unknown command 'Task.missing' in undecided declaration.",
            expect.stringContaining('quoted words'),
            expect.stringContaining("duplicates 'Review.First'"),
            expect.stringContaining('belong to an order question'),
            expect.stringContaining('only one target'),
        ]),
    );
    expect(diagnostics.some(({ code, severity }) => code === 'M032' && severity === 'error')).toBe(true);
});

test('undecided round-trips, gates new declarations by recorded row, and keeps check and revisit open', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-undecided-'));
    const ordering = join(root, 'ordering.dt');
    const shipment = join(root, 'dispatch.dt');
    const args = ['-r', root, 'check'];
    const base = [...args, '--base', 'HEAD'];
    const topic = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
    const ledger = join(root, 'asked.json');
    const declaration = `  undecided ShipAfterCancel "Shipping after cancellation" { between Order.cancel -> Dispatch.Shipment.dispatch about admission, outcome said "I have no decision on that." on 2026-12-03 }
`;
    const withDeferral = ORDER.replace('  event OrderCancelled', declaration + '  event OrderCancelled');
    const selection = (row: LedgerRow) => {
        const [, first, second] = JSON.parse(decodeURIComponent(row.identity.split('|')[2]));
        return (
            row.topic === topic &&
            first === 'Ordering.Order:cancel' &&
            second === 'Dispatch.Shipment:dispatch' &&
            /^dtq\/1\|(admission|outcome|previewWindow|commitTime)\|/.test(row.identity)
        );
    };
    try {
        await writeFile(ordering, ORDER);
        await writeFile(shipment, SHIPMENT);
        await writeFile(join(root, 'domaintrail.jsonc'), '{"rules":{"contexts":{"Dispatch":{"level":"questions","open":"fail"}}}}');
        const repo = commitBaseline(root);
        await writeFile(shipment, SHIPMENT.replace('command dispatch()', 'command dispatch() "Send shipment"'));
        const originalRows = await ledgerRows(base, '--record', ledger);
        const admission = originalRows.find((row) => selection(row) && row.identity.includes('|admission|'))!;
        expect(admission).toBeDefined();
        expect(originalRows.some((row) => selection(row) && row.identity.includes('|outcome|'))).toBe(true);
        await replayLedger(ledger, ledger, [admission]);
        const before = await run(...base);
        const beforeJson = await run(...base, '--json');
        expect(before.code).toBe(1);

        await writeFile(ordering, withDeferral);
        for (const invalid of [
            withDeferral.replace('Order.cancel ->', 'Order.unknown ->'),
            withDeferral.replace('admission, outcome', 'all'),
            withDeferral.replace('admission, outcome', 'followUpFailure step Dispatch.Unknown'),
            withDeferral.replace('admission, outcome', 'repeatedEffect target Order.nope'),
            withDeferral.replace(' said "I have no decision on that." on 2026-12-03', ''),
            withDeferral.replace(' on 2026-12-03', ''),
            withDeferral.replace('2026-12-03', '2026-02-30'),
        ]) {
            await writeFile(ordering, invalid);
            const checked = await run(...args);
            expect(checked.code).toBe(2);
            expect(checked.err.join('\n')).toContain('M050');
        }
        await writeFile(ordering, withDeferral.replace(declaration, declaration.repeat(3)));
        const duplicate = await run(...args);
        expect(duplicate.code).toBe(2);
        expect(duplicate.err.join('\n')).toContain('M002');
        expect(duplicate.out).toContain('undecided declarations: 3');
        expect(duplicate.out.indexOf('undecided declarations: 3')).toBeLessThan(duplicate.out.indexOf('next: fix errors first.'));
        await writeFile(ordering, withDeferral);
        expect((await run('-r', root, 'fmt')).code).toBe(0);
        const formatted = await readFile(ordering, 'utf8');
        expect(formatted).toContain('\n    about admission, outcome\n    said "I have no decision on that." on 2026-12-03\n');
        expect((await run('-r', root, 'fmt', '--check')).code).toBe(0);
        const shown = await run('-r', root, 'show', topic);
        expect(shown.out.join('\n')).toContain('Ordering.ShipAfterCancel · "I have no decision on that." · 2026-12-03');
        await expectReportSchema(JSON.parse((await run('-r', root, 'show', topic, '--json')).out[0]!));

        const naked = await ledgerRows(base);
        expect(naked.filter(selection).every((row) => row.annotation === 'new' && !row.deferredBy)).toBe(true);
        const withoutLedger = await runAsk(base);
        expect(withoutLedger.out.join('\n')).toContain('undecided ShipAfterCancel covers a question never shown on a sheet — ask it or remove the declaration');
        const plain = await ledgerRows(args);
        expect(plain.filter(selection)).not.toHaveLength(0);
        expect(plain.filter(selection).every((row) => row.deferredBy?.name === 'ShipAfterCancel')).toBe(true);
        const plainText = (await runAsk(args)).out.join('\n');
        expect(plainText).toContain('## Deferred by the requester');
        expect(plainText).not.toMatch(/added or changed in this change|never shown on a sheet|the change created it/);
        const annotated = await ledgerRows(base, '--asked', ledger, '--record', ledger);
        expect(annotated.map(({ identity }) => identity)).toEqual(originalRows.map(({ identity }) => identity));
        expect(annotated.find(({ identity }) => identity === admission.identity)?.deferredBy).toEqual({
            name: 'ShipAfterCancel',
            said: 'I have no decision on that.',
            on: '2026-12-03',
        });
        const outcomeIndex = annotated.findIndex((row) => selection(row) && row.identity.includes('|outcome|'));
        expect(annotated[outcomeIndex]?.annotation).toBe('new');
        expect(annotated.findIndex(({ deferredBy }) => deferredBy)).toBeLessThan(outcomeIndex);
        const outcome = annotated[outcomeIndex];
        const recorded = JSON.parse(await readFile(ledger, 'utf8'));
        const recordedOutcome = recorded.sheets[1].rows.find(({ identity }: LedgerRow) => identity === outcome.identity);
        expect(recordedOutcome.position).toBe(outcomeIndex + 1);
        // Simulate a compatible binding change since this row was recorded.
        const [version, kind, encoded] = outcome.identity.split('|');
        const tuple = JSON.parse(decodeURIComponent(encoded));
        const edge = tuple[3][0];
        edge[3] = edge[3] === 'automatic' ? 'application' : 'automatic';
        recordedOutcome.identity = [version, kind, encodeURIComponent(JSON.stringify(tuple))].join('|');
        recorded.digest = createHash('sha256').update(JSON.stringify(recorded.sheets)).digest('hex');
        await writeFile(ledger, JSON.stringify(recorded));
        await writeFile(ordering, formatted.replace('about admission, outcome', 'about admission'));
        expect((await runAsk(base, '--asked', ledger)).out.join('\n')).toContain(
            `Same wording as an earlier sheet (sheet 2, row ${outcomeIndex + 1}); identity changed by binding status.`,
        );
        // Keep the first exchange as the input for the remaining gate assertions.
        await writeFile(ordering, formatted);
        await replayLedger(ledger, ledger, [admission]);
        const sheet = (await runAsk(base, '--asked', ledger)).out.join('\n');
        expect(sheet).toContain('## Deferred by the requester');
        expect(sheet).toContain('Report it in the PR.');
        expect(sheet).toContain('subject to open: "fail"');
        const after = await run(...base);
        expect({ ...after, out: after.out.filter((line) => line !== 'undecided declarations: 1') }).toEqual(before);
        // Formatting moved source locations, so compare the JSON after restoring the original file layout.
        await writeFile(ordering, ORDER + `context Ordering {\n${declaration}}\n`);
        await writeFile(shipment, SHIPMENT.replace('command dispatch()', 'command dispatch() "Send shipment"'));
        expect(await run(...base, '--json')).toEqual(beforeJson);

        repo.git('add', 'ordering.dt', 'dispatch.dt');
        repo.commit('record deferral');
        const untouched = await ledgerRows(base);
        const revisited = await ledgerRows(base, '--revisit');
        expect(revisited.length).toBeGreaterThan(untouched.length);
        expect(revisited.some((row) => selection(row) && row.annotation === 'new' && !row.deferredBy)).toBe(true);
        await writeFile(shipment, SHIPMENT.replace('command dispatch()', 'command dispatch() "Dispatch shipment"'));
        const held = await ledgerRows(base);
        expect(held.some((row) => selection(row) && row.deferredBy?.name === 'ShipAfterCancel')).toBe(true);
        expect((await ledgerRows(base, '--revisit')).filter(selection).every((row) => !row.deferredBy)).toBe(true);
        await writeFile(ordering, (ORDER + `context Ordering {\n${declaration}}\n`).replace('I have no decision on that.', 'Still undecided.'));
        const changed = await ledgerRows(base);
        expect(changed.filter(selection).every((row) => row.annotation === 'new' && !row.deferredBy)).toBe(true);
        const stale = declaration.replace('ShipAfterCancel', 'NoEqualValue').replace('about admission, outcome', 'about equalValue');
        await writeFile(ordering, ORDER + `context Ordering {\n${stale}}\n`);
        expect((await runAsk(base)).out.join('\n')).toContain('Stale undecided NoEqualValue matches no open row.');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}, 30_000);

test('X4q binding status and route can change while exact wording stays recorded and open', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-x4q-wording-'));
    try {
        const fixture = join(import.meta.dir, 'fixtures/decisions-x4q');
        for (const name of (await readdir(fixture)).filter((name) => name.endsWith('.dt'))) {
            await writeFile(join(root, name), await readFile(join(fixture, name)));
        }
        const file = join(root, 'dispatch.dt');
        const model = await readFile(file, 'utf8');
        const application = model.replace(
            'references order: Ordering.OrderId -> Ordering.PurchaseOrder from emitter\n    dispatchedAt:',
            'order: Ordering.OrderId\n    dispatchedAt:',
        );
        expect(application).not.toBe(model);
        await writeFile(file, application);
        const args = ['-r', root, 'ask'];
        const ledger = join(root, 'asked.json');
        const inExample = ({ identity, topic }: LedgerRow) =>
            topic === 'Billing.CreditLine.refuse~Dispatch.Shipment.dispatch' &&
            identity.includes('|admission|') &&
            decodeURIComponent(identity).includes('MarkOrderShippedOnDispatch');
        const before = (await ledgerRows(args, '--record', ledger)).filter(inExample);
        expect(before.length).toBeGreaterThan(0);
        await writeFile(file, model);
        const after = (await ledgerRows(args, '--asked', ledger)).filter(inExample);
        expect(
            after.some(
                (row) =>
                    !before.some((prior) => prior.identity === row.identity) &&
                    before.some((prior) => prior.text === row.text) &&
                    row.annotation === 'previously recorded, still open',
            ),
        ).toBe(true);
        expect((await run(...args, '--asked', ledger)).out.join('\n')).toMatch(
            /Same wording as an earlier sheet \(sheet 1, row \d+\); identity changed by binding status \/ route\./,
        );
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('a base deferral leaves new HoldOnOrderCancelled questions open and revisit keeps one prompt per order', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-undecided-hold-'));
    const ordering = join(root, 'ordering.dt');
    const dispatch = join(root, 'dispatch.dt');
    const topic = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
    const args = ['-r', root, 'ask'];
    const base = [...args, '--base', 'HEAD'];
    const ledger = join(root, 'asked.json');
    const declaration = `context Ordering {
  undecided ShipAfterCancel {
    between Order.cancel -> Dispatch.Shipment.dispatch
    about admission, followUpFailure
    said "No decision." on 2026-12-03
  }
}
`;
    const original = SHIPMENT.replace('command dispatch()', 'command dispatch() "Send shipment"')
        .replace('    state Cancelled', '    state Cancelled\n    state Held')
        .replace('    command cancel()', '    command hold() Requested -> Held\n    command cancel()');
    const changed = original.replace(
        '  policy CancelShipment',
        '  policy HoldOnOrderCancelled when Ordering.OrderCancelled -> Shipment.hold\n  policy CancelShipment',
    );
    const prompt = 'After “cancel”, may “Send shipment” still go ahead, and what should happen if both succeed?';
    const holdRow = ({ identity, topic: rowTopic }: LedgerRow) => rowTopic === topic && decodeURIComponent(identity).includes('Dispatch.HoldOnOrderCancelled');
    const kind = (row: LedgerRow, value: string) => row.identity.startsWith(`dtq/1|${value}|`);
    try {
        await writeFile(ordering, ORDER);
        await writeFile(dispatch, original.replace(' "Send shipment"', ''));
        const repo = commitBaseline(root);
        await writeFile(dispatch, changed);
        await writeFile(ordering, ORDER + declaration.replace('admission, followUpFailure', 'admission'));
        const ungated = (await run(...base)).out.join('\n');
        expect(ungated.split(prompt)).toHaveLength(2);
        expect(ungated).toContain('New identities:');

        await writeFile(dispatch, original.replace(' "Send shipment"', ''));
        await writeFile(ordering, ORDER + declaration);
        repo.git('add', 'ordering.dt');
        repo.commit('record deferral');
        await writeFile(dispatch, original);
        const first = await ledgerRows(base, '--revisit', '--record', ledger);
        expect(first.some(({ topic: rowTopic }) => rowTopic === topic)).toBe(true);
        await writeFile(dispatch, changed);
        const rows = await ledgerRows(base, '--asked', ledger);
        const newRows = rows.filter(holdRow);
        for (const type of ['admission', 'previewDelivery']) {
            const row = newRows.find((row) => kind(row, type) && row.annotation === 'new');
            expect(row).toBeDefined();
            expect(row?.deferredBy).toBeUndefined();
        }
        expect(newRows.some((row) => kind(row, 'outcome') && row.annotation === 'new' && first.some(({ text }) => text === row.text))).toBe(true);
        const text = (await run(...base, '--asked', ledger)).out.join('\n');
        expect(text).toContain('## Deferred by the requester');
        expect(text).toMatch(/undecided ShipAfterCancel does not cover #\d+: the change created it — ask it/);
        const revisit = await ledgerRows(base, '--revisit');
        expect(new Set(revisit.map(({ identity }) => identity)).size).toBe(revisit.length);
        expect(revisit.map(({ identity }) => identity)).toEqual(expect.arrayContaining(rows.map(({ identity }) => identity)));
        const revisitText = (await run(...base, '--revisit')).out.join('\n');
        expect(revisitText.match(/^\d+\. “Send shipment” \/ “cancel”/gm)).toHaveLength(1);
        expect(revisitText.split(prompt)).toHaveLength(2);
        expect(revisitText).not.toContain('## Deferred by the requester');

        await writeFile(dispatch, original);
        repo.git('add', 'dispatch.dt');
        repo.commit('label shipment dispatch');
        await writeFile(dispatch, changed);
        const scoped = await ledgerRows(base);
        const expanded = await ledgerRows(base, '--revisit');
        expect(expanded.length).toBeGreaterThan(scoped.length);
        expect(expanded.map(({ identity }) => identity)).toEqual(expect.arrayContaining(scoped.map(({ identity }) => identity)));
        const expandedText = (await run(...base, '--revisit')).out.join('\n');
        expect(expandedText.match(/^\d+\. “Send shipment” \/ “cancel”/gm)).toHaveLength(1);
        expect(expandedText.split(prompt)).toHaveLength(2);

        const narrowed = declaration.replace('about admission, followUpFailure', 'about followUpFailure step Dispatch.CancelShipmentOnOrderCancelled');
        await writeFile(ordering, ORDER + narrowed + narrowed.replace('ShipAfterCancel', 'AlsoAfterCancel'));
        const selected = (await ledgerRows(args)).filter((row) => row.topic === topic && kind(row, 'previewDelivery'));
        expect(selected.some(({ deferredBy }) => deferredBy?.name === 'ShipAfterCancel')).toBe(true);
        expect(selected.filter(holdRow)).not.toHaveLength(0);
        expect(selected.filter(holdRow).every(({ deferredBy }) => !deferredBy)).toBe(true);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
