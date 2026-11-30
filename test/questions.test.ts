import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliDeps, runCli } from '@domaintrail/dt';
import { check, generateFromAnalysis } from './helpers.js';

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
const reason = 'Dispatched shipments go through returns';
const ANSWERED = SHIPMENT.replace('Shipment.cancel\n', `Shipment.cancel {\n    after dispatch: accept "${reason}"\n  }\n`);

async function run(...args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(args, { out: (line) => out.push(line), err: (line) => err.push(line) }, cliDeps());
    return { code, out, err };
}

async function expectReportSchema(report: Record<string, unknown>) {
    const schema = JSON.parse(await readFile(join(import.meta.dir, '../schema/questions.schema.json'), 'utf8'));
    const expectKeys = (value: object, shape: { required: string[]; properties: object }) => {
        for (const key of shape.required) expect(value).toHaveProperty(key);
        for (const key of Object.keys(value)) expect(Object.keys(shape.properties)).toContain(key);
    };
    expectKeys(report, schema);
    expectKeys(report.totals as object, schema.properties.totals);
    expectKeys((report.totals as { answers: object }).answers, schema.properties.totals.properties.answers);
    const questionSchema = schema.definitions.question;
    const checkAnswer = (answer: { kind: string }) => expectKeys(answer, schema.definitions.answer.oneOf[answer.kind === 'compensate' ? 1 : 0]);
    const checkQuestion = (question: {
        ask: object;
        pairs: object[];
        emittedBy: object[];
        answer?: { kind: string };
        previousAnswer?: { kind: string };
        touchedBy?: { kind: string }[];
    }) => {
        expectKeys(question, questionSchema);
        expectKeys(question.ask, questionSchema.properties.ask);
        for (const pair of question.pairs) expectKeys(pair, questionSchema.properties.pairs.items);
        for (const emitter of question.emittedBy) expectKeys(emitter, questionSchema.properties.emittedBy.items);
        for (const reason of question.touchedBy ?? []) {
            const reasonSchema = questionSchema.properties.touchedBy.items;
            expectKeys(reason, reasonSchema);
            expect(reasonSchema.properties.kind.enum).toContain(reason.kind);
        }
        if (question.answer) checkAnswer(question.answer);
        if (question.previousAnswer) checkAnswer(question.previousAnswer);
    };
    for (const question of report.questions as Parameters<typeof checkQuestion>[0][]) checkQuestion(question);
    for (const gone of (report.gone ?? []) as { question: Parameters<typeof checkQuestion>[0]; reason: string }[]) {
        expectKeys(gone, schema.properties.gone.items);
        expect(gone.reason).toBe(schema.properties.gone.items.properties.reason.const);
        checkQuestion(gone.question);
    }
}

test('dt questions shows an open scenario and then a one-line answer once it is answered', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-questions-'));
    try {
        await writeFile(join(root, 'ordering.dt'), ORDER);
        const shipment = join(root, 'dispatch.dt');
        await writeFile(shipment, SHIPMENT);
        const args = ['-r', root, 'questions'];
        const listed = await run(...args);
        expect(listed.code).toBe(0);
        expect(listed.err).toEqual([]);
        expect(listed.out).toEqual([
            '“CancelShipmentOnOrderCancelled” [Dispatch.CancelShipmentOnOrderCancelled]  dispatch.dt:12',
            expect.stringContaining(
                'from “Requested” to “Dispatched” [Requested -> Dispatched] before “OrderCancelled” [Ordering.OrderCancelled] is emitted, or between the event and the delivery of “cancel”',
            ),
            expect.stringContaining('After “dispatch”, with “Shipment” now “Dispatched”, may “cancel” on “Order” still succeed? (b)'),
            '  Answer (b) in the model: after dispatch: accept "…" | prevent "…" | compensate by <Policy>',
            expect.stringContaining('the target aggregate’s fact passed as a parameter'),
            expect.stringContaining('1 open, 0 answered (0 accept, 0 prevent, 0 compensate) in 1 policy.'),
        ]);
        expect((await run(...args, '--fail-on-open')).code).toBe(1);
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
            file: 'dispatch.dt',
            line: 12,
            policyLabel: 'CancelShipmentOnOrderCancelled',
            scenario: listed.out[1]!.replace('  Scenario: ', ''),
            ask: {
                emitting: 'After “dispatch”, with “Shipment” now “Dispatched”, may “cancel” on “Order” still succeed?',
                rejected: 'If so, what should happen when “cancel” is rejected?',
            },
        };
        const unanswered = JSON.parse(json.out[0]!);
        await expectReportSchema(unanswered);
        expect(unanswered).toEqual({
            questions: [question],
            totals: { policies: 1, answered: 0, open: 1, untouchedOpen: 0, answers: { accept: 0, prevent: 0, compensate: 0 } },
        });
        expect((await run('-r', root, 'check')).out).toEqual(['2 file(s) checked: 0 error(s), 0 warning(s).']);

        await writeFile(shipment, ANSWERED);
        const defaultListing = await run(...args, '--fail-on-open');
        expect(defaultListing.code).toBe(0);
        expect(defaultListing.out).toEqual([
            `Dispatch.CancelShipmentOnOrderCancelled  dispatch.dt:12  after dispatch: answered (accept): "${reason}"; confirm with the requester if it is a business decision.`,
            expect.stringContaining('0 open, 1 answered (1 accept, 0 prevent, 0 compensate) in 1 policy.'),
        ]);
        expect((await run(...args, '--open')).out).toEqual([defaultListing.out[1]!]);
        expect((await run(...args, '--all')).out[3]).toContain(`after dispatch: accept "${reason}";`);
        const answered = JSON.parse((await run(...args, '--json')).out[0]!);
        await expectReportSchema(answered);
        expect(answered).toEqual({
            questions: [{ ...question, answer: { kind: 'accept', reason } }],
            totals: { policies: 1, answered: 1, open: 0, untouchedOpen: 0, answers: { accept: 1, prevent: 0, compensate: 0 } },
        });
        expect(JSON.parse((await run(...args, '--open', '--json')).out[0]!)).toEqual({ ...answered, questions: [] });

        const generated = generateFromAnalysis(await check({ 'ordering.dt': ORDER, 'dispatch.dt': ANSWERED }));
        expect(generated.map(({ content }) => content).join('\n')).toContain(` * After dispatch: accepted — ${reason}.\n`);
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
        expect(listed.out[0]).toBe('“Cancel the parcel after order cancellation” [Dispatch.CancelShipmentOnOrderCancelled]  dispatch.dt:12');
        expect(listed.out[1]).toContain('“Send parcel” [Dispatch.Shipment.dispatch] moves “Parcel” from “Awaiting dispatch” to “With carrier”');
        expect(listed.out[1]).toContain(
            '“Purchase order” [Ordering.Order] via “Cancel order” [cancel] emits “Order cancelled” when Placed -> Cancelled or “Revoke order” [revoke]',
        );
        expect(listed.out[2]).toContain('with “Parcel” now “With carrier”, may “Cancel order” or “Revoke order” on “Purchase order” still succeed?');
        expect(listed.out[2]).toEndWith('what should happen when “Cancel shipment” is rejected?');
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
        expect(listed.out[1]).toContain('“pick” [Jobs.Job.pick; run by Jobs.PickJob] moves “Job” from “Queued” to “Picked” [kind Local: Queued -> Picked]');
        expect(listed.out[1]).toContain('No modeled emitter.');
        expect(listed.out[2]).toContain('may the event still occur?');
        const output = JSON.parse((await run(...args, '--json')).out[0]!);
        await expectReportSchema(output);
        expect(output.questions[0].pairs).toEqual([{ kind: 'Local', from: 'Queued', to: 'Picked', acceptedStates: ['Queued'] }]);

        await writeFile(file, source.replace('event Timeout', 'event Timeout\n  event Ready').replace('\n}', '\n  policy PickReady when Ready -> Job.pick\n}'));
        expect((await run(...args)).out[1]).toContain('run by Jobs.PickJob, Jobs.PickReady');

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
        expect(multipleKinds.out[1]).toContain('[kind Local: Queued -> Picked]');
        expect(multipleKinds.out[1]).toContain('[kind Remote: Queued -> Started]');
        expect(multipleKinds.out[1]).toContain('[kind Remote: Picked -> Started]');
        const multipleKindsJson = JSON.parse((await run(...args, '--json')).out[0]!);
        await expectReportSchema(multipleKindsJson);
        expect(multipleKindsJson.questions[0].pairs).toEqual([
            { kind: 'Local', from: 'Queued', to: 'Picked', acceptedStates: ['Queued'] },
            { kind: 'Remote', from: 'Queued', to: 'Started', acceptedStates: ['Queued', 'Picked'] },
            { kind: 'Remote', from: 'Picked', to: 'Started', acceptedStates: ['Queued', 'Picked'] },
        ]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test.each(['.', '!', '?', '。', '！', '？'])('generated policy JSDoc keeps the terminal %s', async (punctuation) => {
    const punctuated = reason + punctuation;
    const dispatch = ANSWERED.replace(reason, punctuated);
    const generated = generateFromAnalysis(await check({ 'ordering.dt': ORDER, 'dispatch.dt': dispatch }));
    expect(generated.map(({ content }) => content).join('\n')).toContain(` * After dispatch: accepted — ${punctuated}\n`);
});

test('both help pages mention policy questions', async () => {
    expect((await run('--help')).out.join('\n')).toContain('questions');
    const help = (await run('questions', '--help')).out.join('\n');
    expect(help).toContain('Exit codes: 0 on success, 1 for open scenarios with --fail-on-open, 2 for errors.');
    expect((await run('questions', '--open', '--all')).code).toBe(2);
    for (const option of ['--open', '--all', '--base', '--fail-on-open', '--json']) expect(help).toContain(option);
});

const policy = (name: string, answer?: string) =>
    `  policy ${name} when Ordering.OrderCancelled -> Shipment.cancel${answer ? ` { after dispatch: ${answer} }` : ''}`;
const withPolicies = (...policies: string[]) => SHIPMENT.replace(policy('CancelShipmentOnOrderCancelled'), policies.join('\n'));

function commitBaseline(root: string) {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
    git('init', '--quiet');
    git('add', '.');
    git('-c', 'user.name=DomainTrail Test', '-c', 'user.email=dt@example.test', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'baseline');
}

test('dt questions --base reports new, gone, touched and answered scenarios from working tree edits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-base-questions-'));
    try {
        const shipment = join(root, 'dispatch.dt');
        await writeFile(join(root, 'ordering.dt'), ORDER);
        await writeFile(
            shipment,
            withPolicies(
                policy('Untouched'),
                policy('Gone'),
                policy('Closed'),
                policy('Touched'),
                policy('TouchedAnswered', 'accept "Existing decision"'),
                policy('Changed', 'accept "Original decision"'),
                policy('Reopened', 'accept "Original decision"'),
            ),
        );
        commitBaseline(root);
        const args = ['-r', root, 'questions'];
        const unchanged = await run(...args, '--base', 'HEAD', '--fail-on-open');
        expect(unchanged.code).toBe(0);
        expect(unchanged.out.at(-1)).toContain('0 open, 0 answered');
        expect(unchanged.out.at(-1)).toContain('(4 other open scenarios not touched since base HEAD; run `dt questions --open` to list them)');
        const unchangedJson = JSON.parse((await run(...args, '--base', 'HEAD', '--json')).out[0]!);
        expect(unchangedJson.totals).toMatchObject({ open: 0, untouchedOpen: 4, answered: 0 });
        expect((await run(...args, '--fail-on-open')).code).toBe(1);

        await writeFile(
            shipment,
            withPolicies(
                policy('Untouched'),
                policy('Closed', 'accept "Closed by requester"'),
                policy('Touched').replace('Touched when', 'Touched "Changed label" when'),
                policy('Added'),
                policy('TouchedAnswered', 'accept "Existing decision"').replace('TouchedAnswered when', 'TouchedAnswered "New label" when'),
                policy('Changed', 'prevent "Revised decision"'),
                policy('Reopened'),
            ),
        );
        const base = [...args, '--base', 'HEAD'];
        const output = await run(...base, '--json', '--fail-on-open');
        expect(output.code).toBe(1);
        expect(output.err).toEqual([]);
        const diff = JSON.parse(output.out[0]!);
        await expectReportSchema(diff);
        expect(diff.base).toBe('HEAD');
        expect(diff.questions).toEqual([
            expect.objectContaining({ policy: 'Dispatch.Touched', change: 'touched', touchedBy: [{ kind: 'policy', name: 'Dispatch.Touched' }] }),
            expect.objectContaining({ policy: 'Dispatch.Added', change: 'new' }),
            expect.objectContaining({ policy: 'Dispatch.Reopened', change: 'reopened', previousAnswer: { kind: 'accept', reason: 'Original decision' } }),
            expect.objectContaining({ policy: 'Dispatch.Closed', change: 'answer-added', answer: { kind: 'accept', reason: 'Closed by requester' } }),
            expect.objectContaining({ policy: 'Dispatch.TouchedAnswered', change: 'touched', answer: { kind: 'accept', reason: 'Existing decision' } }),
            expect.objectContaining({
                policy: 'Dispatch.Changed',
                change: 'answer-changed',
                previousAnswer: { kind: 'accept', reason: 'Original decision' },
                answer: { kind: 'prevent', reason: 'Revised decision' },
            }),
        ]);
        expect(diff.gone).toEqual([{ question: expect.objectContaining({ policy: 'Dispatch.Gone' }), reason: 'model-changed' }]);
        expect(diff.totals).toEqual({ open: 3, untouchedOpen: 1, answered: 3, policies: 6, answers: { accept: 2, prevent: 1, compensate: 0 } });
        const text = (await run(...base)).out.join('\n');
        expect(text).toContain('[touched: policy Dispatch.Touched changed] “Changed label” [Dispatch.Touched]');
        expect(text).toContain('[answered since HEAD] Dispatch.Closed');
        expect(text).toContain('[answer changed] Dispatch.Changed');
        const touchedAnswer = text.split('\n').filter((line) => line.includes('TouchedAnswered'));
        expect(touchedAnswer).toEqual([
            expect.stringMatching(/^\[touched, answered: policy Dispatch\.TouchedAnswered changed\].*confirm the answer still holds\.$/),
        ]);
        expect(text).toContain('(1 other open scenarios not touched since base HEAD; run `dt questions --open` to list them)');
        expect(text).toContain('Gone (model changed): Dispatch.Gone');
        expect(text).not.toContain('Dispatch.Untouched');
        const open = (await run(...base, '--open')).out.join('\n');
        expect(open).not.toContain('Dispatch.Closed');
        expect(open).not.toContain('Dispatch.TouchedAnswered');
        expect(open).not.toContain('Revised decision');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt questions --base touches open scenarios for emitter, competing and target declaration changes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-touched-questions-'));
    try {
        const ordering = join(root, 'ordering.dt');
        const shipment = join(root, 'dispatch.dt');
        await writeFile(ordering, ORDER);
        await writeFile(shipment, SHIPMENT);
        commitBaseline(root);
        const args = ['-r', root, 'questions', '--base', 'HEAD', '--fail-on-open'];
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
            expect(result.out[1]).toStartWith(`[touched: aggregate ${name} changed (command ${command})]`);
            const report = JSON.parse((await run(...args, '--json')).out[0]!);
            expect(report.questions[0].touchedBy).toEqual([{ kind, name, commands: [command] }]);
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
        expect(formattingOnly.out).toHaveLength(2);
        expect(formattingOnly.out.at(-1)).toContain('(1 other open scenarios not touched since base HEAD; run `dt questions --open` to list them)');
        await rm(ordering);
        await rm(shipment);
        const removed = await run(...args);
        expect(removed.code).toBe(0);
        expect(removed.out[1]).toStartWith('Gone (model changed): Dispatch.CancelShipmentOnOrderCancelled');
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
        const args = ['-r', root, 'questions', '--base', 'HEAD', '--fail-on-open'];

        await writeFile(shipment, dispatch.replace('command register(id: DepotId)', 'command register(id: DepotId) "Register depot"'));
        const unrelated = await run(...args, '--json');
        expect(unrelated.code).toBe(0);
        expect(unrelated.err).toEqual([]);
        expect(JSON.parse(unrelated.out[0]!)).toMatchObject({ questions: [], totals: { open: 0, untouchedOpen: 1 } });

        await writeFile(shipment, dispatch.replace('command request(id: ShipmentId)', 'command request(id: ShipmentId) "Request shipment"'));
        const targetOnly = await run(...args);
        expect(targetOnly.code).toBe(1);
        expect(targetOnly.err).toEqual([]);
        expect(targetOnly.out[1]).toStartWith('[touched: aggregate Dispatch.Shipment changed]');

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
        expect(report.totals).toMatchObject({ open: 1, untouchedOpen: 0 });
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
        const result = await run('-r', root, 'questions', '--base', 'HEAD', '--fail-on-open');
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

        const args = ['-r', workspace, 'questions', '--base', 'HEAD', '--json', '--fail-on-open'];
        const unchanged = await run(...args);
        expect(unchanged.code).toBe(0);
        expect(unchanged.err).toEqual([]);
        expect(JSON.parse(unchanged.out[0]!)).toMatchObject({ questions: [], gone: [], totals: { open: 0, untouchedOpen: 1 } });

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
