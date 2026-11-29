/**
 * Baseline of ADR 0027 (plan T0): every file `dt generate ts` writes for examples/shop, as its config asks (the output
 * directory, Billing's required policies, the contract tests for bun), in full, so that a change shows as a diff. The
 * generator's moves (T5, T8) keep them byte for byte. `test/live-contract.test.ts` pins their hashes with `--out`;
 * `test/collaboration-contracts.test.ts` pins Collaboration's committed output. The version of domaintrail that the
 * contract tests state is left out (`withoutVersion`). A deliberate change updates the snapshots with `bun test -u` and
 * says why in its commit.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFile, rm } from 'node:fs/promises';
import * as path from 'node:path';
import { Glob } from 'bun';
import { cliDeps, runCli } from '@domaintrail/dt';
import { tempCopyOfExamples, withoutVersion } from './helpers.js';

let dir: string;
let run: { code: number; lines: string[] };
const written: Record<string, string> = {};

function modelEnsuresIds(source: string, command: string): string[] {
    const start = source.indexOf(`${command}: { create:`);
    const end = source.indexOf(' params:', start);
    const commandSource = start < 0 || end < 0 ? '' : source.slice(start, end);
    const checkStart = commandSource.lastIndexOf('checkIds:');
    const match = /ensures: \[([^\]]*)\]/.exec(commandSource.slice(checkStart));
    if (!match) throw new Error(`No generated ensures metadata for ${command}`);
    return [...match[1]!.matchAll(/'([^']+)'/g)].map((entry) => entry[1]!);
}

function validatorEnsuresIds(source: string, command: string, aggregate: string): string[] {
    const commandType = command[0]!.toUpperCase() + command.slice(1);
    const start = source.indexOf(`export function check${commandType}${aggregate}Ensures(`);
    if (start < 0) throw new Error(`No generated postcondition checker for ${aggregate}.${command}`);
    const end = source.indexOf(' {', start);
    const match = /Postcondition<([\s\S]*?)>\s*\|\s*undefined/.exec(source.slice(start, end));
    return match ? [...match[1]!.matchAll(/'([^']+)'/g)].map((entry) => entry[1]!) : [];
}

beforeAll(async () => {
    dir = await tempCopyOfExamples();
    const lines: string[] = [];
    const io = { out: (l: string) => lines.push(`out: ${l}`), err: (l: string) => lines.push(`err: ${l}`) };
    const code = await runCli(['-r', dir, 'generate', 'ts'], io, cliDeps());
    // the output directories are printed relative to the working directory
    const relative = path.relative(process.cwd(), dir);
    run = { code, lines: lines.map((l) => l.replaceAll(relative, '<root>').replaceAll(dir, '<root>')) };
    const files = await Array.fromAsync(new Glob('generated/**/*').scan({ cwd: dir }));
    for (const rel of files.sort()) written[rel] = withoutVersion(await readFile(path.join(dir, rel), 'utf8'));
});

afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
});

describe('dt generate ts of examples/shop', () => {
    test('what it prints and the files it writes', () => {
        expect({ ...run, files: Object.keys(written) }).toMatchSnapshot();
    });

    test('the contents of each file', () => {
        expect(Object.keys(written).length).toBeGreaterThan(0);
        for (const [file, text] of Object.entries(written)) expect(text).toMatchSnapshot(file);
    });

    test('emits the relational model spec for Order with typed command parameters', () => {
        const sales = written['generated/domain/tests/Sales.ts']!;
        expect(sales).toContain(
            `export const OrderModelSpec: testing.ModelBasedSpec<Sales.Order, Sales.Order['id'], ReturnType<typeof Sales.validateOrderTransition>, { place: Sales.PlaceOrderParams; addItem: Sales.AddItemOrderParams; confirm: Sales.ConfirmOrderParams; cancel: Sales.CancelOrderParams; changeNote: Sales.ChangeNoteOrderParams }, NonNullable<Parameters<typeof Sales.validateOrderTransition>[1]>, Sales.OrderTransition> = {`,
        );
        expect(sales).toContain(
            `addItem: { create: false, kind: 'transition', sourceStates: ['Draft'], outcomes: [{ name: 'Draft', targetState: 'Draft', sourceStates: ['Draft'], checkIds: { requires: ['Sales.Order:addItem:requires:newSku', 'Sales.Order:addItem:requires:sameCurrency'], ensures: ['Sales.Order:addItem.changes.`,
        );
        expect(sales).toContain(`states: ['Draft', 'Confirmed', 'Cancelled'],`);
        expect(sales).toContain(`Sales.Order:addItem:requires:newSku`);
        expect(sales).toContain(`Sales.Order:confirm:requires:hasItems`);
        expect(sales).toContain(`Sales.Order:cancel.ensures`);
        expect(sales).toContain(`Sales.Order:invariant:hasItems`);
        expect(sales).toContain(
            `kind: 'transition', sourceStates: ['Draft', 'Confirmed'], outcomes: [{ name: 'Cancelled', targetState: 'Cancelled', sourceStates: ['Draft', 'Confirmed'], checkIds: { requires: ['Sales.Order:cancel:requires:noteForOther'], ensures: [`,
        );
        expect(sales).toContain('checksRequired: false,');
        const domain = written['generated/domain/Sales.ts']!;
        for (const command of ['place', 'addItem', 'confirm', 'cancel', 'changeNote']) {
            expect(modelEnsuresIds(sales, command).sort()).toEqual(validatorEnsuresIds(domain, command, 'Order').sort());
        }
    });
});
