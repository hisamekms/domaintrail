import { expect, test } from 'bun:test';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { generateFromAnalysis, check } from '../test-helpers.js';

const SOURCE = `context Sales {
  id RequestId: UUID
  event Collected { requestId: RequestId }
  event Received { requestId: RequestId }
  error Invalid
  aggregate Request {
    id: RequestId
    ready: Bool
    state Unassigned
    state Assigned
    state CollectDone
    state Holding
    state Accepted
    state Rejected
    command assign() { outcome assigned: Unassigned -> Assigned }
    command complete()
    command inspect(passed: Bool) {
      outcome accepted: Assigned -> Accepted select { passed }
      outcome rejected: Assigned -> Rejected select { !passed }
    }
    command audit(passed: Bool) {
      outcome approved: Assigned -> Assigned select { passed } emits Collected
      outcome denied: Assigned -> Assigned select { !passed } emits Received
    }
    kind COLLECT {
      create command openCollect(id: RequestId) { outcome opened: -> Unassigned changes id = id, ready }
      on complete {
        requires canCollect { ready } else Invalid
        outcome collected: Assigned -> CollectDone emits Collected
      }
    }
    kind DROP_OFF {
      create command openDropOff(id: RequestId) { outcome opened: -> Unassigned changes id = id, ready }
      on complete { outcome received: Assigned -> Holding emits Received }
    }
  }
}`;

test('named outcomes generate kind-restricted aggregate and command types', async () => {
    const result = await check({ 'sales.dt': SOURCE });
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const sales = generateFromAnalysis(result).find((f) => f.path === 'Sales.ts')!.content;
    expect(sales).toContain("readonly kind: 'COLLECT';");
    expect(sales).toContain("readonly kind: 'DROP_OFF';");
    expect(sales).toContain('readonly collected: {');
    expect(sales).toContain('readonly received: {');
    expect(sales).toContain('readonly approved: {');
    expect(sales).toContain('readonly denied: {');
    expect(sales).toContain('aggregate: COLLECTCollectDoneRequest');
    expect(sales).toContain('aggregate: DROP_OFFHoldingRequest');
    expect(sales).toContain('export const restoreRequest = (trusted: Request): Request => trusted;');
    expect(sales).toContain('export function checkInspectRequestChoice');
    expect(sales).toContain('export function checkCompleteRequestRequires');
    const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-lifecycle-ts-'));
    try {
        for (const file of generateFromAnalysis(result)) await writeFile(path.join(dir, file.path), file.content);
        await writeFile(
            path.join(dir, 'typecheck.ts'),
            `import type * as Sales from './Sales.js';
declare const commands: Sales.RequestCommands;
declare const collect: Sales.COLLECTAssignedRequest;
declare const dropOff: Sales.DROP_OFFAssignedRequest;
declare const invalid: Sales.DROP_OFFHoldingRequest;
const collected = commands.complete(collect);
if (collected.ok) {
  collected.value.collected.aggregate.kind satisfies 'COLLECT';
  // @ts-expect-error received is not a COLLECT result
  collected.value.received;
}
const received = commands.complete(dropOff);
if (received.ok) {
  received.value.received.aggregate.kind satisfies 'DROP_OFF';
  // @ts-expect-error collected is not a DROP_OFF result
  received.value.collected;
}
// @ts-expect-error Holding is not an input to complete
commands.complete(invalid);
`,
        );
        const tsc = path.join(import.meta.dir, '..', '..', '..', '..', 'node_modules', '.bin', 'tsc');
        const check = Bun.spawnSync(
            [
                process.execPath,
                tsc,
                '--noEmit',
                '--strict',
                '--target',
                'ES2023',
                '--module',
                'preserve',
                '--moduleResolution',
                'bundler',
                'index.ts',
                'typecheck.ts',
            ],
            { cwd: dir },
        );
        expect(check.stdout.toString() + check.stderr.toString()).toBe('');
        expect(check.exitCode).toBe(0);
        const runtime = await import(path.join(dir, 'Sales.ts'));
        const selected = runtime.checkInspectRequestChoice({})({ kind: 'COLLECT', state: 'Assigned' }, { passed: true });
        expect(selected).toEqual({ accepted: true, rejected: false });
        expect(runtime.checkCompleteRequestChoice({})({ kind: 'COLLECT', state: 'Assigned' })).toEqual({ collected: true, received: false });
        expect(runtime.checkCompleteRequestRequires({ kind: 'COLLECT', state: 'Assigned', ready: false })).toBe('COLLECT_canCollect');
        expect(runtime.checkCompleteRequestRequires({ kind: 'DROP_OFF', state: 'Assigned', ready: false })).toBeUndefined();
        const helper = await import(path.join(dir, '_runtime.ts'));
        const decide = helper.decideNamed()(
            { fields: ['ready'], kinds: { COLLECT: [], DROP_OFF: [] }, states: { Assigned: [], Accepted: [], Rejected: [] } },
            { accepted: 'Accepted', rejected: 'Rejected' },
            () => ({ ok: true, value: { accepted: { set: {}, events: {} } } }),
            { availability: { aggregate: 'Sales.Request', kindField: 'kind', commands: { inspect: { COLLECT: ['Assigned'] } } }, command: 'inspect' },
            { applicable: () => ['accepted', 'rejected'], choices: () => ({ accepted: false, rejected: true }) },
        );
        expect(() => decide({ kind: 'COLLECT', ready: true, state: 'Assigned' })).toThrow('DomainTrail choice contract violated');
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('external choice obligations require a typed check and mandatory contract options', async () => {
    const source = SOURCE.replace('select { passed }', 'select "approved by reviewer" @externalCheck("requires a reviewer")');
    const result = await check({ 'sales.dt': source });
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const files = generateFromAnalysis(result, {}, { dir: 'tests' });
    const sales = files.find((f) => f.path === 'Sales.ts')!.content;
    const tests = files.find((f) => f.path === 'tests/Sales.ts')!.content;
    expect(sales).toContain('readonly accepted: (request: COLLECTAssignedRequest | DROP_OFFAssignedRequest, params: InspectRequestParams) => boolean');
    expect(tests).toContain('readonly external: { readonly Request: { readonly inspect: Sales.InspectRequestChoiceChecks } };');
    expect(tests).toContain('export function contract(impl: Implementation, options: Options): testing.Suite');
    expect(tests).toContain('choices: Sales.checkInspectRequestChoice(options.external.Request.inspect)');
    const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-external-ts-'));
    try {
        for (const file of files) {
            const destination = path.join(dir, file.path);
            await Bun.write(destination, file.content);
        }
        await symlink(path.join(import.meta.dir, '..', '..', '..', '..', 'node_modules'), path.join(dir, 'node_modules'));
        await writeFile(
            path.join(dir, 'tsconfig.json'),
            JSON.stringify({
                compilerOptions: {
                    strict: true,
                    noEmit: true,
                    target: 'ES2023',
                    module: 'preserve',
                    moduleResolution: 'bundler',
                    paths: { 'domaintrail/testing': [path.join(import.meta.dir, '..', '..', '..', '..', 'testing', 'index.ts')] },
                },
                include: ['Sales.ts', '_runtime.ts', 'tests/Sales.ts', 'usage.ts'],
            }),
        );
        await writeFile(
            path.join(dir, 'usage.ts'),
            `import * as Tests from './tests/Sales.js';
// @ts-expect-error an external choice requires contract options
Tests.contract({});
// @ts-expect-error the accepted outcome's external check must be supplied
Tests.contract({}, { external: { Request: { inspect: {} } } });
Tests.contract({}, { external: { Request: { inspect: { accepted: () => true } } } });
`,
        );
        const tsc = path.join(import.meta.dir, '..', '..', '..', '..', 'node_modules', '.bin', 'tsc');
        const compiled = Bun.spawnSync([process.execPath, tsc, '-p', 'tsconfig.json'], { cwd: dir });
        expect(compiled.stdout.toString() + compiled.stderr.toString()).toBe('');
        expect(compiled.exitCode).toBe(0);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('a factory of a kind fixes the produced kind, named in its set', async () => {
    const result = await check({
        'factory.dt': `context X {
      id TaskId: UUID
      aggregate Task {
        id: TaskId
        state Start
        kind A { create command openA(id: TaskId) { outcome openedA: -> Start changes id = id } }
        kind B { create command openB(id: TaskId) { outcome openedB: -> Start changes id = id } }
      }
    }`,
    });
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const code = generateFromAnalysis(result).find((f) => f.path === 'X.ts')!.content;
    expect(code).toContain('readonly openedA: {');
    expect(code).toContain('aggregate: AStartTask');
    expect(code).toContain('aggregate: BStartTask');
    expect(code).toContain("readonly kind: 'A'");
    expect(code).toContain("readonly kind: 'B'");
    expect(code).toContain("set: { readonly kind: 'A' } & { readonly id: TaskId }");
});

test('an annotated invariant makes its external check mandatory in contract options', async () => {
    const result = await check({
        'external.dt': `context X {
      primitive Code: String { invariant registered "registered in external catalog" @externalCheck("catalog is external") }
    }`,
    });
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const files = generateFromAnalysis(result, {}, { dir: 'tests' });
    const tests = files.find((f) => f.path === 'tests/X.ts')!.content;
    expect(tests).toContain("readonly declared: { readonly X: { readonly Code: Pick<X.CodeDeclaredChecks, 'registered'> } };");
    expect(tests).toContain('export function contract(impl: Implementation, options: Options): testing.Suite');
    expect(tests).toContain("throw new Error('Missing external check X.Code.registered')");
    const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-external-invariant-'));
    try {
        for (const file of files) await Bun.write(path.join(dir, file.path), file.content);
        await symlink(path.join(import.meta.dir, '..', '..', '..', '..', 'node_modules'), path.join(dir, 'node_modules'));
        await writeFile(
            path.join(dir, 'tsconfig.json'),
            JSON.stringify({
                compilerOptions: {
                    strict: true,
                    noEmit: true,
                    target: 'ES2023',
                    module: 'preserve',
                    moduleResolution: 'bundler',
                    paths: { 'domaintrail/testing': [path.join(import.meta.dir, '..', '..', '..', '..', 'testing', 'index.ts')] },
                },
                include: ['X.ts', '_runtime.ts', 'tests/X.ts', 'usage.ts'],
            }),
        );
        await writeFile(
            path.join(dir, 'usage.ts'),
            `import * as Tests from './tests/X.js';
// @ts-expect-error the annotated invariant requires contract options
Tests.contract({});
// @ts-expect-error the external invariant check must be supplied
Tests.contract({}, { declared: { X: { Code: {} } } });
Tests.contract({}, { declared: { X: { Code: { registered: () => true } } } });
`,
        );
        const tsc = path.join(import.meta.dir, '..', '..', '..', '..', 'node_modules', '.bin', 'tsc');
        const compiled = Bun.spawnSync([process.execPath, tsc, '-p', 'tsconfig.json'], { cwd: dir });
        expect(compiled.stdout.toString() + compiled.stderr.toString()).toBe('');
        expect(compiled.exitCode).toBe(0);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('the external checks of a value and of a command with the same stem have their own slots in contract options', async () => {
    // `FinishOrder` is the value's slot; the requirements of `Order.finish` are under its command type, `FinishOrderCommand`
    const result = await check({
        'sales.dt': `context Sales {
      id OrderId: UUID
      value FinishOrder {
        note: String
        invariant audited "監査済み" @externalCheck("ext")
      }
      aggregate Order {
        id: OrderId
        state Draft
        state Done
        command finish()
          Draft -> Done
          requires known "既知" @externalCheck("ext") else Unknown
      }
      error Unknown
    }`,
    });
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const files = generateFromAnalysis(result, {}, { dir: 'tests' });
    const tests = files.find((f) => f.path === 'tests/Sales.ts')!.content;
    const inputs = files.find((f) => f.path === 'tests/_inputs.ts')!.content;
    expect(inputs).toContain('readonly FinishOrder?: Partial<Sales.FinishOrderDeclaredChecks>;');
    expect(inputs).toContain('readonly FinishOrderCommand?: Partial<Sales.FinishOrderDeclaredRequires>;');
    expect(tests).toContain("throw new Error('Missing external check Sales.FinishOrderCommand.known')");
    const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-external-slots-'));
    try {
        for (const file of files) await Bun.write(path.join(dir, file.path), file.content);
        await symlink(path.join(import.meta.dir, '..', '..', '..', '..', 'node_modules'), path.join(dir, 'node_modules'));
        await writeFile(
            path.join(dir, 'tsconfig.json'),
            JSON.stringify({
                compilerOptions: {
                    strict: true,
                    noEmit: true,
                    target: 'ES2023',
                    module: 'preserve',
                    moduleResolution: 'bundler',
                    paths: { 'domaintrail/testing': [path.join(import.meta.dir, '..', '..', '..', '..', 'testing', 'index.ts')] },
                },
                include: ['Sales.ts', '_runtime.ts', 'tests/Sales.ts', 'usage.ts'],
            }),
        );
        await writeFile(
            path.join(dir, 'usage.ts'),
            `import * as Tests from './tests/Sales.js';
declare const impl: Parameters<typeof Tests.contract>[0];
Tests.contract(impl, { declared: { Sales: { FinishOrder: { audited: () => true }, FinishOrderCommand: { known: () => true } } } });
// @ts-expect-error the command's external check is under its command type
Tests.contract(impl, { declared: { Sales: { FinishOrder: { audited: () => true, known: () => true } } } });
`,
        );
        const tsc = path.join(import.meta.dir, '..', '..', '..', '..', 'node_modules', '.bin', 'tsc');
        const compiled = Bun.spawnSync([process.execPath, tsc, '-p', 'tsconfig.json'], { cwd: dir });
        expect(compiled.stdout.toString() + compiled.stderr.toString()).toBe('');
        expect(compiled.exitCode).toBe(0);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('named requirement and choice expressions resolve fields of their source state', async () => {
    const result = await check({
        'run.dt': `context X {
      id RunId: UUID
      error Invalid
      aggregate Run {
        id: RunId
        state Running { baseRevision: String }
        state Done { baseRevision: String resultRevision: String }
        initial Running
        create command open(id: RunId, revision: String) { outcome opened: -> Running changes id = id, baseRevision }
        command finish(resultRevision: String) "Complete run" {
          requires changed { resultRevision != baseRevision } else Invalid
          outcome finished: Running -> Done select { resultRevision != baseRevision } changes resultRevision
          outcome unchanged: Running -> Running select { resultRevision == baseRevision }
        }
      }
    }`,
    });
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const files = generateFromAnalysis(result);
    const code = files.find((f) => f.path === 'X.ts')!.content;
    expect(code).toContain('checkFinishRunRequires(run: RunningRun, params: FinishRunParams)');
    expect(code).toContain('checkFinishRunChoice(_checks: FinishRunChoiceChecks): (run: RunningRun, params: FinishRunParams)');
    expect(code).toContain('params.resultRevision === run.baseRevision');
    const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-state-expression-'));
    try {
        for (const file of files) await Bun.write(path.join(dir, file.path), file.content);
        await writeFile(
            path.join(dir, 'implementation.ts'),
            `import * as X from './X.js';
import { decideNamed, ok } from './_runtime.js';
export const finish: X.FinishRunCommand = decideNamed<X.FinishRunDecision>()(
    X.RunShape,
    { finished: 'Done', unchanged: 'Running' },
    (run, params) => params.resultRevision === run.baseRevision
        ? ok({ unchanged: { set: {}, events: {} } })
        : ok({ finished: { set: { resultRevision: params.resultRevision }, events: {} } }),
    { availability: X.RunAvailability, command: 'finish' },
);
`,
        );
        const tsc = path.join(import.meta.dir, '..', '..', '..', '..', 'node_modules', '.bin', 'tsc');
        const compiled = Bun.spawnSync(
            [
                process.execPath,
                tsc,
                '--noEmit',
                '--strict',
                '--target',
                'ES2023',
                '--module',
                'preserve',
                '--moduleResolution',
                'bundler',
                'index.ts',
                'implementation.ts',
            ],
            { cwd: dir },
        );
        expect(compiled.stdout.toString() + compiled.stderr.toString()).toBe('');
        expect(compiled.exitCode).toBe(0);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});

test('choice guards preserve grouping when an outcome has several source states', async () => {
    const source = SOURCE.replace('outcome collected: Assigned -> CollectDone', 'outcome collected: Unassigned | Assigned -> CollectDone');
    const result = await check({ 'sales.dt': source });
    expect(result.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const files = generateFromAnalysis(result);
    const code = files.find((f) => f.path === 'Sales.ts')!.content;
    expect(code).toContain("((request.state === 'Unassigned' || request.state === 'Assigned') && (request.kind === 'COLLECT'))");
    const dir = await mkdtemp(path.join(tmpdir(), 'domaintrail-choice-guard-'));
    try {
        for (const file of files) await Bun.write(path.join(dir, file.path), file.content);
        const sales = await import(path.join(dir, 'Sales.ts'));
        expect(sales.checkCompleteRequestChoice({})({ kind: 'DROP_OFF', state: 'Assigned' })).toEqual({ collected: false, received: true });
        expect(sales.checkCompleteRequestChoice({})({ kind: 'COLLECT', state: 'Unassigned' })).toEqual({ collected: true, received: false });
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
