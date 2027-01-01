import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { cliDeps, runCli } from '@domaintrail/dt';

const dirs: string[] = [];
afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function project(source: string): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-gate-'));
    dirs.push(dir);
    await writeFile(path.join(dir, 'model.dt'), source);
    return dir;
}

async function run(root: string, ...args: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(['-r', root, ...args], { out: (s) => out.push(s), err: (s) => err.push(s) }, cliDeps());
    return { code, out, err };
}

const DECLARED = `context S {
  id AId: UUID
  aggregate A {
    id: AId
    invariant decidedElsewhere "The caller must check the business rule."
  }
}`;

describe('generation gate CLI', () => {
    test('ordinary check allows an expression-free decision; --for-generation rejects it in text and JSON', async () => {
        const dir = await project(DECLARED);
        const ordinary = await run(dir, 'check');
        expect(ordinary.code).toBe(0);

        const strict = await run(dir, 'check', '--for-generation');
        expect(strict.code).toBe(2);
        expect(strict.err.some((line) => line.includes('model.dt:') && line.includes('error'))).toBe(true);
        expect(strict.err.at(-1)).toContain('1 error(s)');

        const json = await run(dir, 'check', '--for-generation', '--format', 'json');
        expect(json.code).toBe(2);
        expect(json.err).toEqual([]);
        const report = JSON.parse(json.out.join('\n'));
        expect(report.summary).toMatchObject({ files: 1, errors: 1 });
        expect(report.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ file: 'model.dt', severity: 'error' })]));
    });

    test('generate applies the same gate before writing files', async () => {
        const dir = await project(DECLARED);
        const result = await run(dir, 'generate', 'ts', '--format', 'json');
        expect(result.code).toBe(2);
        expect(result.err).toEqual([]);
        const report = JSON.parse(result.out.join('\n'));
        expect(report.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ file: 'model.dt', severity: 'error' })]));
        expect(report.written).toBeUndefined();
        expect(await readdir(dir)).toEqual(['model.dt']);
    });

    test('the named outcomes printed by M029 need real conditions to pass the generation gate', async () => {
        const transition = 'Draft -> Draft | Placed';
        const source = `context Sales {
  id OrderId: UUID
  aggregate Order {
    id: OrderId
    state Draft
    state Placed
    initial Draft
    command place(shouldPlace: Bool) ${transition}
  }
}`;
        const dir = await project(source);
        const ordinary = await run(dir, 'check', '--format', 'json');
        expect(ordinary.code).toBe(0);
        expect(JSON.parse(ordinary.out.join('\n')).diagnostics).toEqual([]);

        const strict = await run(dir, 'check', '--for-generation');
        expect(strict.code).toBe(2);
        expect(strict.err.filter((line) => line.includes('error M029:'))).toHaveLength(1);
        expect(strict.err.join('\n')).toContain(
            "hint: replace the command's transitions, requires, changes and emits with this body and replace each … with the condition for that outcome:",
        );
        expect(strict.err.join('\n')).not.toContain('if no state changes');
        expect(strict.err).toContain('  see: dt guide kinds');
        const example = strict.err.join('\n').match(/^  \{\n[\s\S]+?^  \}$/m)?.[0];
        expect(example).toBeDefined();
        const withPlaceholders = source.replace(transition, example!.trimStart());
        await writeFile(path.join(dir, 'model.dt'), withPlaceholders);

        const copied = await run(dir, 'check', '--for-generation', '--format', 'json');
        expect(copied.code).toBe(2);
        expect(JSON.parse(copied.out.join('\n')).diagnostics).toContainEqual(expect.objectContaining({ code: 'SYNTAX', severity: 'error' }));

        await writeFile(path.join(dir, 'model.dt'), withPlaceholders.replace('…', '!shouldPlace').replace('…', 'shouldPlace'));
        const fixed = await run(dir, 'check', '--for-generation', '--format', 'json');
        expect(fixed.code).toBe(0);
        expect(JSON.parse(fixed.out.join('\n')).diagnostics).toEqual([]);
    });

    const order = (members: string) => `context Sales {
  id OrderId: UUID
  error NotReady
  error Closed
  event PlacedEvent { orderId: OrderId }
  aggregate Order {
    id: OrderId
    note: String
    state Draft
    state Placed { reason: String }
    state Done
${members}
  }
}`;
    const open = 'create command open(id: OrderId) -> Draft changes id = id, note';

    test('M029 points to the third transition when it is the first to branch', async () => {
        const dir = await project(
            order(`    initial Draft
    ${open}
    command step(x: Bool)
      Done -> Done
      Draft -> Placed
      Placed -> Placed | Done
      changes reason`),
        );
        const result = await run(dir, 'check', '--for-generation', '--format', 'json');
        expect(result.code).toBe(2);
        expect(JSON.parse(result.out.join('\n')).diagnostics).toEqual([
            expect.objectContaining({
                code: 'M029',
                line: 17,
                column: 7,
                message: expect.stringContaining("Transition 'Placed -> Placed | Done'"),
            }),
        ]);
    });

    const suspendTail = `Draft | Placed -> Draft | Placed
      requires ready { n.length > 0 } else NotReady
      changes note = n, reason = n
      emits PlacedEvent when -> Placed`;
    const cases = [
        {
            name: 'factory with multiple targets and an existing create command',
            members: `    create command open(id: OrderId) -> Done changes id = id, note
    create command fastOpen(id: OrderId, now: Bool) -> Draft | Placed changes id = id, note, reason`,
            tail: '-> Draft | Placed changes id = id, note, reason',
            conditions: ['!now', 'now'],
            initials: ['Done', 'Draft', 'Placed'],
            bodyHas: ['outcome toDraft: -> Draft select { … }\n    changes id = id, note\n', 'changes id = id, note, reason'],
        },
        {
            name: 'requirements, state-specific changes, filtered events, ensures and errors',
            members: `    ${open}
    command place(go: Bool, n: String)
      Draft -> Draft | Placed
      requires ok { n.length > 0 } else NotReady
      changes note = n /* copyable */, reason = "two  spaces"
      emits PlacedEvent when -> Placed
      ensures { after.note.length > 0 }
      errors Closed`,
            tail: `Draft -> Draft | Placed
      requires ok { n.length > 0 } else NotReady
      changes note = n /* copyable */, reason = "two  spaces"
      emits PlacedEvent when -> Placed
      ensures { after.note.length > 0 }
      errors Closed`,
            conditions: ['!go', 'go'],
            initials: ['Draft'],
            bodyHas: [
                'requires ok { n.length > 0 } else NotReady\n  outcome',
                'changes note = n\n    ensures { after.note.length > 0 }\n  outcome',
                'changes note = n, reason = "two  spaces"\n    emits PlacedEvent\n    ensures { after.note.length > 0 }\n  errors Closed',
            ],
        },
        {
            name: 'several transitions and targets repeated across transitions',
            members: `    initial Draft
    ${open}
    command step(x: Bool, n: String)
      Draft -> Draft | Placed
      Placed -> Placed | Done
      Done -> Done
      changes reason = n`,
            tail: `Draft -> Draft | Placed
      Placed -> Placed | Done
      Done -> Done
      changes reason = n`,
            conditions: ['!x', 'x', '!x', 'x'],
            initials: [],
            bodyHas: ['outcome draftToPlaced:', 'outcome placedToPlaced:', 'outcome placedToDone:', 'outcome doneToDone: Done -> Done\n'],
        },
        {
            name: 'an event filter that matches only some of the sources',
            members: `    initial Draft
    initial Placed
    ${open}
    command step(x: Bool)
      Draft | Placed -> Draft | Done
      emits PlacedEvent when Placed -> Done
      ensures {
        match (after) {
          Draft => true,
          Done => match (before) { Draft => true, Placed => emitted.PlacedEvent.orderId == after.id }
        }
      }`,
            tail: `Draft | Placed -> Draft | Done
      emits PlacedEvent when Placed -> Done
      ensures {
        match (after) {
          Draft => true,
          Done => match (before) { Draft => true, Placed => emitted.PlacedEvent.orderId == after.id }
        }
      }`,
            conditions: ['!x', 'x', 'x'],
            constantConditions: ['match (after) { Draft => true }', 'match (after) { Done => match (before) { Draft => true } }'],
            initials: [],
            bodyHas: [
                'outcome toDraft: Draft | Placed -> Draft',
                'outcome draftToDone: Draft -> Done select { … }\n    ensures',
                'Done => match (before) { Draft => true }',
                'outcome placedToDone: Placed -> Done select { … }\n    emits PlacedEvent',
                'Done => match (before) { Placed => emitted.PlacedEvent.orderId == after.id }',
            ],
        },
        {
            name: 'kinds with matching source and target sets',
            members: `    command suspend(x: Bool, n: String) ${suspendTail}
    command place(n: String) { outcome placed: Draft -> Placed changes reason = n }
    command complete() { outcome completed: Placed -> Done }
    kind Store {
      create command register(id: OrderId) { outcome registered: -> Draft changes id = id, note }
    }
    kind Center {
      create command enroll(id: OrderId) { outcome enrolled: -> Draft changes id = id, note }
    }`,
            tail: suspendTail,
            conditions: ['!x', 'x'],
            initials: [],
            keepBodyHas: [
                'requires ready { n.length > 0 } else NotReady\n  outcome',
                'outcome keepDraft: Draft -> Draft\n    changes note = n\n  outcome',
                'outcome keepPlaced: Placed -> Placed\n    changes note = n, reason = n\n    emits PlacedEvent',
            ],
            bodyHas: [
                'requires ready { n.length > 0 } else NotReady\n  outcome',
                'outcome toDraft: Draft | Placed -> Draft select { … }\n    changes note = n\n  outcome',
                'outcome toPlaced: Draft | Placed -> Placed select { … }\n    changes note = n, reason = n\n    emits PlacedEvent',
            ],
            code: 'M030',
        },
        {
            name: 'a repeated target alongside a real choice',
            members: `    initial Draft
    ${open}
    command finish(x: Bool) Draft -> Draft | Draft | Done`,
            tail: 'Draft -> Draft | Draft | Done',
            conditions: ['!x', 'x'],
            initials: [],
            bodyHas: ['outcome keepDraft: Draft -> Draft select { … }\n  outcome toDone: Draft -> Done select { … }'],
        },
        {
            name: 'legacy sources without a path from an initial state',
            members: `    command finish(x: Bool) Draft -> Draft | Done, Placed -> Placed changes reason`,
            tail: 'Draft -> Draft | Done, Placed -> Placed changes reason',
            conditions: ['!x', 'x'],
            initials: ['Draft', 'Placed'],
            bodyHas: ['outcome keepPlaced: Placed -> Placed\n    changes reason'],
        },
    ];

    for (const fixture of cases) {
        test(`round-trips the printed command body for ${fixture.name}`, async () => {
            const source = order(fixture.members);
            const dir = await project(source);
            const strict = await run(dir, 'check', '--for-generation', '--format', 'json');
            expect(strict.code).toBe(2);
            const report = JSON.parse(strict.out.join('\n'));
            const conversions = report.diagnostics.filter((d: { code: string }) => ['M029', 'M030'].includes(d.code));
            expect(conversions).toHaveLength(1);
            expect(conversions[0].code).toBe(fixture.code ?? 'M029');
            const hint: string = conversions[0].hint;
            expect(hint).not.toContain(' when ');
            const initials = [...hint.matchAll(/^  initial (\w+)$/gm)].map((match) => match[1]);
            expect(initials).toEqual(fixture.initials);
            const bodies = [...hint.matchAll(/^\{\n[\s\S]+?^\}$/gm)].map(([body]) => body);
            const options = [{ lines: fixture.bodyHas, conditions: fixture.conditions }];
            if (fixture.keepBodyHas) {
                expect(hint).toStartWith(`if no state changes:\n${bodies[0]}\notherwise:\n`);
                options.unshift({ lines: fixture.keepBodyHas, conditions: [] });
            } else {
                expect(hint).not.toContain('if no state changes');
            }
            expect(bodies).toHaveLength(options.length);
            for (const [index, { lines, conditions }] of options.entries()) {
                const body = bodies[index]!;
                for (const line of lines) expect(body).toContain(line);
                expect([...body.matchAll(/select \{ … \}/g)]).toHaveLength(conditions.length);
                const choices = [...conditions];
                const filled = body.replaceAll('select { … }', () => `select { ${choices.shift()} }`);
                const fixedSource = source
                    .replace(fixture.tail, filled)
                    .replace('    state Done\n', `    state Done\n${initials.map((state) => `    initial ${state}\n`).join('')}`);
                await writeFile(path.join(dir, 'model.dt'), fixedSource);
                const fixed = await run(dir, 'check', '--for-generation', '--format', 'json');
                expect(JSON.parse(fixed.out.join('\n')).diagnostics).toEqual(
                    (fixture.constantConditions ?? []).map((condition) =>
                        expect.objectContaining({
                            code: 'M062',
                            severity: 'warning',
                            message: expect.stringContaining(`'${condition}' is always true`),
                        }),
                    ),
                );
                expect(fixed.code).toBe(0);
            }
        });
    }

    test('a fully expressed model passes the generation gate', async () => {
        const dir = await project(
            DECLARED.replace('invariant decidedElsewhere "The caller must check the business rule."', 'invariant decidedElsewhere { true }'),
        );
        const result = await run(dir, 'check', '--for-generation', '--format', 'json');
        expect(result.code).toBe(0);
        expect(JSON.parse(result.out.join('\n')).summary.errors).toBe(0);
    });

    test('an external obligation requires contract tests when generating', async () => {
        const dir = await project(
            DECLARED.replace(
                'invariant decidedElsewhere "The caller must check the business rule."',
                'invariant decidedElsewhere "The caller must check the business rule." @externalCheck("The rule is maintained outside this model.")',
            ),
        );
        const ready = await run(dir, 'check', '--for-generation', '--format', 'json');
        expect(ready.code).toBe(0);
        expect(JSON.parse(ready.out.join('\n')).diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ severity: 'info' })]));

        const result = await run(dir, 'generate', 'ts', '--format', 'json');
        expect(result.code).toBe(3);
        const report = JSON.parse(result.out.join('\n'));
        expect(report.error).toContain('external checks require generate.ts.tests');
        expect(report.written).toBeUndefined();
        expect(await readdir(dir)).toEqual(['model.dt']);
    });

    test('the generation check and generator report the same target diagnostics in text and JSON', async () => {
        const dir = await project(`context X {
  primitive Code: String {
    value.matches("^(?=a)a$")
  }
}`);
        const ordinary = await run(dir, 'check', '--format', 'json');
        expect(ordinary.code).toBe(0);
        expect(JSON.parse(ordinary.out.join('\n')).diagnostics).toEqual([]);

        const checkText = await run(dir, 'check', '--for-generation');
        const generateText = await run(dir, 'generate', 'ts');
        expect(checkText.code).toBe(2);
        expect(generateText.code).toBe(2);
        const textDiagnostics = checkText.err.filter((line) => line.startsWith('model.dt:'));
        expect(textDiagnostics).toEqual(["model.dt:2:1 - error G001: The regex '^(?=a)a$' uses a construct outside DomainTrail's portable regex subset."]);
        expect(generateText.err.filter((line) => line.startsWith('model.dt:'))).toEqual(textDiagnostics);

        const checked = await run(dir, 'check', '--for-generation', '--format', 'json');
        expect(checked.code).toBe(2);
        expect(checked.err).toEqual([]);
        const { diagnostics } = JSON.parse(checked.out.join('\n'));
        expect(diagnostics).toEqual([expect.objectContaining({ file: 'model.dt', line: 2, column: 1, code: 'G001', severity: 'error' })]);

        const result = await run(dir, 'generate', 'ts', '--format', 'json');
        expect(result.code).toBe(2);
        expect(result.err).toEqual([]);
        const report = JSON.parse(result.out.join('\n'));
        expect(report.diagnostics).toEqual(diagnostics);
        expect(report.written).toBeUndefined();
        expect(await readdir(dir)).toEqual(['model.dt']);
    });
});
