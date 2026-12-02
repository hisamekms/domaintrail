import { expect, test } from 'bun:test';
import { rejects } from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { questionIdentity } from '@domaintrail/modeling';
import { readQuestionLedger, recordQuestionLedger } from './question-ledger.js';

test('records ordered sheets with a digest over canonical JSON and refuses invalid ledgers', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dt-ledger-'));
    try {
        const file = join(root, 'asked.json');
        const scope = { root, config: join(root, 'domaintrail.jsonc'), base: 'abc', localConfig: null, selection: '["**/*.dt"]' };
        const context = { topic: 'Sales.Invoice:pay~Sales.Order:cancel', first: 'Sales.Order:cancel', second: 'Sales.Invoice:pay' };
        const first = { identity: questionIdentity('admission', context), text: 'Can it still run?' };
        const second = { identity: questionIdentity('outcome', context), text: 'What must happen afterward?' };
        await rejects(readQuestionLedger(file, scope), /ENOENT/);
        await recordQuestionLedger(file, scope, [first, first]);
        await recordQuestionLedger(file, scope, [second, first]);
        const ledger = JSON.parse(await readFile(file, 'utf8'));
        const sheets = [
            { seq: 1, rows: [{ ...first, tier: 'exact' }] },
            {
                seq: 2,
                rows: [
                    { ...second, tier: 'exact' },
                    { ...first, tier: 'exact' },
                ],
            },
        ];
        expect(ledger).toEqual({ format: 'dt-asked/2', scope, sheets, digest: createHash('sha256').update(JSON.stringify(sheets)).digest('hex') });
        const observed = await readQuestionLedger(file, scope);
        expect(observed.identities).toEqual(new Set([first.identity, second.identity]));
        await recordQuestionLedger(file, scope, [first], observed);
        await rejects(recordQuestionLedger(file, scope, [second], observed), /conflicting append/);
        await writeFile(file + '.lock', '');
        await rejects(recordQuestionLedger(file, scope, [second]), /asked\.json\.lock.*Check its age and the recorded PID.*confirming/);
        await unlink(file + '.lock');
        for (const changed of [{ root: root + '-other' }, { config: null }, { localConfig: file }, { selection: '[]' }, { base: null }])
            await rejects(readQuestionLedger(file, { ...scope, ...changed }), /scope differs/);
        const invalid = [
            ['{', 'JSON'],
            [JSON.stringify({ ...ledger, format: undefined }), 'ledger format'],
            [JSON.stringify({ ...ledger, format: 1 }), 'ledger format'],
            [JSON.stringify({ ...ledger, format: ' ' }), 'ledger format'],
            [JSON.stringify({ ...ledger, digest: '0'.repeat(64) }), 'ledger digest'],
            [JSON.stringify({ ...ledger, sheets: [{ ...sheets[0], seq: 2 }] }), 'sheet sequence'],
            [JSON.stringify({ ...ledger, sheets: [{ seq: 1, rows: [{ ...first, tier: 'preview' }] }] }), 'ledger row'],
        ];
        for (const [contents, error] of invalid) {
            await writeFile(file, contents);
            await rejects(readQuestionLedger(file, scope), new RegExp(error));
            await rejects(recordQuestionLedger(file, scope, [first]), new RegExp(error));
            expect(await readFile(file, 'utf8')).toBe(contents);
        }
    } finally {
        await rm(root, { recursive: true, force: true });
    }
});
