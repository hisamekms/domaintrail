import { afterAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { cliDeps, runCli } from '@domaintrail/dt';
import { workspaceDirs } from '@domaintrail/workspace';
import { check, generateFromAnalysis, linkNodeModules, tempCopyOfExamples } from './helpers.js';

const ROOT = path.join(import.meta.dir, '..');
const dirs: string[] = [];
afterAll(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
});

const TSC_FLAGS = [
    '--ignoreConfig',
    '--noEmit',
    '--strict',
    '--noUnusedLocals',
    '--noUnusedParameters',
    '--target',
    'ES2023',
    '--module',
    'preserve',
    '--moduleResolution',
    'bundler',
    '--verbatimModuleSyntax',
    '--types',
    'bun',
    '--lib',
    'ES2023,DOM',
];

/** Type-checks files strictly; `exact` adds `exactOptionalPropertyTypes` (which the generated tests are written for). */
function tsc(dir: string, files: string[], exact = true, additionalFlags: readonly string[] = []): string {
    const flags = exact ? [...TSC_FLAGS, '--exactOptionalPropertyTypes'] : TSC_FLAGS;
    const r = Bun.spawnSync([process.execPath, path.join(ROOT, 'node_modules', '.bin', 'tsc'), ...flags, ...additionalFlags, ...files], { cwd: dir });
    return r.stdout.toString() + r.stderr.toString();
}

/** A temporary directory that resolves fast-check and domaintrail/testing from this repository. */
async function tempDir(): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-contract-'));
    dirs.push(dir);
    await linkNodeModules(dir);
    return dir;
}

const MODEL = {
    'shop.dt': `
context Shop {
  id CartId: UUID

  primitive Qty: Int { value in 1..10 }

  primitive Code: String {
    invariant format { value.matches("^[A-Z]{2}[0-9]$") }
    invariant reserved "予約語でない"
    invariant short { value.length <= 3 }
  }

  value Line {
    code: Code
    qty: Qty
  }

  aggregate Cart {
    id: CartId
    lines: Line[0..*]

    invariant distinctCodes { lines.unique(l => l.code) }

    state Open

    state Closed {
      total: Int

      invariant positive { total > 0 }
      invariant totalOfLines { total == lines.sum(line => line.qty) }
    }

    create command start(id: CartId)
      -> Open
      changes id = id, lines
      emits Opened

    command add(line: Line, limit: Int)
      Open -> Open
      requires fresh { lines.every(l => l.code != line.code) } else Duplicate
      requires underLimit { (limit > 0 ? lines.length < limit : null) ?? false } else Full
      requires allowed "許可された商品" else Forbidden
      changes lines = [...before.lines, line]
      emits Added[2..3]

    command close()
      Open -> Closed
      requires notEmpty { lines.length > 0 } else Empty
      changes total
      ensures { after.total >= before.lines.length }
  }

  event Opened {
    cart: CartId
  }

  event Added {
    cart: CartId
  }

  error Duplicate
  error Full
  error Forbidden
  error Empty
}
`,
};

const dir = await tempDir();
{
    const a = await check(MODEL);
    expect(a.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    for (const f of generateFromAnalysis(a, {}, { dir: 'tests', runner: 'bun' })) {
        await mkdir(path.dirname(path.join(dir, f.path)), { recursive: true });
        await writeFile(path.join(dir, f.path), f.content);
    }
}
const domain = await import(path.join(dir, 'index.ts'));
// Generic decision helpers are internal; this contract harness exercises them through the test-only runtime path.
const runtime = await import(path.join(dir, '_runtime.ts'));
const tests = await import(path.join(dir, 'tests', 'index.ts'));
const testing = await import(path.join(dir, 'node_modules', 'domaintrail', 'testing', 'index.ts'));
const { Shop, ok, err } = domain;
const { decide } = runtime;

const forbidden = (code: string): boolean => code.startsWith('Z');
const added = (cart: { id: string }, n: number) => ({ 'Shop.Added': Array.from({ length: n }, () => ({ type: 'Shop.Added', cart: cart.id })) });

/** A correct implementation; `change` replaces some of its parts. */
function cart(change: Record<string, unknown> = {}) {
    return {
        start: decide(Shop.CartShape, ({ id }: { id: string }) =>
            ok({ Open: { set: { id, lines: [] }, events: { 'Shop.Opened': { type: 'Shop.Opened', cart: id } } } }),
        ),
        add: decide(Shop.CartShape, {
            Open: (c: any, { line, limit }: any) => {
                if (c.lines.some((l: any) => l.code === line.code)) return err({ type: 'Shop.Duplicate' });
                if (!(c.lines.length < limit)) return err({ type: 'Shop.Full' });
                if (forbidden(line.code)) return err({ type: 'Shop.Forbidden' });
                return ok({ Open: { set: { lines: [...c.lines, line] }, events: added(c, 2) } });
            },
        }),
        close: decide(Shop.CartShape, {
            Open: (c: any) => {
                if (c.lines.length === 0) return err({ type: 'Shop.Empty' });
                return ok({ Closed: { set: { total: c.lines.reduce((n: number, l: any) => n + l.qty, 0) }, events: {} } });
            },
        }),
        ...change,
    };
}

const makeQty = (v: number) => {
    if (!Number.isInteger(v)) return err({ type: 'Shop.InvalidQty', value: v, invariant: 'integer' });
    return v >= 1 && v <= 10 ? ok(v) : err({ type: 'Shop.InvalidQty', value: v, invariant: 'valid' });
};
const makeCode = (v: string) => {
    if (!/^[A-Z]{2}[0-9]$/.test(v)) return err({ type: 'Shop.InvalidCode', value: v, invariant: 'format' });
    if (v === 'AA0') return err({ type: 'Shop.InvalidCode', value: v, invariant: 'reserved' });
    if (v.length > 3) return err({ type: 'Shop.InvalidCode', value: v, invariant: 'short' });
    return ok(v);
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const makeCartId = (v: string) => (UUID.test(v) ? ok(v) : err({ type: 'Shop.InvalidCartId', value: v, invariant: 'uuid' }));

/** Runs every case of a suite: the error message of each that fails, by name; todo cases as 'todo'. */
async function run(suite: unknown): Promise<Record<string, string | undefined>> {
    const out: Record<string, string | undefined> = {};
    for (const c of testing.cases(suite)) {
        if (c.todo) {
            out[c.name] = 'todo';
            continue;
        }
        try {
            await c.run();
            out[c.name] = undefined;
        } catch (e) {
            out[c.name] = (e as Error).message;
        }
    }
    return out;
}

const failing = (r: Record<string, string | undefined>): string[] => Object.keys(r).filter((k) => r[k] !== undefined && r[k] !== 'todo');
const todos = (r: Record<string, string | undefined>): string[] => Object.keys(r).filter((k) => r[k] === 'todo');
const contract = (impl: object, options: object = {}) => tests.Shop.contract(impl, options);

describe('generated contract tests', () => {
    test('type-check strictly, with the bun adapter', () => {
        expect(tsc(dir, ['index.ts', 'tests/index.ts', 'tests/_register.ts', 'tests/Shop.ts'])).toBe('');
    });

    test('pass for a correct implementation, with todo cases for the constraints without an expression', async () => {
        const r = await run(contract({ make: { Qty: makeQty, Code: makeCode, CartId: makeCartId }, Cart: cart() }));
        expect(failing(r)).toEqual([]);
        expect(todos(r)).toEqual([
            "Shop > domain primitives > invariant 'reserved' of Shop.Code is not expressed in the DSL and not checked: pass a check in options.declared",
            "Shop > Cart > requirement 'allowed' of Cart.add is not expressed in the DSL and not checked: pass a check in options.declared",
        ]);
        expect(Object.keys(r)).toEqual(
            expect.arrayContaining([
                'Shop > domain primitives > makeQty accepts exactly the values that hold the invariants of Qty, reporting the first one violated',
                'Shop > Cart > Cart.add returns the error of the first requirement that does not hold, and none of their errors when all hold',
                'Shop > Cart > Cart.close makes an aggregate that holds the invariants of its state',
                'Shop > Cart > Cart.add emits Shop.Added[2..3] as many times as declared',
                'Shop > Cart > Cart.start is pure: the same input gives the same result, and the input is not changed',
            ]),
        );
    });

    test('the declared checks passed in are tested like the generated ones', async () => {
        const declared = {
            Shop: {
                Code: { reserved: (v: string) => v !== 'AA0' },
                AddCartCommand: { allowed: (_c: unknown, { line }: { line: { code: string } }) => !forbidden(line.code) },
            },
        };
        const r = await run(contract({ make: { Code: makeCode }, Cart: cart() }, { declared }));
        expect(failing(r)).toEqual([]);
        expect(todos(r)).toEqual([]);
        // an implementation that ignores `allowed` is now caught
        const lax = cart({
            add: decide(Shop.CartShape, { Open: (c: any, { line }: any) => ok({ Open: { set: { lines: [...c.lines, line] }, events: added(c, 2) } }) }),
        });
        expect(
            failing(
                await run(
                    contract(
                        { Cart: lax },
                        {
                            declared,
                            examples: {
                                Cart: {
                                    commands: {
                                        add: [
                                            [
                                                { state: 'Open', id: 'c', lines: [] },
                                                { line: { code: 'ZZ1', qty: 1 }, limit: 5 },
                                            ],
                                        ],
                                    },
                                },
                            },
                        },
                    ),
                ),
            ),
        ).toContain('Shop > Cart > Cart.add returns the error of the first requirement that does not hold, and none of their errors when all hold');
    });

    test('T1 catches a constructor with an off-by-one range, and one that reports the wrong invariant', async () => {
        const offByOne = (v: number) => (v === 11 ? ok(v) : makeQty(v));
        const r1 = await run(contract({ make: { Qty: offByOne } }));
        expect(failing(r1)).toHaveLength(1);
        expect(Object.values(r1).join()).toContain("makeQty(11) accepted a value that violates 'valid'");
        const wrongOrder = (v: string) => (v.length > 3 ? err({ type: 'Shop.InvalidCode', value: v, invariant: 'short' }) : makeCode(v));
        const r2 = await run(contract({ make: { Code: wrongOrder } }));
        expect(Object.values(r2).join()).toMatch(
            /returned the error \{"type":"Shop.InvalidCode","value":".*","invariant":"short"\}; expected \{ type: 'Shop.InvalidCode', value: ".*", invariant: 'format' \}/,
        );
    });

    test('T1 catches an ID on UUID whose constructor accepts any string, or only lower case', async () => {
        const r1 = await run(contract({ make: { CartId: (v: string) => ok(v) } }));
        expect(failing(r1)).toHaveLength(1);
        expect(Object.values(r1).join()).toContain("accepted a value that violates 'uuid'");
        const lower = (v: string) => (/^[0-9a-f-]{36}$/.test(v) ? makeCartId(v) : err({ type: 'Shop.InvalidCartId', value: v, invariant: 'uuid' }));
        expect(failing(await run(contract({ make: { CartId: lower } })))).toHaveLength(1);
        expect(failing(await run(contract({ make: { CartId: makeCartId } })))).toEqual([]);
    });

    test('T2 catches requirements checked in the wrong order, a missing one, and an error returned although all hold', async () => {
        const name = 'Shop > Cart > Cart.add returns the error of the first requirement that does not hold, and none of their errors when all hold';
        const add = (body: (c: any, params: any) => unknown) => cart({ add: decide(Shop.CartShape, { Open: body }) });
        const swapped = add((c, { line, limit }) => {
            if (!(c.lines.length < limit)) return err({ type: 'Shop.Full' });
            if (c.lines.some((l: any) => l.code === line.code)) return err({ type: 'Shop.Duplicate' });
            return ok({ Open: { set: { lines: [...c.lines, line] }, events: added(c, 2) } });
        });
        expect((await run(contract({ Cart: swapped })))[name]).toContain("requirement 'fresh' is the first that does not hold: expected Shop.Duplicate");
        const missing = add((c, { line }) => ok({ Open: { set: { lines: [...c.lines, line] }, events: added(c, 2) } }));
        expect((await run(contract({ Cart: missing })))[name]).toContain('succeeded, but requirement');
        const strict = add((c) => (c.lines.length > 2 ? err({ type: 'Shop.Full' }) : ok({ Open: { set: { lines: c.lines }, events: added(c, 2) } })));
        expect((await run(contract({ Cart: strict })))[name]).toBeDefined();
    });

    test('T3 catches an aggregate that violates the invariants of its target state', async () => {
        const zero = cart({
            close: decide(Shop.CartShape, {
                Open: (c: any) => (c.lines.length ? ok({ Closed: { set: { total: 0 }, events: {} } }) : err({ type: 'Shop.Empty' })),
            }),
        });
        const r = await run(contract({ Cart: zero }));
        expect(failing(r)).toEqual([
            'Shop > Cart > Cart.close satisfies its postconditions',
            'Shop > Cart > Cart.close makes an aggregate that holds the invariants of its state',
        ]);
        expect(Object.values(r).join()).toContain("made an aggregate that violates 'positive'");
    });

    test('T3 reports the command and invariant when a bound decision throws', async () => {
        const close = Shop.decideCloseCart({
            Open: (c: any) => ok({ Closed: { set: { total: c.lines.reduce((n: number, l: any) => n + l.qty, 0) + 1 }, events: {} } }),
        });
        const result = await run(contract({ Cart: cart({ close }) }));
        expect(result['Shop > Cart > Cart.close makes an aggregate that holds the invariants of its state']).toContain(
            "DomainTrail invariant violated: Shop.Cart.close outcome 'Closed' violates totalOfLines.",
        );
    });

    test('T4 catches an event count outside bounds the types cannot express', async () => {
        const once = cart({
            add: decide(Shop.CartShape, {
                Open: (c: any, { line, limit }: any) =>
                    c.lines.some((l: any) => l.code === line.code)
                        ? err({ type: 'Shop.Duplicate' })
                        : c.lines.length >= limit
                          ? err({ type: 'Shop.Full' })
                          : forbidden(line.code)
                            ? err({ type: 'Shop.Forbidden' })
                            : ok({ Open: { set: { lines: [...c.lines, line] }, events: added(c, 1) } }),
            }),
        });
        const r = await run(contract({ Cart: once }));
        expect(failing(r)).toEqual(['Shop > Cart > Cart.add emits Shop.Added[2..3] as many times as declared']);
        expect(Object.values(r).join()).toContain('emitted Shop.Added 1 times; declared Shop.Added[2..3]');
    });

    test('T5 catches randomness and a changed input', async () => {
        const random = cart({
            start: decide(Shop.CartShape, ({ id }: { id: string }) =>
                ok({
                    Open: {
                        set: { id, lines: Math.random() < 2 ? [{ code: `A${Math.floor(Math.random() * 1e9)}`, qty: 1 }] : [] },
                        events: { Opened: { type: 'Opened', cart: id } },
                    },
                }),
            ),
        });
        expect(failing(await run(contract({ Cart: random })))).toContain(
            'Shop > Cart > Cart.start is pure: the same input gives the same result, and the input is not changed',
        );
        const mutating = cart({
            close: decide(Shop.CartShape, {
                Open: (c: any) => {
                    if (c.lines.length === 0) return err({ type: 'Shop.Empty' });
                    c.lines.push(c.lines[0]);
                    return ok({ Closed: { set: { total: 1 }, events: {} } });
                },
            }),
        });
        const r = await run(contract({ Cart: mutating }));
        expect(r['Shop > Cart > Cart.close is pure: the same input gives the same result, and the input is not changed']).toContain('changed its input');
    });

    test('T7 catches a wrong changes value', async () => {
        const wrong = cart({
            add: decide(Shop.CartShape, {
                Open: (c: any, { line }: any) =>
                    c.lines.some((l: any) => l.code === line.code)
                        ? err({ type: 'Shop.Duplicate' })
                        : ok({ Open: { set: { lines: c.lines }, events: added(c, 2) } }),
            }),
        });
        const name = 'Shop > Cart > Cart.add satisfies its postconditions';
        const good = await run(contract({ Cart: cart() }));
        expect(good[name]).toBeUndefined();
        const result = await run(contract({ Cart: wrong }));
        expect(result[name]).toContain('violates postcondition (changes lines)');
        expect(result[name]).toContain('lines = [... before.lines, line]');
    });

    test('T7 catches a field omitted from changes that was changed', async () => {
        const wrong = cart({
            close: decide(Shop.CartShape, {
                Open: (c: any) =>
                    c.lines.length === 0
                        ? err({ type: 'Shop.Empty' })
                        : ok({ Closed: { set: { total: c.lines.reduce((n: number, l: any) => n + l.qty, 0), lines: [] }, events: {} } }),
            }),
        });
        const name = 'Shop > Cart > Cart.close satisfies its postconditions';
        const good = await run(contract({ Cart: cart() }));
        expect(good[name]).toBeUndefined();
        const result = await run(contract({ Cart: wrong }));
        expect(result[name]).toContain('violates postcondition (unchanged lines)');
        expect(result[name]).toContain('unchanged lines');
    });

    test('T7 accepts a cleared optional field and rejects a retained value on create and transition', async () => {
        const source = `context Tasks {
  id WorkId: UUID
  aggregate Work {
    id: WorkId
    note: String?
    initial Open
    state Open
    create command start(id: WorkId) -> Open changes id = id, note = null
    command clear() { outcome cleared: Open -> Open changes note = null }
  }
}`;
        const analysis = await check({ 'work.dt': source });
        expect(analysis.diagnostics).toEqual([]);
        const workspace = await tempDir();
        for (const file of generateFromAnalysis(analysis, {}, { dir: 'tests', runner: 'bun', ruleContexts: ['Tasks'] })) {
            const target = path.join(workspace, file.path);
            await mkdir(path.dirname(target), { recursive: true });
            await writeFile(target, file.content);
        }
        const { Tasks } = await import(path.join(workspace, 'tests', 'index.ts'));
        const { $proposedClearWorkField } = await import(path.join(workspace, 'Tasks.ts'));
        const create = 'Tasks > Work > Work.start satisfies its postconditions';
        const clear = 'Tasks > Work > Work.clear satisfies its postconditions';
        const before = { id: '00000000-0000-0000-0000-000000000000', state: 'Open', note: 'keep me' };
        const examples = { Work: { commands: { clear: [[before]] } } };
        const implementation = (keep: boolean) => ({
            Work: {
                start: ({ id }: { id: string }) => ok({ Open: { aggregate: { ...before, id, note: keep ? before.note : undefined }, events: {} } }),
                clear: (aggregate: typeof before) => ok({ cleared: { aggregate: { ...aggregate, note: keep ? aggregate.note : undefined }, events: {} } }),
            },
        });
        const good = await run(Tasks.contract(implementation(false), { examples }));
        expect($proposedClearWorkField('cleared', 'note', 'Open', undefined, before, undefined)).toBeUndefined();
        expect(Object.keys(good)).toEqual(expect.arrayContaining([create, clear]));
        expect(good[create]).toBeUndefined();
        expect(good[clear]).toBeUndefined();
        const result = await run(Tasks.contract(implementation(true), { examples }));
        for (const name of [create, clear]) {
            expect(result[name]).toContain('violates postcondition (changes note)');
            expect(result[name]).toContain('note = null');
        }
    });

    test('T7 catches a violated ensures conjunct', async () => {
        const wrong = cart({
            close: decide(Shop.CartShape, {
                Open: (c: any) => (c.lines.length === 0 ? err({ type: 'Shop.Empty' }) : ok({ Closed: { set: { total: 1 }, events: {} } })),
            }),
        });
        const name = 'Shop > Cart > Cart.close satisfies its postconditions';
        const good = await run(contract({ Cart: cart() }));
        expect(good[name]).toBeUndefined();
        const result = await run(
            contract(
                { Cart: wrong },
                {
                    examples: {
                        Cart: {
                            commands: {
                                close: [
                                    [
                                        {
                                            state: 'Open',
                                            id: 'c',
                                            lines: [
                                                { code: 'AB1', qty: 2 },
                                                { code: 'CD2', qty: 2 },
                                            ],
                                        },
                                    ],
                                ],
                            },
                        },
                    },
                },
            ),
        );
        expect(result[name]).toContain('violates postcondition (ensures)');
        expect(result[name]).toContain('after.total >= before.lines.length');
    });

    test('T7 catches a create command that sets a field to the wrong value', async () => {
        const wrong = cart({
            start: decide(Shop.CartShape, ({ id }: { id: string }) =>
                ok({ Open: { set: { id: `${id}-wrong`, lines: [] }, events: { 'Shop.Opened': { type: 'Shop.Opened', cart: id } } } }),
            ),
        });
        const name = 'Shop > Cart > Cart.start satisfies its postconditions';
        const good = await run(contract({ Cart: cart() }));
        expect(good[name]).toBeUndefined();
        const result = await run(contract({ Cart: wrong }));
        expect(result[name]).toContain('violates postcondition (changes id)');
        expect(result[name]).toContain("for outcome 'Open': id = id");
    });

    test('are deterministic: the same seed gives the same failure, and the seed is an option', async () => {
        const zero = cart({ close: decide(Shop.CartShape, { Open: () => ok({ Closed: { set: { total: 0 }, events: {} } }) }) });
        // the messages without the stack traces of the errors they report
        const messages = async (options: object = {}) =>
            Object.values(await run(contract({ Cart: zero }, options)))
                .map((m) => m?.replace(/^\s+at .*$/gm, ''))
                .join('\n');
        const a = await messages();
        expect(a).toBe(await messages());
        expect(a).toContain('seed: 42');
        expect(await messages({ seed: 7 })).toContain('seed: 7');
    });

    test('examples run first; an example that violates the invariants is reported', async () => {
        const bad = {
            state: 'Open',
            id: 'c',
            lines: [
                { code: 'AB1', qty: 1 },
                { code: 'AB1', qty: 2 },
            ],
        };
        const r = await run(contract({ Cart: cart() }, { examples: { Cart: { commands: { close: [[bad]] } } } }));
        expect(Object.values(r).join()).toContain("Example 1 of Cart.close: the aggregate violates 'distinctCodes'");
        const r2 = await run(contract({ Cart: cart() }, { examples: { Cart: { states: { Open: [bad] } } } }));
        expect(Object.values(r2).join()).toContain("Example 1 of Shop.OpenCart violates 'distinctCodes'");
    });

    test('an override that rarely holds the invariants names the violated invariant and override hook', async () => {
        const fc = await import('fast-check');
        const r = await run(contract({ Cart: cart() }, { arbitraries: { Shop: { Qty: fc.integer({ min: 100, max: 1_000_000 }) } } }));
        const messages = Object.values(r).join();
        expect(messages).toContain("Generating inputs for Shop.Qty failed 1000 times in a row. Rejected by 'valid' (1000/1000).");
        expect(messages).toContain('contract(impl, { arbitraries: { Shop: { Qty: … } } })');
    });

    test('a state override can construct a total from the drawn lines and is still checked', async () => {
        const fc = await import('fast-check');
        const open = tests.Shop.arbitraries().OpenCart as import('fast-check').Arbitrary<{
            id: string;
            lines: readonly { code: string; qty: number }[];
        }>;
        const withLines = open.filter((value) => value.lines.length > 0);
        const sample = (ClosedCart: import('fast-check').Arbitrary<unknown>) =>
            fc.sample(tests.Shop.arbitraries({ arbitraries: { Shop: { ClosedCart } } }).ClosedCart, { seed: 42, numRuns: 20 });
        const invalid = withLines.map((value) => ({ ...value, state: 'Closed', total: 0 }));
        expect(() => sample(invalid)).toThrow(/Shop\.ClosedCart.*'positive' \(1000\/1000\), 'totalOfLines' \(1000\/1000\).*Shop: \{ ClosedCart:/);
        const balanced = withLines.map((value) => ({ ...value, state: 'Closed', total: value.lines.reduce((total, line) => total + line.qty, 0) }));
        const values = sample(balanced);
        expect(values).toHaveLength(20);
        expect(values.every((value) => Shop.checkClosedCart(value).length === 0)).toBe(true);
    });
});

test('contract inputs exercise comparisons without command examples', async () => {
    const analysis = await check({
        'audit.dt': `context Audit { primitive Record: String { invariant reviewed "Reviewed by the host" } }`,
        'gate.dt': `context Access {
  id GateId: UUID
  id EntryId: UUID
  primitive Code: String { value.length > 0 }
  primitive Pin: String { value.length > 0 }
  primitive Level: Int { value in 1..1000 }
  value Address { line: String }
  value Entry {
    id: EntryId
    status: String
    invariant usableStatus { status != "reserved" }
    invariant audited "Audited by the host"
  }
  error Refused
  function recognized(code: Code): Bool { code == "north-gate" || code == "south-gate" }
  function canEnter(code: Code): Bool { recognized(code) }
  aggregate Gate {
    id: GateId
    hold: String
    pin: Pin
    shipping: Address
    attempts: Int
    entries: Entry[1..3]
    invariant attemptsBelowMaximum { attempts <= 1000 }
    state Open
    initial Open
    command release() Open -> Open
      requires exact { hold == "base-unavailable" } else Refused
    command recognize(code: Code) Open -> Open
      requires exact { canEnter(code) } else Refused
    command unlock(code: Pin) Open -> Open
      requires exact { code == pin } else Refused
    command find(entry: EntryId) Open -> Open
      requires known { entries.map(e => e.id).includes(entry) } else Refused
    command reach(level: Level) Open -> Open
      requires minimum { level >= 1000 } else Refused
    command exhaust() Open -> Open
      requires limit { attempts >= 1000 } else Refused
    command proceed() Open -> Open
      requires ready { entries.some(e => e.status == "passed" || e.status == "reserved") } else Refused
    command deliver(address: Address) Open -> Open
      requires sameAddress { address == shipping } else Refused
    command choose(code: Code) {
      outcome North: Open -> Open select { code == "north-gate" }
      outcome Other: Open -> Open select { code != "north-gate" }
    }
  }
}`,
    });
    expect(analysis.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const workspace = await tempDir();
    for (const file of generateFromAnalysis(analysis, {}, { dir: 'tests' })) {
        const target = path.join(workspace, file.path);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, file.content);
    }
    // The named command's generated availability callback has an unused params argument.
    expect(tsc(workspace, ['tests/index.ts'], true, ['--noUnusedParameters', 'false'])).toBe('');
    const file = path.join(workspace, 'comparisons.test.ts');
    await writeFile(
        file,
        `import { expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { cases } from 'domaintrail/testing';
import { Access } from './tests/index.js';

const success = (aggregate, outcome = 'Open') => ({ ok: true, value: { [outcome]: { aggregate, events: {} } } });
const foreignEntry = { id: '00000000-0000-4000-8000-000000000000', status: 'passed' };
const run = ({ broken, declared, overrideEntry = false } = {}) => {
    const seen = {};
    const pins = new Set();
    const ids = new Set();
    const pin = fc.uuid().map((value) => {
        const result = 'pin-' + value;
        pins.add(result);
        return result;
    });
    const entryId = fc.uuid().map((value) => {
        const result = 'abcd1234' + value.slice(8);
        ids.add(result);
        return result;
    });
    const checked = (name, predicate) => (gate, params) => {
        expect(gate.attempts).toBeLessThanOrEqual(1000);
        expect(gate.entries.every((e) => e.status !== 'reserved')).toBe(true);
        const accepted = predicate(gate, params);
        (seen[name] ??= []).push({ gate, params, accepted });
        if (!accepted || (broken === 'release' && name === 'release')) return { ok: false, error: { type: 'Access.Refused' } };
        return success(gate);
    };
    const suite = Access.contract({ Gate: {
        release: checked('release', (gate) => gate.hold === 'base-unavailable'),
        recognize: checked('recognize', (_, { code }) => code === 'north-gate' || code === 'south-gate'),
        unlock: checked('unlock', (gate, { code }) => {
            expect(pins.has(gate.pin) && pins.has(code)).toBe(true);
            return gate.pin === code;
        }),
        find: checked('find', (gate, { entry }) => {
            expect(ids.has(entry)).toBe(true);
            if (!overrideEntry) expect(gate.entries.every((e) => ids.has(e.id))).toBe(true);
            return gate.entries.some((e) => e.id === entry);
        }),
        reach: checked('reach', (_, { level }) => {
            expect(level).toBeGreaterThanOrEqual(1);
            expect(level).toBeLessThanOrEqual(1000);
            return level === 1000;
        }),
        exhaust: checked('exhaust', (gate) => gate.attempts === 1000),
        proceed: checked('proceed', (gate) => gate.entries.some((e) => e.status === 'passed')),
        deliver: checked('deliver', (gate, { address }) =>
            broken === 'deliver' ? gate.shipping === address : gate.shipping.line === address.line),
        choose: (gate, { code }) => {
            (seen.choose ??= []).push(code);
            return success(gate, code === 'north-gate' ? 'North' : 'Other');
        },
    } }, {
        declared,
        arbitraries: { Access: {
            Code: fc.constant('blocked'), Pin: pin, EntryId: entryId,
            Address: fc.uuid().map((line) => ({ line })),
            ...(overrideEntry && { Entry: fc.constant(foreignEntry) }),
        } },
    });
    for (const item of cases(suite)) {
        if (item.name.includes('first requirement') || item.name.includes('selects one applicable named outcome')) item.run();
    }
    return seen;
};

test('the same seed reaches the comparisons and still produces refusals', () => {
    const seen = run();
    for (const [name, draws] of Object.entries(seen)) {
        if (name === 'choose') {
            expect(new Set(draws)).toEqual(new Set(['blocked', 'north-gate']));
        } else {
            expect(new Set(draws.map((draw) => draw.accepted))).toEqual(new Set([true, false]));
        }
    }
    expect(new Set(seen.recognize.map((draw) => draw.params.code))).toEqual(new Set(['blocked', 'north-gate', 'south-gate']));
    expect(seen.exhaust.some((draw) => draw.gate.attempts === 999)).toBe(true);
    expect(run()).toEqual(seen);
    expect(run({ declared: { Audit: { Record: { reviewed: () => true } } } })).toEqual(seen);
});

test('fast-check reports the failing comparison value after shrinking', () => {
    expect(() => run({ broken: 'release' })).toThrow(/Counterexample: .*base-unavailable/);
});

test('an enclosing override cannot supply an ID to an independently overridden parameter', () => {
    const { find } = run({ overrideEntry: true });
    expect(find.every(({ accepted }) => !accepted)).toBe(true);
});

test('reference equality refuses a valid input with structurally equal addresses', () => {
    expect(() => run({ broken: 'deliver' })).toThrow(/Gate\\.deliver.*although every requirement holds/);
});
`,
    );
    const result = Bun.spawnSync([process.execPath, 'test', file], { cwd: workspace, env: process.env });
    expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
});

test.each(['bun', 'node'] as const)('%s contracts report only commands that ran without accepting an input', async (runner) => {
    const source = `context Access {
  id GateId: UUID
  primitive Code: String { invariant nonempty { value.length > 0 } }
  error WrongCode
  error Locked
  error OutsideHours
  aggregate Gate {
    id: GateId
    visits: Int
    state Open
    create command open(id: GateId, code: Code, isUnlocked: Bool)
      -> Open
      requires exact { code.matches("^admit$") } else WrongCode
      requires unlocked { isUnlocked } else Locked
      changes id = id, visits = 0
    command enter(code: Code)
      Open -> Open
      requires exact { code == "admit" } else WrongCode
    command visit()
      Open -> Open
      requires available "checked by the host" else OutsideHours
    command wait() Open -> Open errors OutsideHours
    command stay() Open -> Open
    command broken(code: Code) Open -> Open
      changes visits = 0
      errors OutsideHours
  }
}`;
    const analysis = await check({ 'gate.dt': source });
    expect(analysis.diagnostics).toEqual([]);
    const workspace = await tempDir();
    for (const file of generateFromAnalysis(analysis, {}, { dir: 'tests', runner })) {
        const target = path.join(workspace, file.path);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, file.content);
    }
    const testFile = path.join(workspace, 'gate.test.ts');
    await writeFile(
        testFile,
        `import * as fc from 'fast-check';
import { Access, register } from './tests/index.js';
const gate = { state: 'Open', id: '00000000-0000-4000-8000-000000000000', visits: 0 };
const accepted = (aggregate) => ({ ok: true, value: { Open: { aggregate, events: {} } } });
const refused = (error) => ({ ok: false, error: { type: 'Access.' + error } });
register(Access.contract({ Gate: {
    open: ({ code }) => refused(code === 'admit' ? 'Locked' : 'WrongCode'),
    enter: (before, { code }) => code === 'admit' ? accepted(before) : refused('WrongCode'),
    visit: () => refused('OutsideHours'),
    wait: () => refused('OutsideHours'),
    stay: accepted,
    broken: (_, params) => {
        if (process.env.BREAK_COMMAND) params.code = 'changed';
        return refused('OutsideHours');
    },
} }, {
    runs: 4,
    arbitraries: { Access: { Code: fc.constant('blocked') } },
    examples: { Gate: { commands: {
        open: [[{ id: gate.id, code: 'admit', isUnlocked: false }]],
        enter: [[gate, { code: 'admit' }]],
    } } },
}));
`,
    );
    const compiledFile = path.join(workspace, 'gate.test.mjs');
    if (runner === 'node') {
        const compiled = await Bun.build({ entrypoints: [testFile], target: 'node', external: ['fast-check'] });
        await Bun.write(compiledFile, compiled.outputs[0]!);
    }
    const run = (filter: string, extraEnv: Record<string, string> = {}) => {
        const command =
            runner === 'bun'
                ? [process.execPath, 'test', testFile, '-t', filter]
                : ['node', '--test', '--test-reporter=spec', '--test-name-pattern', filter, compiledFile];
        const result = Bun.spawnSync(command, {
            cwd: workspace,
            env: { ...process.env, ...extraEnv },
        });
        const output = result.stderr.toString() + result.stdout.toString();
        return { ...result, output, reports: output.split('\n').filter((line) => line.startsWith('[contract]')) };
    };
    const all = run('Gate[.](open|enter|visit|wait|stay)');
    expect(all.exitCode, all.output).toBe(0);
    expect(all.reports, all.output).toHaveLength(3);
    const openReports = all.reports.filter((line) => line.includes('Gate.open:'));
    expect(openReports).toHaveLength(1);
    expect(openReports[0]).toContain(
        "no input was accepted out of 4 inputs. Checks on a successful result checked nothing. Refusals: requirement 'exact': 3; requirement 'unlocked': 1.",
    );
    expect(openReports[0]).toContain('examples: { Gate: { commands: { open: … } } }');
    expect(all.reports.find((line) => line.includes('Gate.visit:'))).toContain(
        "error 'Access.OutsideHours' could come from 'available' (no DSL expression or supplied check)",
    );
    expect(all.reports.find((line) => line.includes('Gate.wait:'))).toContain("error 'Access.OutsideHours' is not declared by any requirement");
    expect(run('Gate[.](open|enter|visit|wait|stay)').reports).toEqual(all.reports);

    for (const filter of ['Gate.open satisfies its postconditions', 'Gate.open returns the error of the first requirement']) {
        const filtered = run(filter);
        expect(filtered.exitCode, filtered.output).toBe(0);
        expect(filtered.reports).toEqual(openReports);
    }

    const failed = run('Gate.broken', { BREAK_COMMAND: '1' });
    expect(failed.exitCode, failed.output).toBe(1);
    expect(failed.output).toContain('changed its input');
    expect(failed.reports).toEqual([]);

    const mutation = run('Gate.open', { DT_MUTATION_OVERLAY: 'mutation manifest' });
    expect(mutation.exitCode, mutation.output).toBe(0);
    expect(mutation.reports).toEqual([]);
});

test('generated contracts report malformed match fields from policies and command results', async () => {
    const model = await check({
        'review.dt': `context Review {
          enum Action { Approve Decline }
          union Detail {
            Empty
            Given {
              action: Action
              invariant approved { match (action) { Approve => true, Decline => false } }
            }
          }
          value Request {
            detail: Detail
            invariant present { match (detail) { Empty => false, Given => true } }
          }
          id TicketId: UUID
          aggregate Ticket {
            id: TicketId
            detail: Detail
            invariant present { match (detail) { Empty => false, Given => true } }
            initial Open
            state Open
            create command receive(id: TicketId, detail: Detail, request: Request) {
              outcome received: -> Open changes id, detail
            }
          }
          event Submitted
          policy ReceiveSubmission when Submitted -> Ticket.receive by application
        }`,
    });
    expect(model.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    const generated = await tempDir();
    for (const file of generateFromAnalysis(model, {}, { dir: 'tests' }, { Review: 'required' })) {
        const target = path.join(generated, file.path);
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, file.content);
    }
    expect(tsc(generated, ['tests/index.ts'])).toBe('');
    const { Review } = await import(path.join(generated, 'tests', 'index.ts'));
    const { Review: domain } = await import(path.join(generated, 'index.ts'));
    const id = '6f1c2f4e-8a3b-4c5d-9e7f-0a1b2c3d4e5f';
    const validDetail = { kind: 'Given', action: 'Approve' };
    const malformedEnum = { kind: 'Given', action: 'X' };
    const malformedUnion = { kind: 'Unknown' };
    const result = (detail: object) => ({ ok: true, value: { received: { aggregate: { state: 'Open', id, detail }, events: {} } } });
    const casesFor = (input: object, output: object) =>
        testing.cases(Review.contract({ policies: { ReceiveSubmission: async () => input }, Ticket: { receive: () => result(output) } }, { runs: 1 }));
    const policy = (input: object) => casesFor(input, validDetail).find((testCase: { name: string }) => testCase.name.includes('ReceiveSubmission'))!;
    const invariants = (output: object) =>
        casesFor({ id, detail: validDetail, request: { detail: validDetail } }, output).find((testCase: { name: string }) =>
            testCase.name.includes('makes an aggregate that holds the invariants'),
        )!;

    await policy({ id, detail: validDetail, request: { detail: validDetail } }).run();
    for (const [field, input] of [
        ['detail', { id, detail: malformedEnum, request: { detail: validDetail } }],
        ['request', { id, detail: validDetail, request: { detail: malformedUnion } }],
    ] as const) {
        const error: unknown = await Promise.resolve(policy(input).run()).catch((reason: unknown) => reason);
        expect(error).toBeInstanceOf(Error);
        expect(error).toHaveProperty('message', expect.stringContaining(`the command does not accept: '${field}' is not a valid value of its type`));
    }
    expect(() => domain.checkTicket({ state: 'Open', id, detail: malformedUnion })).toThrow('Review.Detail.kind received "Unknown"');
    expect(() => invariants(validDetail).run()).not.toThrow();
    expect(() => invariants(malformedUnion).run()).toThrow('made an aggregate that has an invalid match value');
    expect(
        domain.validateTicketTransition({
            command: 'receive',
            params: { id, detail: malformedUnion, request: { detail: validDetail } },
            result: result(malformedUnion),
        }),
    ).toMatchObject({
        ok: false,
        violations: [{ kind: 'invariant', actual: 'DomainTrail match over Review.Detail.kind received "Unknown"' }],
    });
});

describe('the shop example', () => {
    test('generates contract and rule scenario tests that pass against its implementation with bun:test', async () => {
        const shop = await tempCopyOfExamples();
        dirs.push(shop);
        await linkNodeModules(shop);
        expect(await runCli(['-r', shop, 'generate', 'ts'], { out: () => {}, err: () => {} }, cliDeps())).toBe(0);
        const manifest = JSON.parse(await readFile(path.join(workspaceDirs(shop).state, 'generated.json'), 'utf8'));
        expect(manifest.files).toEqual(
            expect.arrayContaining(['generated/domain/tests/_register.ts', 'generated/domain/tests/Sales.ts', 'generated/domain/tests/index.ts']),
        );
        // all of src/ (domain, application, demo, tests), with the example's own tsconfig.json
        const typecheck = Bun.spawnSync([process.execPath, path.join(ROOT, 'node_modules', '.bin', 'tsc'), '-p', shop]);
        expect(typecheck.stdout.toString() + typecheck.stderr.toString()).toBe('');
        const r = Bun.spawnSync([process.execPath, 'test'], { cwd: shop });
        const output = r.stdout.toString() + r.stderr.toString();
        expect(output).toContain(' 0 fail');
        expect(output).toMatch(/Ran \d+ tests across 7 files/);
        expect(r.exitCode).toBe(0);
        const overlaps = Bun.spawnSync([process.execPath, 'test', 'src/rule-scenarios.test.ts', '-t', 'overlapping reads'], { cwd: shop });
        expect(overlaps.stderr.toString() + overlaps.stdout.toString()).toContain('2 pass');
        expect(overlaps.exitCode).toBe(0);
        const demo = Bun.spawnSync([process.execPath, 'src/demo.ts'], { cwd: shop });
        expect(demo.stderr.toString()).toBe('');
        expect(demo.stdout.toString()).toContain(
            'policy BillConfirmedOrder: issued 00000006-0000-4000-8000-000000000001 for 00000004-0000-4000-8000-000000000001: 3380 JPY',
        );
        expect(demo.exitCode).toBe(0);

        // Run the same generated suite against source-level mutations of the application.
        const useCases = path.join(shop, 'src/app/use-cases.ts');
        const original = await readFile(useCases, 'utf8');
        const originalGuard = "(await orders.load(invoice.order))?.aggregate.state === 'Cancelled'";
        expect(original).toContain(originalGuard);
        for (const [condition, message] of [
            ['false', 'violated at commit of Billing.Invoice:pay'],
            ['true', 'which does not apply here'],
            ["(await orders.findAll(() => true)).at(-1)?.aggregate.state === 'Cancelled'", 'which does not apply here'],
        ] as const) {
            await writeFile(useCases, original.replace(originalGuard, condition));
            const mutant = Bun.spawnSync([process.execPath, 'test', 'src/rule-scenarios.test.ts', '-t', 'Billing rule scenarios'], { cwd: shop });
            expect(mutant.exitCode).toBe(1);
            expect(mutant.stderr.toString() + mutant.stdout.toString()).toContain(message);
        }
    }, 180_000);
});
