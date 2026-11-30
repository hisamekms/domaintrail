import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
    const questionSchema = schema.properties.questions.items;
    for (const question of report.questions as { pairs: object[]; answer?: { kind: string } }[]) {
        expectKeys(question, questionSchema);
        for (const pair of question.pairs) expectKeys(pair, questionSchema.properties.pairs.items);
        if (question.answer) expectKeys(question.answer, questionSchema.properties.answer.oneOf[question.answer.kind === 'compensate' ? 1 : 0]);
    }
}

test('dt questions lists dispatch until the cancellation policy answers it', async () => {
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
            'Dispatch.CancelShipmentOnOrderCancelled (when Ordering.OrderCancelled -> Dispatch.Shipment.cancel)  dispatch.dt:12',
            '  after dispatch: Requested -> Dispatched. Then cancel is rejected (cancel needs Requested). dispatch is not run by any policy.',
            expect.stringContaining('1 unanswered question(s) in 1'),
        ]);
        const json = await run(...args, '--json');
        expect(json.code).toBe(0);
        const question = {
            policy: 'Dispatch.CancelShipmentOnOrderCancelled',
            event: 'Ordering.OrderCancelled',
            aggregate: 'Dispatch.Shipment',
            command: 'cancel',
            after: 'dispatch',
            pairs: [{ from: 'Requested', to: 'Dispatched', acceptedStates: ['Requested'] }],
            runByPolicies: [],
            file: 'dispatch.dt',
            line: 12,
        };
        const unanswered = JSON.parse(json.out[0]!);
        await expectReportSchema(unanswered);
        expect(unanswered).toEqual({ questions: [question], totals: { policies: 1, answered: 0, unanswered: 1 } });
        expect((await run('-r', root, 'check')).out).toEqual(['2 file(s) checked: 0 error(s), 0 warning(s).']);

        await writeFile(shipment, ANSWERED);
        const defaultListing = await run(...args);
        expect(defaultListing.code).toBe(0);
        expect(defaultListing.out).toEqual([expect.stringContaining('0 unanswered question(s) in 1')]);
        expect((await run(...args, '--all')).out[1]).toEndWith(`Answer: accept "${reason}".`);
        const answered = JSON.parse((await run(...args, '--all', '--json')).out[0]!);
        await expectReportSchema(answered);
        expect(answered).toEqual({
            questions: [{ ...question, answer: { kind: 'accept', reason } }],
            totals: { policies: 1, answered: 1, unanswered: 0 },
        });

        const generated = generateFromAnalysis(await check({ 'ordering.dt': ORDER, 'dispatch.dt': ANSWERED }));
        expect(generated.map(({ content }) => content).join('\n')).toContain(` * After dispatch: accepted — ${reason}.\n`);
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});

test('dt questions reports kinds and uses singular and plural policy labels', async () => {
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
        expect(listed.out[1]).toBe(
            '  after pick (kind Local): Queued -> Picked. Then abort is rejected (abort needs Queued in kind Local). pick is run by policy Jobs.PickJob.',
        );
        const output = JSON.parse((await run(...args, '--json')).out[0]!);
        await expectReportSchema(output);
        expect(output.questions[0].pairs).toEqual([{ kind: 'Local', from: 'Queued', to: 'Picked', acceptedStates: ['Queued'] }]);

        await writeFile(file, source.replace('event Timeout', 'event Timeout\n  event Ready').replace('\n}', '\n  policy PickReady when Ready -> Job.pick\n}'));
        expect((await run(...args)).out[1]).toEndWith('pick is run by policies Jobs.PickJob, Jobs.PickReady.');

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
        expect(multipleKinds.out[1]).toBe(
            '  after pick (kind Local): Queued -> Picked. Then abort is rejected (abort needs Queued in kind Local). ' +
                'after pick (kind Remote): Queued -> Started, Picked -> Started. Then abort is rejected (abort needs Queued or Picked in kind Remote). ' +
                'pick is run by policy Jobs.PickJob.',
        );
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
    expect((await run('questions', '--help')).out.join('\n')).toContain('--all');
    expect((await run('questions', '--help')).out.join('\n')).toContain('--json');
});
