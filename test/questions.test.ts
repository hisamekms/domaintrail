import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliDeps, runCli } from '@domaintrail/dt';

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

async function expectReportSchema(report: Record<string, unknown>) {
    const schema = JSON.parse(await readFile(join(import.meta.dir, '../schema/questions.schema.json'), 'utf8'));
    const expectKeys = (value: object, shape: { required: string[]; properties: object }) => {
        for (const key of shape.required ?? []) expect(value).toHaveProperty(key);
        for (const key of Object.keys(value)) expect(Object.keys(shape.properties)).toContain(key);
    };
    const reportSchema = schema.definitions.report;
    if ('items' in report) {
        expectKeys(report, schema.definitions.sheet);
        for (const item of report.items as { topic: object; questions: string[] }[]) {
            const itemSchema = schema.definitions.sheet.properties.items.items;
            expectKeys(item, itemSchema);
            expectKeys(item.topic, schema.definitions.topic);
            expect(item.questions).toHaveLength(2);
        }
        return;
    }
    expectKeys(report, reportSchema);
    expectKeys(report.totals as object, reportSchema.properties.totals);
    for (const change of (report.topicChanges ?? []) as object[]) expectKeys(change, reportSchema.properties.topicChanges.items);
    const questionSchema = schema.definitions.question;
    const checkQuestion = (question: {
        topic: object;
        initiators: { competing: object; emitting?: object };
        ask: object;
        pairs: object[];
        emittedBy: object[];
        touchedBy?: { kind: string }[];
    }) => {
        expectKeys(question, questionSchema);
        expectKeys(question.topic, schema.definitions.topic);
        expectKeys(question.initiators, questionSchema.properties.initiators);
        expectKeys(question.initiators.competing, schema.definitions.commandRef);
        if (question.initiators.emitting) expectKeys(question.initiators.emitting, schema.definitions.commandRef);
        expectKeys(question.ask, questionSchema.properties.ask);
        for (const pair of question.pairs) expectKeys(pair, questionSchema.properties.pairs.items);
        for (const emitter of question.emittedBy) expectKeys(emitter, questionSchema.properties.emittedBy.items);
        for (const reason of question.touchedBy ?? []) {
            const reasonSchema = questionSchema.properties.touchedBy.items;
            expectKeys(reason, reasonSchema);
            expect(reasonSchema.properties.kind.enum).toContain(reason.kind);
        }
    };
    for (const question of report.questions as Parameters<typeof checkQuestion>[0][]) checkQuestion(question);
    for (const gone of (report.gone ?? []) as { question: Parameters<typeof checkQuestion>[0]; reason: string }[]) {
        expectKeys(gone, reportSchema.properties.gone.items);
        expect(gone.reason).toBe(reportSchema.properties.gone.items.properties.reason.const);
        checkQuestion(gone.question);
    }
}

test('dt questions shows both orders until the model removes the conflict', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-questions-'));
    try {
        await writeFile(join(root, 'ordering.dt'), ORDER);
        const shipment = join(root, 'dispatch.dt');
        await writeFile(shipment, SHIPMENT);
        const args = ['-r', root, 'questions'];
        const listed = await run(...args);
        expect(listed.code).toBe(0);
        expect(listed.err).toEqual([]);
        expect(listed.out[0]).toBe('“dispatch” / “cancel” [Dispatch.Shipment.dispatch~Ordering.Order.cancel]');
        const listing = listed.out.join('\n');
        expect(listing).toContain('Suppose “dispatch” has already been done. Should “cancel” still be allowed then?');
        expect(listing).toContain('Suppose “cancel” has already been done.');
        expect(listing).not.toContain('called directly');
        expect(listed.out).toContain('  findings:');
        const scenario = listed.out.find((line) => line.includes('from “Requested” to “Dispatched” [Requested -> Dispatched]'))!.trim();
        expect((await run(...args, '--fail-on-topics')).code).toBe(1);
        const json = await run(...args, '--json');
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
            ask: {
                competingFirst:
                    'Suppose “dispatch” has already been done. Should “cancel” still be allowed then? If so, the follow-up step “cancel” for “cancel” cannot run if “dispatch” has already been done. What should happen instead?',
                eventFirst:
                    'Suppose “cancel” has already been done. The follow-up step “cancel” for “cancel” has yet to finish. Should “dispatch” still be allowed then? If so, what should the final outcome be?',
            },
        };
        const report = JSON.parse(json.out[0]!);
        await expectReportSchema(report);
        expect(report).toEqual({ questions: [question], totals: { topics: 1, scenarios: 1 } });
        const sheet = JSON.parse((await run(...args, '--ask', '--json')).out[0]!);
        await expectReportSchema(sheet);
        expect(sheet.items).toEqual([{ topic: question.topic, questions: Object.values(question.ask) }]);
        expect((await run('-r', root, 'check')).out).toEqual(['2 file(s) checked: 0 error(s), 0 warning(s).']);

        await writeFile(shipment, SHIPMENT.replace('Requested -> Cancelled', 'Requested | Dispatched -> Cancelled'));
        const clean = await run(...args, '--json', '--fail-on-topics');
        expect(clean.code).toBe(0);
        expect(JSON.parse(clean.out[0]!)).toEqual({ questions: [], totals: { topics: 0, scenarios: 0 } });
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt questions uses the declared business labels alongside the model names', async () => {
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
        const listed = await run('-r', root, 'questions');
        expect(listed.err).toEqual([]);
        expect(listed.out[0]).toContain('“Send parcel” / “Cancel order”');
        const listing = listed.out.join('\n');
        expect(listing).toContain('“Send parcel” / “Revoke order”');
        expect(listing).toContain('“Cancel the parcel after order cancellation” [Dispatch.CancelShipmentOnOrderCancelled]  dispatch.dt:12');
        expect(listing).toContain('“Send parcel” [Dispatch.Shipment.dispatch] moves “Parcel” from “Awaiting dispatch” to “With carrier”');
        expect(listing).toContain(
            '“Purchase order” [Ordering.Order] via “Cancel order” [cancel] emits “Order cancelled” when Placed -> Cancelled or “Revoke order” [revoke]',
        );
        expect(listed.out[1]).toContain('Should “Cancel order” still be allowed then?');
        expect(listed.out[1]).toEndWith(
            'the follow-up step “Cancel shipment” for “Cancel order” cannot run if “Send parcel” has already been done. What should happen instead?',
        );
        expect(listing).toContain('also in topic Dispatch.Shipment.dispatch~Ordering.Order.revoke');
        expect(listing).toContain('also in topic Dispatch.Shipment.dispatch~Ordering.Order.cancel');
        expect(listed.out.at(-1)).toStartWith('2 topics, 1 scenario');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt questions reports kinds and competing-command policies without an emitter', async () => {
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
        const args = ['-r', root, 'questions'];
        const listed = await run(...args);
        expect(listed.err).toEqual([]);
        expect(listed.out.join('\n')).toContain(
            '“pick” [Jobs.Job.pick; run by Jobs.PickJob] moves “Job” from “Queued” to “Picked” [kind Local: Queued -> Picked]',
        );
        expect(listed.out.join('\n')).toContain('No modeled emitter.');
        expect(listed.out.join('\n')).toContain('Should “Timeout” still be allowed then?');
        const output = JSON.parse((await run(...args, '--json')).out[0]!);
        await expectReportSchema(output);
        expect(output.questions.find(({ policy }: { policy: string }) => policy === 'Jobs.AbortJob').pairs).toEqual([
            { kind: 'Local', from: 'Queued', to: 'Picked', acceptedStates: ['Queued'] },
        ]);

        await writeFile(file, source.replace('event Timeout', 'event Timeout\n  event Ready').replace('\n}', '\n  policy PickReady when Ready -> Job.pick\n}'));
        expect((await run(...args)).out.join('\n')).toContain('run by Jobs.PickJob, Jobs.PickReady');

        const commonPick = source
            .replace('command abort()', 'state Started\n    command abort()\n    command pick()')
            .replace('command pick() {', 'on pick {')
            .replace(
                'on abort { outcome aborted: Queued | Picked',
                'on pick { outcome started: Queued | Picked -> Started }\n      on abort { outcome aborted: Queued | Picked',
            );
        await writeFile(file, commonPick);
        const multipleKinds = await run(...args);
        expect(multipleKinds.err).toEqual([]);
        expect(multipleKinds.out.join('\n')).toContain('[kind Local: Queued -> Picked]');
        expect(multipleKinds.out.join('\n')).toContain('[kind Remote: Queued -> Started]');
        expect(multipleKinds.out.join('\n')).toContain('[kind Remote: Picked -> Started]');
        const multipleKindsJson = JSON.parse((await run(...args, '--json')).out[0]!);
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
    expect((await run('--help')).out.join('\n')).toContain('questions');
    const help = (await run('questions', '--help')).out.join('\n');
    expect(help).toContain('Exit codes: 0 on success, 1 for topics in scope with --fail-on-topics, 2 for errors.');
    for (const option of ['--ask', '--base', '--fail-on-topics', '--json', '--lang']) expect(help).toContain(option);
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

test('dt questions --base reports new, gone and touched scenarios from working tree edits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-base-questions-'));
    try {
        const shipment = join(root, 'dispatch.dt');
        await writeFile(join(root, 'ordering.dt'), ORDER);
        await writeFile(shipment, withPolicies(policy('Untouched'), policy('Gone'), policy('Touched')));
        commitBaseline(root);
        const args = ['-r', root, 'questions'];
        const base = [...args, '--base', 'HEAD'];
        const unchanged = await run(...base, '--json', '--fail-on-topics');
        expect(unchanged.code).toBe(0);
        expect(JSON.parse(unchanged.out[0]!)).toEqual({
            base: 'HEAD',
            questions: [],
            gone: [],
            totals: { topics: 0, scenarios: 0 },
            topicChanges: [],
        });
        expect((await run(...base, '--ask')).out).toEqual(['No topics to review.']);
        expect((await run(...args, '--fail-on-topics')).code).toBe(1);

        await writeFile(
            shipment,
            withPolicies(policy('Untouched'), policy('Touched').replace('Touched when', 'Touched "Changed label" when'), policy('Added')),
        );
        const output = await run(...base, '--json', '--fail-on-topics');
        expect(output.code).toBe(1);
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
        expect(diff.totals).toEqual({ topics: 1, scenarios: 3 });
        const text = (await run(...base)).out.join('\n');
        expect(text).toContain('[touched: policy Dispatch.Touched changed] “Changed label” [Dispatch.Touched]');
        expect(text).toContain('Gone (model changed): Dispatch.Gone');
        expect(text).toContain('Dispatch.Untouched');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt questions --base separates introduced and existing topics in both languages', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-scoped-questions-'));
    try {
        await writeFile(join(root, 'ordering.dt'), ORDER);
        const shipment = join(root, 'dispatch.dt');
        await writeFile(shipment, SHIPMENT);
        commitBaseline(root);
        await writeFile(shipment, SHIPMENT.replace('    command cancel()', '    command reroute() Requested -> Dispatched\n    command cancel()'));
        const args = ['-r', root, 'questions', '--base', 'HEAD'];
        const introduced = 'Dispatch.Shipment.reroute~Ordering.Order.cancel';
        const existing = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
        for (const [lang, newHeading, existingHeading, intro] of [
            ['en', 'Introduced by this change', 'Existing topics this change affects', 'Ask every item below, including existing topics'],
            ['ja', '今回の変更で新たに生じたトピック', '今回の変更が影響する既存のトピック', '既存のトピックも含め、以下のすべての項目を質問してください'],
        ]) {
            for (const mode of [[], ['--ask']]) {
                const { code, out, err } = await run(...args, ...mode, '--lang', lang, '--fail-on-topics');
                expect(code).toBe(1);
                expect(err).toEqual([]);
                const [before, after] = out.join('\n').split(existingHeading);
                expect(before).toContain(newHeading);
                expect(before).toContain(introduced);
                expect(before).not.toContain(existing);
                expect(after).toContain(existing);
                expect(after).not.toContain(introduced);
                if (mode.length) {
                    expect(out[0]).toContain(intro);
                    expect(before).toContain('1. ');
                    expect(after).toContain('2. ');
                }
            }
        }
        const sheet = JSON.parse((await run(...args, '--ask', '--json')).out[0]!);
        await expectReportSchema(sheet);
        expect(sheet.items.map(({ topic }: { topic: { id: string; scope: string } }) => [topic.id, topic.scope])).toEqual([
            [introduced, 'introduced'],
            [existing, 'existing'],
        ]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt questions --base touches scenarios for emitter, competing and target declaration changes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-touched-questions-'));
    try {
        const ordering = join(root, 'ordering.dt');
        const shipment = join(root, 'dispatch.dt');
        await writeFile(ordering, ORDER);
        await writeFile(shipment, SHIPMENT);
        commitBaseline(root);
        const args = ['-r', root, 'questions', '--base', 'HEAD', '--fail-on-topics'];
        for (const [order, dispatch, kind, name, command] of [
            [ORDER.replace('command cancel()', 'command cancel() "Cancel order"'), SHIPMENT, 'emitter', 'Ordering.Order', 'cancel'],
            [ORDER, SHIPMENT.replace('command dispatch()', 'command dispatch() "Dispatch"'), 'target', 'Dispatch.Shipment', 'dispatch'],
            [ORDER, SHIPMENT.replace('command cancel()', 'command cancel() "Cancel shipment"'), 'target', 'Dispatch.Shipment', 'cancel'],
            [ORDER.replace('      emits OrderCancelled\n', ''), SHIPMENT, 'emitter', 'Ordering.Order', 'cancel'],
        ] as const) {
            await writeFile(ordering, order);
            await writeFile(shipment, dispatch);
            const result = await run(...args);
            expect(result.code).toBe(1);
            expect(result.err).toEqual([]);
            expect(result.out.join('\n')).toContain(`[touched: aggregate ${name} changed (command ${command})]`);
            const report = JSON.parse((await run(...args, '--json')).out[0]!);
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
        expect(formattingOnly.out).toContain('No topics to review.');
        await rm(ordering);
        await rm(shipment);
        const removed = await run(...args);
        expect(removed.code).toBe(0);
        expect(removed.out.some((line) => line.startsWith('Gone (model changed): Dispatch.CancelShipmentOnOrderCancelled'))).toBe(true);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt questions --base compares whole target and emitter aggregates and ignores unrelated aggregates', async () => {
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
        const args = ['-r', root, 'questions', '--base', 'HEAD', '--fail-on-topics'];

        await writeFile(shipment, dispatch.replace('command register(id: DepotId)', 'command register(id: DepotId) "Register depot"'));
        const unrelated = await run(...args, '--json');
        expect(unrelated.code).toBe(0);
        expect(unrelated.err).toEqual([]);
        expect(JSON.parse(unrelated.out[0]!)).toMatchObject({ questions: [], totals: { topics: 0, scenarios: 0 } });

        await writeFile(shipment, dispatch.replace('command request(id: ShipmentId)', 'command request(id: ShipmentId) "Request shipment"'));
        const targetOnly = await run(...args);
        expect(targetOnly.code).toBe(1);
        expect(targetOnly.err).toEqual([]);
        expect(targetOnly.out.join('\n')).toContain('[touched: aggregate Dispatch.Shipment changed]');
        const weakSheet = (await run(...args, '--ask')).out.join('\n');
        expect(weakSheet).toContain('## Existing topics this change affects');
        expect(weakSheet).toContain('This change touched “Shipment”.');
        expect(weakSheet).not.toContain('affected: weak');

        await writeFile(ordering, ORDER.replace('state Placed', 'state Placed "Order placed"'));
        const both = await run(...args, '--json');
        expect(both.code).toBe(1);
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

test('dt questions --base orders strong before weak', async () => {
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
        const args = ['-r', root, 'questions', '--base', base];
        const strong = 'Dispatch.Shipment.dispatch~Ordering.Order.cancelAgain';
        const weak = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
        const sheet = await run(...args, '--ask', '--fail-on-topics');
        expect(sheet.code).toBe(1);
        expect(sheet.err).toEqual([]);
        const [strongSection, weakSection] = sheet.out.join('\n').split('2. ');
        expect(strongSection).toContain('## Existing topics this change affects\n\n');
        expect(strongSection).toContain(`(ref: ${strong})`);
        expect(strongSection).toContain('“注文を取り消す” changed.');
        expect(strongSection).not.toContain('affected: strong');
        expect(weakSection).toContain(`(ref: ${weak})`);
        expect(weakSection).toContain('This change touched “注文”.');
        const japanese = (await run(...args, '--ask', '--lang', 'ja')).out.join('\n');
        expect(japanese).toContain('「注文を取り消す」が変わりました。');
        expect(japanese).toContain('今回の変更は「注文」に関係します。');
        const report = JSON.parse((await run(...args, '--json')).out[0]!);
        expect(report.questions.map(({ topic }: { topic: { id: string; affected: { tier: string } } }) => [topic.id, topic.affected.tier])).toEqual([
            [strong, 'strong'],
            [weak, 'weak'],
        ]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt questions --base reports missing repositories and revisions as exit 2', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-base-errors-'));
    try {
        const args = ['-r', root, 'questions', '--base', 'does-not-exist'];
        const outside = await run(...args);
        expect(outside.code).toBe(2);
        expect(outside.err.join('\n')).toContain('--base requires a Git repository');
        await writeFile(join(root, 'dispatch.dt'), SHIPMENT);
        commitBaseline(root);
        const unknown = await run(...args);
        expect(unknown.code).toBe(2);
        expect(unknown.err.join('\n')).toContain("Unknown Git revision 'does-not-exist'");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt questions --base exits 2 when the model at the ref has a syntax error', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-base-syntax-'));
    try {
        const dispatch = join(root, 'dispatch.dt');
        await writeFile(join(root, 'ordering.dt'), ORDER);
        await writeFile(dispatch, 'context Dispatch {');
        commitBaseline(root);
        await writeFile(dispatch, SHIPMENT);
        const result = await run('-r', root, 'questions', '--base', 'HEAD', '--fail-on-topics');
        expect(result.code).toBe(2);
        expect(result.out).toEqual([]);
        expect(result.err.join('\n')).toContain("The model at 'HEAD' has syntax errors");
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt questions --base matches workspace-relative sources in a repository subdirectory', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-base-subdir-'));
    try {
        const workspace = join(root, 'workspace');
        await mkdir(workspace);
        await writeFile(join(root, 'dispatch.dt'), 'context Outside {');
        await writeFile(join(workspace, 'domaintrail.jsonc'), '{"language":1,"sources":["*.dt","*.dtes","*.model"]}');
        await writeFile(join(workspace, 'before.dtes'), 'This is outside the model analysis.');
        await writeFile(join(workspace, 'notes.model'), 'This is outside the model analysis, too.');
        await writeFile(join(workspace, 'ordering.dt'), ORDER);
        await writeFile(join(workspace, 'dispatch.dt'), SHIPMENT);
        commitBaseline(root);

        const args = ['-r', workspace, 'questions', '--base', 'HEAD', '--json', '--fail-on-topics'];
        const unchanged = await run(...args);
        expect(unchanged.code).toBe(0);
        expect(unchanged.err).toEqual([]);
        expect(JSON.parse(unchanged.out[0]!)).toMatchObject({ questions: [], gone: [], totals: { topics: 0, scenarios: 0 } });

        await writeFile(join(workspace, 'ordering.dt'), ORDER.replace('command cancel()', 'command cancel() "Cancel order"'));
        const edited = await run(...args);
        expect(edited.code).toBe(1);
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
        const args = ['-r', root, 'questions'];
        const report = await run(...args);
        expect(report.code).toBe(0);
        expect(report.err).toEqual([]);
        expect(report.out.join('\n')).toMatchSnapshot('shop report');

        const ask = await run(...args, '--ask');
        expect(ask.code).toBe(0);
        expect(ask.err).toEqual([]);
        expect(ask.out.join('\n')).toMatchSnapshot('ask sheet');
        const sheet = JSON.parse((await run(...args, '--ask', '--json')).out[0]!);
        await expectReportSchema(sheet);
        expect(sheet.items).toHaveLength(1);
        expect(sheet.items[0].questions[0]).toContain('The follow-up step “Mark order shipped” for “Dispatch shipment” has yet to finish.');
        const ja = await run(...args, '--ask', '--lang', 'ja');
        expect(ja.code).toBe(0);
        expect(ja.out.join('\n')).toMatchSnapshot('Japanese ask sheet');
        expect(JSON.parse((await run(...args, '--lang', 'ja', '--json')).out[0]!).questions[0].ask.eventFirst).toContain('後続処理');
        expect((await run(...args, '--lang', 'fr')).code).toBe(2);

        const withExtraStep = order
            .replace('    command ship()', '    command recordDispatch() "Record dispatch" Placed -> Shipped\n    command ship()')
            .replace('\n}', '\n  policy RecordDispatch when Dispatch.ShipmentDispatched -> Order.recordDispatch\n}');
        const withExtraCancellation = dispatch
            .replace('    command cancel()', '    command voidRequest() "Void request" Requested -> Cancelled\n    command cancel()')
            .replace('\n}', '\n  policy VoidRequest when Ordering.OrderCancelled -> Shipment.voidRequest\n}');
        await writeFile(join(root, 'ordering.dt'), withExtraStep);
        await writeFile(join(root, 'dispatch.dt'), withExtraCancellation);
        const merged = await run(...args, '--ask', '--lang', 'ja');
        expect(merged.err).toEqual([]);
        expect(merged.out.join('\n')).toMatchSnapshot('Japanese ask sheet with two follow-up lists');
        const mergedSheet = JSON.parse((await run(...args, '--ask', '--json')).out[0]!);
        const [first] = mergedSheet.items[0].questions;
        expect(first.match(/If so/g)).toHaveLength(1);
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
        const related = (await run(...args)).out.join('\n');
        expect(related).toContain('related: Dispatch.Shipment.dispatch~Ordering.Order.cancel');
        expect(related).toContain('related: Dispatch.Shipment.dispatch~Ordering.Order.refuseCredit');
        const relatedSheet = await run(...args, '--ask', '--lang', 'ja');
        expect(relatedSheet.out).toContain('   - 関連: 1');
        expect(relatedSheet.out).toContain('   - 関連: 2');
        expect(relatedSheet.out.filter((line) => line.includes('関連:')).every((line) => /^\s*- 関連: \d+$/.test(line))).toBe(true);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt questions --base reports traced policy edits and maps old topic IDs when tracing changes', async () => {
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
        const args = ['-r', root, 'questions', '--base', base];
        const oldTopic = 'Ordering.Order.cancel~Ordering.Order.release';
        const newTopic = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
        await writeFile(shipment, dispatch.replace('DispatchWhenReady when', 'DispatchWhenReady "Dispatch when ready" when'));
        const touched = JSON.parse((await run(...args, '--json')).out[0]!);
        expect(touched.questions[0].touchedBy).toEqual([{ kind: 'policy', name: 'Dispatch.DispatchWhenReady' }]);
        expect((await run(...args, '--ask')).out.join('\n')).toContain('“dispatch” can also be called directly, not only after “release”.');

        await writeFile(shipment, dispatch.replace('\n}', '\n  policy DispatchWhenCancelled when Ordering.OrderCancelled -> Shipment.dispatch\n}'));
        const rekeyed = JSON.parse((await run(...args, '--json')).out[0]!);
        await expectReportSchema(rekeyed);
        expect(rekeyed.topicChanges).toEqual([]);
        const introduced = rekeyed.questions.find(({ topic }: { topic: { id: string } }) => topic.id === newTopic)?.topic;
        expect(introduced).toMatchObject({ scope: 'introduced' });
        expect(introduced).not.toHaveProperty('renamedFrom');
        for (const mode of [[], ['--ask']]) {
            const text = (await run(...args, ...mode)).out.join('\n');
            expect(text.split('Existing topics this change affects')[0]).toContain(newTopic);
            expect(text).not.toContain('renamed from');
        }
        await writeFile(shipment, SHIPMENT);
        const renamed = JSON.parse((await run(...args, '--json')).out[0]!);
        expect(renamed.topicChanges).toEqual([{ from: oldTopic, to: newTopic }]);
        expect(renamed.questions[0].topic).toMatchObject({ scope: 'existing', renamedFrom: [oldTopic], affected: { tier: 'strong' } });
        expect((await run(...args)).out.join('\n')).toContain(`${oldTopic} → ${newTopic}`);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt questions describes a shared initiator and emitter as two calls to the same action', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-self-topic-'));
    try {
        await writeFile(join(root, 'ordering.dt'), ORDER);
        await writeFile(
            join(root, 'dispatch.dt'),
            SHIPMENT.replace('command dispatch() Requested -> Dispatched', 'command dispatch() Requested -> Dispatched emits Ordering.OrderCancelled'),
        );
        const ask = (await run('-r', root, 'questions', '--ask')).out.join('\n');
        expect(ask).toContain('Suppose two “dispatch” actions happen at once.');
        expect(ask).toContain('Should both be allowed?');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
