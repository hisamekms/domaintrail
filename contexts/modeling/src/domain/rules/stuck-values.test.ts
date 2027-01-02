import { expect, test } from 'bun:test';
import { check, only } from '../../test-helpers.js';

const begin = 'create command start(id: JobId) -> Running changes id = id';
const cleanup = 'command recordCleanup(removed: Bool) Running -> Cleaned changes removed = removed';
const finish = 'command finish() Cleaned -> Finished requires cleanedUp { removed } else NotRemoved';

const model = (commands: string, cleaned = 'removed: Bool', extra = '') => `
context Cleaning {
    id JobId: UUID
    error NotRemoved
    ${extra}
    aggregate Job {
        id: JobId
        state Running
        state Cleaned { ${cleaned} }
        state Finished
        ${commands}
    }
}`;

async function warnings(source: string) {
    const analysis = await check({ 'cleaning.dt': source });
    expect(analysis.diagnostics.filter(({ severity }) => severity === 'error')).toEqual([]);
    return only(analysis, 'M070');
}

test('reports a modeled result that every command refuses', async () => {
    const { diagnostics } = await check({ 'cleaning.dt': model(`${begin} ${cleanup} ${finish}`) });
    expect(diagnostics).toEqual([
        expect.objectContaining({
            code: 'M070',
            severity: 'warning',
            elementId: 'Cleaning.Job#Cleaned',
            message: expect.stringMatching(/Cleaned.*recordCleanup.*removed = false.*finish\.cleanedUp/),
            hint: 'What happens next for this value? Add a command that accepts it or model the end as its own state.',
        }),
    ]);
});

const silent: [description: string, commands: string, fields?: string][] = [
    ['a state with no commands', `${begin} ${cleanup}`],
    ['a requirement-free exit', `${begin} ${cleanup} ${finish} command stop() Cleaned -> Finished`],
    ['a requirement-free update that stays in the state', `${begin} ${cleanup} ${finish} command review() Cleaned -> Cleaned`],
    [
        'a command parameter that can satisfy the requirement',
        `${begin} ${cleanup} ${finish.replace('finish()', 'finish(force: Bool)').replace('{ removed }', '{ removed || force }')}`,
    ],
    [
        'two commands that cover both values',
        `${begin} ${cleanup} ${finish} command retry() Cleaned -> Running requires stillDirty { !removed } else NotRemoved`,
    ],
    ['an invariant that excludes the refused value', `${begin} ${cleanup} ${finish}`, 'removed: Bool invariant clean { removed }'],
    ['an outcome that only produces accepted values', `${begin} ${cleanup.replace('= removed', '= true')} ${finish}`],
    ['a state only declared initial', `${begin} initial Cleaned ${finish}`],
    ['an unspecified change', `${begin} ${cleanup.replace(' = removed', '')} ${finish}`],
    ['a requirement without an expression', `${begin} ${cleanup} ${finish.replace('{ removed }', '"Check cleanup externally"')}`],
    [
        'an operation the proof cannot evaluate',
        `${begin} ${cleanup} ${finish.replace('{ removed }', '{ (note ?? "").matches("^clean$") }')}`,
        'removed: Bool note: String?',
    ],
];
for (const [description, commands, fields] of silent) {
    test(`leaves ${description} silent`, async () => {
        expect(await warnings(model(commands, fields))).toEqual([]);
    });
}

test('reports a default-absent optional field at the state where it blocks a command', async () => {
    const source = model(
        `${begin.replace('Running', 'Cleaned')} command finish() Cleaned -> Finished requires explained { reason != null } else NotRemoved`,
        'reason: String?',
    );
    expect(await warnings(source)).toEqual([expect.objectContaining({ message: expect.stringMatching(/Cleaned.*start.*reason = null.*finish\.explained/) })]);
});

test('proves refusal for all arguments, including when different requirements refuse different arguments', async () => {
    const command = `command finish(force: Bool) Cleaned -> Finished
        requires cleanedUp { removed || force } else NotRemoved
        requires automatic { !force } else NotRemoved`;
    expect(await warnings(model(`${begin} ${cleanup} ${command}`))).toEqual([
        expect.objectContaining({ message: expect.stringMatching(/removed = false.*finish\.cleanedUp.*finish\.automatic/) }),
    ]);
});

test('uses only the result of a producer accepted in its source state', async () => {
    const guarded = cleanup.replace('changes removed', 'requires canClean { removed } else NotRemoved changes removed');
    expect(await warnings(model(`${begin} ${guarded} ${finish}`))).toEqual([]);
});

test('keeps a later invocation’s parameters free for a command that stays in the state', async () => {
    const source = model(`
        ${begin} ${cleanup}
        command review(confirm: Bool) Cleaned -> Cleaned
            requires canReview { removed == confirm } else NotRemoved
            changes removed = !confirm
    `);
    expect(await warnings(source)).toEqual([]);
});

test('uses the declared value of a carried record field', async () => {
    const source = model(
        `create command start(id: JobId, status: Status) -> Running changes id = id, status = status
         command recordCleanup() Running -> Cleaned
         command finish() Cleaned -> Finished requires done { status.removed } else NotRemoved`,
        'status: Status',
        'value Status { removed: Bool }',
    ).replace('state Running', 'state Running { status: Status }');
    expect(await warnings(source)).toEqual([
        expect.objectContaining({ message: expect.stringMatching(/recordCleanup.*status\.removed = false.*finish\.done/) }),
    ]);
});

test('checks the selected outcome and reports once per state and kind', async () => {
    const clean = (kind: string) => `kind ${kind} {
        create command start${kind}(id: JobId) { outcome started: -> Running changes id = id }
        on recordCleanup {
            outcome clean: Running -> Cleaned select { removed } changes removed = removed
            outcome dirty: Running -> Cleaned select { !removed } changes removed = removed
        }
        on finish { requires cleanedUp { removed } else NotRemoved outcome finished: Cleaned -> Finished }
        on archive { requires readyToArchive { removed } else NotRemoved outcome archived: Cleaned -> Finished }
    }`;
    const source = model(`command recordCleanup(removed: Bool) command finish() command archive() ${clean('A')} ${clean('B')}`);
    expect(await warnings(source)).toEqual([
        expect.objectContaining({
            message: expect.stringMatching(/kind 'A'.*recordCleanup.*removed = false.*dirty.*finish\.cleanedUp.*archive\.readyToArchive/),
        }),
        expect.objectContaining({
            message: expect.stringMatching(/kind 'B'.*recordCleanup.*removed = false.*dirty.*finish\.cleanedUp.*archive\.readyToArchive/),
        }),
    ]);
    expect(await warnings(source.replaceAll('select { !removed } changes removed = removed', 'select { !removed } changes removed = true'))).toEqual([]);
});

test('stays silent when there are more requirements than the state proof budget can check', async () => {
    const commands = Array.from({ length: 2100 }, (_, i) => finish.replace('finish()', `finish${i}()`));
    expect(await warnings(model(`${begin} ${cleanup} ${commands.join('\n')}`))).toEqual([]);
});
