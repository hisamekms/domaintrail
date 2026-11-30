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

const BLOCKING = 'Blocking topics (--fail-on-open):';
const OPEN_FIX = 'Ask the requester, write the answer into the model (`after K:`), and add the decision trailer.';
const TRAILER_FIX = 'Add the decision trailer.';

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
        for (const item of report.items as { topic: object; questions: string[]; proposals: string[]; confirmation?: { asked?: string } }[]) {
            const itemSchema = schema.definitions.sheet.properties.items.items;
            expectKeys(item, itemSchema);
            expectKeys(item.topic, schema.definitions.topic);
            expect(item.questions).toHaveLength(item.confirmation?.asked ? 0 : 2);
            if (item.confirmation) expectKeys(item.confirmation, itemSchema.properties.confirmation);
        }
        for (const confirmation of (report.confirm ?? []) as { topic: object }[]) {
            expectKeys(confirmation, schema.definitions.sheet.properties.confirm.items);
            expectKeys(confirmation.topic, schema.definitions.topic);
        }
        return;
    }
    expectKeys(report, reportSchema);
    expectKeys(report.totals as object, reportSchema.properties.totals);
    expectKeys((report.totals as { answers: object }).answers, reportSchema.properties.totals.properties.answers);
    for (const decision of (report.decisions ?? []) as object[]) expectKeys(decision, reportSchema.properties.decisions.items);
    for (const change of (report.topicChanges ?? []) as object[]) expectKeys(change, reportSchema.properties.topicChanges.items);
    const questionSchema = schema.definitions.question;
    const checkAnswer = (answer: { kind: string }) => expectKeys(answer, schema.definitions.answer.oneOf[answer.kind === 'compensate' ? 1 : 0]);
    const checkQuestion = (question: {
        topic: object;
        initiators: { competing: object; emitting?: object };
        ask: object;
        pairs: object[];
        emittedBy: object[];
        answer?: { kind: string };
        previousAnswer?: { kind: string };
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
        if (question.answer) checkAnswer(question.answer);
        if (question.previousAnswer) checkAnswer(question.previousAnswer);
    };
    for (const question of report.questions as Parameters<typeof checkQuestion>[0][]) checkQuestion(question);
    for (const gone of (report.gone ?? []) as { question: Parameters<typeof checkQuestion>[0]; reason: string }[]) {
        expectKeys(gone, reportSchema.properties.gone.items);
        expect(gone.reason).toBe(reportSchema.properties.gone.items.properties.reason.const);
        checkQuestion(gone.question);
    }
}

test('dt questions shows both orders and keeps findings for an answered topic', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-questions-'));
    try {
        await writeFile(join(root, 'ordering.dt'), ORDER);
        const shipment = join(root, 'dispatch.dt');
        await writeFile(shipment, SHIPMENT);
        const args = ['-r', root, 'questions'];
        const listed = await run(...args);
        expect(listed.code).toBe(0);
        expect(listed.err).toEqual([]);
        expect(listed.out[0]).toBe('“dispatch” / “cancel” [Dispatch.Shipment.dispatch~Ordering.Order.cancel] — open');
        const listing = listed.out.join('\n');
        expect(listing).toContain('Suppose “dispatch” has already been done. Should “cancel” still be allowed then?');
        expect(listing).toContain('Suppose “cancel” has already been done.');
        expect(listing).not.toContain('called directly');
        expect(listed.out).toContain('  findings:');
        const scenario = listed.out.find((line) => line.includes('from “Requested” to “Dispatched” [Requested -> Dispatched]'))!.trim();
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
        const unanswered = JSON.parse(json.out[0]!);
        await expectReportSchema(unanswered);
        expect(unanswered).toEqual({
            questions: [question],
            totals: {
                topics: 1,
                openTopics: 1,
                answeredTopics: 0,
                scenarios: 1,
                answered: 0,
                open: 1,
                untouchedOpen: 0,
                answers: { accept: 0, prevent: 0, compensate: 0 },
            },
        });
        expect((await run('-r', root, 'check')).out).toEqual(['2 file(s) checked: 0 error(s), 0 warning(s).']);

        await writeFile(shipment, ANSWERED);
        const defaultListing = await run(...args, '--fail-on-open');
        expect(defaultListing.code).toBe(0);
        expect(defaultListing.out[0]).toEndWith('— answered');
        expect(defaultListing.out).toContain('  findings:');
        expect(defaultListing.out.join('\n')).toContain(`after dispatch: accept "${reason}"`);
        expect(defaultListing.out.at(-1)).toContain('1 topic (0 open, 1 answered), 1 scenario (0 open, 1 answered:');
        expect((await run(...args, '--open')).out).toEqual([defaultListing.out.at(-1)!]);
        expect((await run(...args, '--all')).out.join('\n')).toContain(scenario);
        expect((await run(...args, '--ask')).out).toEqual([
            'Please confirm these proposals',
            '',
            `- “dispatch” / “cancel” (ref: ${question.topic.id}) — If “cancel” cannot be done after “dispatch”, leave the follow-up step undone (${reason}).`,
        ]);
        const sheet = JSON.parse((await run(...args, '--ask', '--json')).out[0]!);
        await expectReportSchema(sheet);
        expect(sheet.items).toEqual([]);
        expect(sheet.confirm).toHaveLength(1);
        const answered = JSON.parse((await run(...args, '--json')).out[0]!);
        await expectReportSchema(answered);
        expect(answered).toEqual({
            questions: [{ ...question, answer: { kind: 'accept', reason } }],
            totals: {
                topics: 1,
                openTopics: 0,
                answeredTopics: 1,
                scenarios: 1,
                answered: 1,
                open: 0,
                untouchedOpen: 0,
                answers: { accept: 1, prevent: 0, compensate: 0 },
            },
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
        expect(listed.out.at(-1)).toStartWith('2 topics (2 open, 0 answered), 1 scenario');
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

test.each(['.', '!', '?', '。', '！', '？'])('generated policy JSDoc keeps the terminal %s', async (punctuation) => {
    const punctuated = reason + punctuation;
    const dispatch = ANSWERED.replace(reason, punctuated);
    const generated = generateFromAnalysis(await check({ 'ordering.dt': ORDER, 'dispatch.dt': dispatch }));
    expect(generated.map(({ content }) => content).join('\n')).toContain(` * After dispatch: accepted — ${punctuated}\n`);
});

test('both help pages mention policy questions', async () => {
    expect((await run('--help')).out.join('\n')).toContain('questions');
    const help = (await run('questions', '--help')).out.join('\n');
    expect(help).toContain('Exit codes: 0 on success, 1 for unresolved topics with --fail-on-open, 2 for errors.');
    expect((await run('questions', '--open', '--all')).code).toBe(2);
    for (const option of ['--open', '--all', '--ask', '--base', '--fail-on-open', '--json', '--lang']) expect(help).toContain(option);
});

const policy = (name: string, answer?: string) =>
    `  policy ${name} when Ordering.OrderCancelled -> Shipment.cancel${answer ? ` { after dispatch: ${answer} }` : ''}`;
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
            '--cleanup=verbatim',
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
        expect(unchanged.out).toContain('No topics to review.');
        expect((await run(...args, '--base', 'HEAD', '--ask')).out).toEqual(['No topics to review.']);
        expect(unchanged.out.at(-1)).toContain('0 open, 0 answered');
        expect(unchanged.out.at(-1)).toContain('(4 other open scenarios outside the topics touched since base HEAD)');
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
        expect(output.err).toEqual([BLOCKING, `Dispatch.Shipment.dispatch~Ordering.Order.cancel — open / answered, no recorded decision. ${OPEN_FIX}`]);
        const diff = JSON.parse(output.out[0]!);
        await expectReportSchema(diff);
        expect(diff.base).toBe('HEAD');
        expect(diff.questions).toHaveLength(7);
        expect(diff.questions.every(({ topic }: { topic: { scope: string } }) => topic.scope === 'existing')).toBe(true);
        expect(diff.questions).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ policy: 'Dispatch.Untouched' }),
                expect.objectContaining({ policy: 'Dispatch.Touched', change: 'touched', touchedBy: [{ kind: 'policy', name: 'Dispatch.Touched' }] }),
                expect.objectContaining({ policy: 'Dispatch.Closed', change: 'answer-added', answer: { kind: 'accept', reason: 'Closed by requester' } }),
                expect.objectContaining({ policy: 'Dispatch.Added', change: 'new' }),
                expect.objectContaining({ policy: 'Dispatch.TouchedAnswered', change: 'touched', answer: { kind: 'accept', reason: 'Existing decision' } }),
                expect.objectContaining({
                    policy: 'Dispatch.Changed',
                    change: 'answer-changed',
                    previousAnswer: { kind: 'accept', reason: 'Original decision' },
                    answer: { kind: 'prevent', reason: 'Revised decision' },
                }),
                expect.objectContaining({ policy: 'Dispatch.Reopened', change: 'reopened', previousAnswer: { kind: 'accept', reason: 'Original decision' } }),
            ]),
        );
        expect(diff.gone).toEqual([{ question: expect.objectContaining({ policy: 'Dispatch.Gone' }), reason: 'model-changed' }]);
        expect(diff.totals).toEqual({
            topics: 1,
            openTopics: 1,
            answeredTopics: 0,
            scenarios: 7,
            open: 4,
            untouchedOpen: 0,
            answered: 3,
            answers: { accept: 2, prevent: 1, compensate: 0 },
        });
        const text = (await run(...base)).out.join('\n');
        expect(text).toContain('[touched: policy Dispatch.Touched changed] “Changed label” [Dispatch.Touched]');
        expect(text).toContain('[answered since HEAD · answered, no recorded decision] “Closed” [Dispatch.Closed]');
        expect(text).toContain('[answer changed · answered, no recorded decision] “Changed” [Dispatch.Changed]');
        const touchedAnswer = text.split('\n').filter((line) => line.startsWith('    - ') && line.includes('TouchedAnswered'));
        expect(touchedAnswer).toEqual([expect.stringMatching(/^    - \[touched, answered: policy Dispatch\.TouchedAnswered changed\].*accept/)]);
        expect(text).toContain('Gone (model changed): Dispatch.Gone');
        expect(text).toContain('Dispatch.Untouched');
        const open = (await run(...base, '--open')).out.join('\n');
        expect(open).toContain('Dispatch.Closed');
        expect(open).toContain('Dispatch.TouchedAnswered');
        expect(open).toContain('Revised decision');
        const sheet = JSON.parse((await run(...base, '--ask', '--json')).out[0]!);
        expect(sheet.items[0].proposals.join('\n')).toContain('Revised decision');
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt questions --base separates introduced and existing topics in both languages, including new findings with answers', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-scoped-questions-'));
    try {
        await writeFile(join(root, 'ordering.dt'), ORDER);
        const shipment = join(root, 'dispatch.dt');
        await writeFile(shipment, SHIPMENT);
        commitBaseline(root);
        await writeFile(
            shipment,
            withPolicies(
                policy('CancelShipmentOnOrderCancelled').replace('Shipment.cancel', 'Shipment.cancel { after reroute: accept "Handle manually" }'),
            ).replace('    command cancel()', '    command reroute() Requested -> Dispatched\n    command cancel()'),
        );
        const args = ['-r', root, 'questions', '--base', 'HEAD'];
        const introduced = 'Dispatch.Shipment.reroute~Ordering.Order.cancel';
        const existing = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
        for (const [lang, newHeading, existingHeading, intro, missing, open, askFix, trailerFix] of [
            [
                'en',
                'Introduced by this change',
                'Existing topics this change affects',
                'Ask every item below, including existing topics',
                'answered, no recorded decision',
                'open',
                OPEN_FIX,
                TRAILER_FIX,
            ],
            [
                'ja',
                '今回の変更で新たに生じたトピック',
                '今回の変更が影響する既存のトピック',
                '既存のトピックも含め、以下のすべての項目を質問してください',
                '回答済み・決定の記録なし',
                '未回答',
                '依頼者に質問し、モデルの `after K:` に回答を書き、決定トレーラーを追加してください。',
                '決定トレーラーを追加してください。',
            ],
        ]) {
            for (const mode of [[], ['--ask']]) {
                const { code, out, err } = await run(...args, ...mode, '--lang', lang, '--fail-on-open');
                expect(code).toBe(1);
                expect(err).toEqual([BLOCKING, `${introduced} — ${missing}. ${trailerFix}`, `${existing} — ${open}. ${askFix}`]);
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
            expect(result.err).toEqual([
                BLOCKING,
                `Dispatch.Shipment.dispatch~${order.includes('emits OrderCancelled') ? 'Ordering.Order.cancel' : 'Ordering.OrderCancelled'} — open. ${OPEN_FIX}`,
            ]);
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
        expect(formattingOnly.out.at(-1)).toContain('(1 other open scenarios outside the topics touched since base HEAD)');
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
        const args = ['-r', root, 'questions', '--base', 'HEAD', '--fail-on-open'];

        await writeFile(shipment, dispatch.replace('command register(id: DepotId)', 'command register(id: DepotId) "Register depot"'));
        const unrelated = await run(...args, '--json');
        expect(unrelated.code).toBe(0);
        expect(unrelated.err).toEqual([]);
        expect(JSON.parse(unrelated.out[0]!)).toMatchObject({ questions: [], totals: { open: 0, untouchedOpen: 1 } });

        await writeFile(shipment, dispatch.replace('command request(id: ShipmentId)', 'command request(id: ShipmentId) "Request shipment"'));
        const targetOnly = await run(...args);
        expect(targetOnly.code).toBe(1);
        expect(targetOnly.err).toEqual([BLOCKING, `Dispatch.Shipment.dispatch~Ordering.Order.cancel — open. ${OPEN_FIX}`]);
        expect(targetOnly.out.join('\n')).toContain('[touched: aggregate Dispatch.Shipment changed]');
        const weakSheet = (await run(...args, '--ask')).out.join('\n');
        expect(weakSheet).toContain('## Open topics on aggregates this change touched (asked once; answered topics stop appearing)');
        expect(weakSheet).toContain('This change touched “Shipment”.');
        expect(weakSheet).not.toContain('affected: weak');

        await writeFile(ordering, ORDER.replace('state Placed', 'state Placed "Order placed"'));
        const both = await run(...args, '--json');
        expect(both.code).toBe(1);
        expect(both.err).toEqual([BLOCKING, `Dispatch.Shipment.dispatch~Ordering.Order.cancel — open. ${OPEN_FIX}`]);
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

test('dt questions --base orders strong before weak and reports blockers after trailer warnings', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-question-tiers-'));
    try {
        const ordering = join(root, 'ordering.dt');
        const twoEmitters = ORDER.replace('aggregate Order {', 'aggregate Order "注文" {').replace(
            '    command cancel()',
            '    command cancelAgain() Placed -> Cancelled\n      emits OrderCancelled\n    command cancel()',
        );
        await writeFile(ordering, twoEmitters);
        await writeFile(join(root, 'dispatch.dt'), SHIPMENT);
        const { git, commit } = commitBaseline(root);
        const base = git('rev-parse', 'HEAD');
        commit('Incomplete reply\n\nDecision: incomplete');
        await writeFile(ordering, twoEmitters.replace('command cancelAgain()', 'command cancelAgain() "注文を取り消す"'));
        const args = ['-r', root, 'questions', '--base', base];
        const strong = 'Dispatch.Shipment.dispatch~Ordering.Order.cancelAgain';
        const weak = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
        const sheet = await run(...args, '--ask', '--fail-on-open');
        expect(sheet.code).toBe(1);
        expect(sheet.err).toEqual([
            expect.stringContaining('incomplete decision group'),
            BLOCKING,
            `${strong} — open. ${OPEN_FIX}`,
            `${weak} — open. ${OPEN_FIX}`,
        ]);
        const [strongSection, weakSection] = sheet.out.join('\n').split('## Open topics on aggregates this change touched');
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

test('dt questions --ask puts newly resolved weak touches under answers to record', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-record-weak-questions-'));
    try {
        const shipment = join(root, 'dispatch.dt');
        const dispatch = withPolicies(policy('CancelShipmentOnOrderCancelled', 'compensate by RecordReturn'));
        await writeFile(join(root, 'ordering.dt'), ORDER);
        await writeFile(shipment, dispatch);
        commitBaseline(root);
        await writeFile(
            shipment,
            dispatch.replace('state Requested', 'state Requested "Requested shipment"').replace(
                '\n}',
                `
  id ReturnId: UUID
  aggregate Return {
    id: ReturnId
    state Pending
    state Recorded
    create command request(id: ReturnId) -> Pending changes id = id
    command record() Pending -> Recorded
  }
  policy RecordReturn "Record return" when Ordering.OrderCancelled -> Return.record
}`,
            ),
        );
        const args = ['-r', root, 'questions', '--base', 'HEAD', '--ask'];
        const sheet = JSON.parse((await run(...args, '--json')).out[0]!);
        expect(sheet.items).toEqual([expect.objectContaining({ topic: expect.objectContaining({ affected: expect.objectContaining({ tier: 'weak' }) }) })]);
        const text = (await run(...args)).out.join('\n');
        expect(text).toContain('## Answers to record');
        expect(text).toContain('follow up with “Record return”.');
        expect(text).not.toContain('## Open topics');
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
        expect(edited.err).toEqual([BLOCKING, `Dispatch.Shipment.dispatch~Ordering.Order.cancel — open. ${OPEN_FIX}`]);
        const report = JSON.parse(edited.out[0]!);
        expect(report.questions).toEqual([expect.objectContaining({ file: 'dispatch.dt', change: 'touched' })]);
        expect(report.questions[0].emittedBy).toEqual([{ aggregate: 'Ordering.Order', command: 'cancel', file: 'ordering.dt', line: 9 }]);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('shop report and ask sheet group opposite findings and show a model answer as a proposal', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-shop-questions-'));
    try {
        const order = ORDER.replace('event OrderCancelled', 'event OrderCancelled "Order cancelled"')
            .replace('state Cancelled', 'state Shipped "Shipped"\n    state Cancelled')
            .replace('command cancel()', 'command cancel() "Cancel order"')
            .replace('emits OrderCancelled', 'emits OrderCancelled\n    command ship() "Mark order shipped" Placed -> Shipped')
            .replace('\n}', '\n  policy ShipOrder "Mark the dispatched order shipped" when Dispatch.ShipmentDispatched -> Order.ship\n}');
        const dispatch = ANSWERED.replace(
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
        expect(sheet.items[0].proposals).toEqual([
            `If “Cancel shipment” cannot be done after “Dispatch shipment”, leave the follow-up step undone (${reason}).`,
        ]);
        const ja = await run(...args, '--ask', '--lang', 'ja');
        expect(ja.code).toBe(0);
        expect(ja.out.join('\n')).toMatchSnapshot('Japanese ask sheet');
        expect(JSON.parse((await run(...args, '--lang', 'ja', '--json')).out[0]!).questions[0].ask.eventFirst).toContain('後続処理');
        expect((await run(...args, '--lang', 'fr')).code).toBe(2);

        const withExtraStep = order
            .replace('    command ship()', '    command recordDispatch() "Record dispatch" Placed -> Shipped\n    command ship()')
            .replace('\n}', '\n  policy RecordDispatch when Dispatch.ShipmentDispatched -> Order.recordDispatch\n}');
        const withExtraCancellation = dispatch
            .replace(` {\n    after dispatch: accept "${reason}"\n  }`, '')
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
        const trailers = `Decision: ${mergedSheet.items[0].topic.id}\nAsked: ${first.replaceAll('\n', '\n ')}\nAnswer: Yes\nAnswered-By: requester`;
        const message = `Record business decision\n\n${trailers}\n`;
        const cleaned = execFileSync('git', ['stripspace'], { cwd: root, input: message, encoding: 'utf8' });
        expect(cleaned).toBe(message);
        expect(execFileSync('git', ['interpret-trailers', '--parse'], { cwd: root, input: cleaned, encoding: 'utf8' })).toContain(
            `Asked: ${first.replaceAll('\n', ' ')}\n`,
        );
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

test('dt questions --base lists repeated decision trailers with their own replies, independently of model edits', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-decision-trailers-'));
    try {
        await writeFile(join(root, 'ordering.dt'), ORDER);
        await writeFile(join(root, 'dispatch.dt'), SHIPMENT);
        const { git, commit } = commitBaseline(root);
        commit('Older decision\n\nDecision: old-topic\nAsked: Old question?\nAnswer: Outside the range\nAnswered-By: requester');
        const base = git('rev-parse', 'HEAD');
        const topic = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
        const args = ['-r', root, 'questions', '--base', base];
        const ask = JSON.parse((await run('-r', root, 'questions', '--ask', '--json')).out[0]!);
        const [first, second] = ask.items[0].questions;
        commit(
            [
                'Record business decisions',
                '',
                `Decision: ${topic}`,
                'Asked: First question?',
                'Answer: Body reply.',
                'Answered-By: owner',
                '',
                'Decision: bad-group',
                'Asked: A question?',
                'Answer: A reply with a line break.',
                'Continuation without indentation.',
                'Answered-By: owner',
                '',
                'Decision: missing-fields',
                '',
                'Decisions are recorded below.',
                '',
                `Decision: ${topic}`,
                `Asked: ${[first, second].join('\n').replaceAll('\n', '\n ')}`,
                'Answer:  Cancel the order.  ',
                ' ',
                ' Pay for a return if the parcel shipped.',
                'Answered-By: requester',
                'Decision: Another.topic~Removed.command',
                'Asked: What should we do?',
                'Answer: you choose',
                'Answered-By: requester',
                '',
                'Context following the decisions.',
            ]
                .join('\n')
                .replaceAll('\n', '\r\n'),
        );
        const recordedAt = git('rev-parse', 'HEAD');
        commit('No decision\n\nAnswer: This reply has no topic.');
        const report = await run(...args, '--json');
        expect(report.code).toBe(0);
        const json = JSON.parse(report.out[0]!);
        await expectReportSchema(json);
        expect(json.questions).toEqual([]);
        expect(report.err).toEqual([
            expect.stringContaining('incomplete decision group for "bad-group" (missing answered-by)'),
            expect.stringContaining('incomplete decision group for "missing-fields" (missing asked, answer, answered-by)'),
        ]);
        expect(json.decisions).toEqual([
            { topic, commit: recordedAt, asked: 'First question?', answer: 'Body reply.' },
            {
                topic,
                commit: recordedAt,
                asked: [first, second].join('\n'),
                answer: ' Cancel the order.  \n\nPay for a return if the parcel shipped.',
            },
            { topic: 'Another.topic~Removed.command', commit: recordedAt, asked: 'What should we do?', answer: 'you choose', unknownTopic: true },
        ]);
        const text = (await run(...args)).out.join('\n');
        expect(text).toContain(
            `  ${topic}\n    ${recordedAt.slice(0, 12)} Body reply.\n    ${recordedAt.slice(0, 12)}  Cancel the order.  \n    \n    Pay for a return if the parcel shipped.`,
        );
        expect(text).toContain(`  Another.topic~Removed.command (unknown topic)\n    ${recordedAt.slice(0, 12)} you choose`);
        expect((await run('-r', root, 'questions', '--ask')).out[0]).toContain(topic);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt questions --base keeps fully answered topics in review until a decision is recorded for that ID', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-proposed-questions-'));
    try {
        const shipment = join(root, 'dispatch.dt');
        await writeFile(join(root, 'ordering.dt'), ORDER);
        await writeFile(shipment, SHIPMENT);
        const { git, commit } = commitBaseline(root);
        const topic = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
        const base = git('rev-parse', 'HEAD');
        const args = ['-r', root, 'questions', '--base', base];
        await writeFile(shipment, ANSWERED);
        git('add', 'dispatch.dt');
        commit('Model proposal');
        commit('Another decision\n\nDecision: old-topic\nAsked: Other question?\nAnswer: Agreed\nAnswered-By: requester');
        const gated = await run(...args, '--fail-on-open', '--json');
        expect(gated.code).toBe(1);
        expect(gated.err).toEqual([BLOCKING, `${topic} — answered, no recorded decision. ${TRAILER_FIX}`]);
        expect(JSON.parse(gated.out[0]!).totals.open).toBe(0);
        expect((await run('-r', root, 'questions', '--fail-on-open')).code).toBe(0);
        const listed = (await run(...args, '--open')).out.join('\n');
        expect(listed).toContain(`[${topic}] — answered, no recorded decision`);
        expect(listed).toContain("The developer's proposal — confirm or change");
        const ask = (await run(...args, '--ask')).out.join('\n');
        expect(ask).toContain(`(ref: ${topic})`);
        expect(ask).toContain("The developer's proposal — confirm or change");
        expect(ask).toContain(reason);

        const strongEdit = ANSWERED.replace('command dispatch()', 'command dispatch() "Dispatch shipment"');
        await writeFile(shipment, strongEdit);
        const fallback = JSON.parse((await run('-r', root, 'questions', '--base', 'HEAD', '--ask', '--json')).out[0]!);
        await expectReportSchema(fallback);
        expect(fallback.items[0]).toMatchObject({
            confirmation: {},
            questions: [expect.stringContaining('Should'), expect.stringContaining('Should')],
            proposals: [expect.stringContaining(reason)],
        });
        await writeFile(shipment, ANSWERED);

        commit(`Record first reply\n\nDecision: ${topic}\nAsked: Can we handle returns?\nAnswer: Superseded\nAnswered-By: requester`);
        commit(
            `Record reply\n\nDecision: ${topic}\nAsked: Can we handle returns?\n What happens to the shipment number?\nAnswer: Yes, use returns.\n Keep the original shipment number.\nAnswered-By: requester`,
        );
        commit('Unrelated commit after the decision');
        const recorded = await run(...args, '--fail-on-open');
        expect(recorded.code).toBe(0);
        expect(recorded.err).toEqual([]);
        expect(recorded.out.join('\n')).not.toContain('no recorded decision');
        expect(JSON.parse((await run(...args, '--ask', '--json')).out[0]!)).toEqual({ items: [] });

        const answeredBase = git('rev-parse', 'HEAD');
        const sinceAnswer = ['-r', root, 'questions', '--base', answeredBase, '--fail-on-open'];
        await writeFile(shipment, ANSWERED.replace('state Requested', 'state Requested "Requested shipment"'));
        const weak = await run(...sinceAnswer);
        expect(weak.code).toBe(0);
        expect(weak.out.join('\n')).toContain('affected: weak — another part of aggregate Dispatch.Shipment changed');
        expect((await run(...sinceAnswer, '--ask')).out).toEqual(['No topics to review.']);

        await writeFile(shipment, strongEdit);
        const touched = await run(...sinceAnswer, '--ask');
        expect(touched.code).toBe(0);
        expect(touched.err).toEqual([]);
        const confirmationText = touched.out.join('\n').split('Existing topics this change affects')[1];
        expect(confirmationText).toContain(topic);
        expect(confirmationText).toContain('Please confirm the earlier answer still holds.');
        expect(confirmationText).toContain('Recorded Question: “Can we handle returns?');
        expect(confirmationText).toContain('What happens to the shipment number?”');
        expect(confirmationText).toContain('Recorded Answer: “Yes, use returns.');
        expect(confirmationText).toContain('Keep the original shipment number.”');
        expect(confirmationText).toContain('Model answer');
        expect(confirmationText).toContain(reason);
        expect(confirmationText).not.toContain('Superseded');
        const sheet = JSON.parse((await run(...sinceAnswer, '--ask', '--json')).out[0]!);
        await expectReportSchema(sheet);
        expect(sheet.items[0]).toMatchObject({
            topic: { affected: { tier: 'strong' } },
            confirmation: {
                asked: 'Can we handle returns?\nWhat happens to the shipment number?',
                answer: 'Yes, use returns.\nKeep the original shipment number.',
            },
            questions: [],
            proposals: [expect.stringContaining(reason)],
        });
        await writeFile(shipment, ANSWERED.replace(reason, 'Revised model answer'));
        const revised = await run(...sinceAnswer, '--open');
        expect(revised.code).toBe(1);
        expect(revised.err).toEqual([BLOCKING, `${topic} — answered, no recorded decision. ${TRAILER_FIX}`]);

        await writeFile(shipment, strongEdit);
        commit(`Incomplete confirmation\n\nDecision: ${topic}\nAsked: Still valid?\nAnswer: Yes`);
        expect((await run(...sinceAnswer, '--ask')).out.join('\n')).toContain('Please confirm the earlier answer still holds.');
        commit(`Confirm reply\n\nDecision: ${topic}\nAsked: Still valid?\nAnswer: Yes\nAnswered-By: requester`);
        expect(JSON.parse((await run(...sinceAnswer, '--ask', '--json')).out[0]!)).toEqual({ items: [] });
        expect((await run(...sinceAnswer, '--ask')).out).toEqual(['No topics to review.']);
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
        const { git, commit } = commitBaseline(root);
        const base = git('rev-parse', 'HEAD');
        const args = ['-r', root, 'questions', '--base', base];
        const oldTopic = 'Ordering.Order.cancel~Ordering.Order.release';
        const newTopic = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
        await writeFile(shipment, dispatch.replace('DispatchWhenReady when', 'DispatchWhenReady "Dispatch when ready" when'));
        const touched = JSON.parse((await run(...args, '--json')).out[0]!);
        expect(touched.questions[0].touchedBy).toEqual([{ kind: 'policy', name: 'Dispatch.DispatchWhenReady' }]);
        expect((await run(...args, '--ask')).out.join('\n')).toContain('“dispatch” can also be called directly, not only after “release”.');

        await writeFile(shipment, dispatch.replace('\n}', '\n  policy DispatchWhenCancelled when Ordering.OrderCancelled -> Shipment.dispatch\n}'));
        commit(`Record old decision\n\nDecision: ${oldTopic}\nAsked: Shall we dispatch?\nAnswer: Yes\nAnswered-By: requester`);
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
        // Another finding still uses the old ID, so its recorded decision stays known.
        expect(rekeyed.decisions[0].topic).toBe(oldTopic);
        expect(rekeyed.decisions[0]).not.toHaveProperty('unknownTopic');
        await writeFile(shipment, SHIPMENT);
        const renamed = JSON.parse((await run(...args, '--json')).out[0]!);
        expect(renamed.topicChanges).toEqual([{ from: oldTopic, to: newTopic }]);
        expect(renamed.questions[0].topic).toMatchObject({ scope: 'existing', renamedFrom: [oldTopic], affected: { tier: 'strong' } });
        expect(renamed.decisions[0]).toMatchObject({ topic: oldTopic, unknownTopic: true });
        expect((await run(...args)).out.join('\n')).toContain(`${oldTopic} → ${newTopic}`);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt questions --ask prefers the newest decision across renamed IDs and honors a decision in range', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-renamed-decision-'));
    try {
        const shipment = join(root, 'dispatch.dt');
        await writeFile(shipment, ANSWERED.replace('\n}', '\n  policy DispatchWhenReady when Ordering.Ready -> Shipment.dispatch\n}'));
        await writeFile(
            join(root, 'ordering.dt'),
            ORDER.replace('  aggregate Order {', '  event Ready { orderId: OrderId }\n  aggregate Order {').replace(
                '    command cancel()',
                '    command release() emits Ready\n    command cancel()',
            ),
        );
        const { git, commit } = commitBaseline(root);
        const oldTopic = 'Ordering.Order.cancel~Ordering.Order.release';
        const topic = 'Dispatch.Shipment.dispatch~Ordering.Order.cancel';
        const decision = (id: string, asked: string, answer: string) => `Decision: ${id}\nAsked: ${asked}\nAnswer: ${answer}\nAnswered-By: requester`;
        commit(`Previous decision\n\n${decision(topic, 'Original question?', 'Original answer')}`);
        commit(`Updated decisions\n\n${decision(oldTopic, 'Draft question?', 'Draft answer')}\n${decision(oldTopic, 'Use returns?', 'Yes, use returns')}`);
        const base = git('rev-parse', 'HEAD');
        await writeFile(shipment, ANSWERED);
        const args = ['-r', root, 'questions', '--base', base, '--ask', '--json'];
        const sheet = JSON.parse((await run(...args)).out[0]!);
        expect(sheet.items).toEqual([
            expect.objectContaining({
                topic: expect.objectContaining({ id: topic, renamedFrom: [oldTopic] }),
                confirmation: { asked: 'Use returns?', answer: 'Yes, use returns' },
            }),
        ]);
        commit(`Confirm decision after topic changed\n\n${decision(oldTopic, 'Still use returns?', 'Yes')}`);
        expect(JSON.parse((await run(...args)).out[0]!)).toEqual({ items: [] });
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
