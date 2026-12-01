import { isQuestionIdentity } from '@domaintrail/modeling';
import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { ResolvedConfig } from '../config/config.js';

const format = 'dt-asked/1';

interface Scope {
    root: string;
    config: string | null;
    localConfig: string | null;
    selection: string;
    base: string | null;
}

interface Sheet {
    seq: number;
    rows: { identity: string; text: string; tier: 'exact' }[];
}

type RecordedRow = Pick<Sheet['rows'][number], 'identity' | 'text'>;
export type QuestionAnnotation = 'new' | 'previously recorded, still open';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const digest = (sheets: Sheet[]) => hash(JSON.stringify(sheets));

export async function ledgerScope({ root, file, localFile, sources, respectGitignore, rules }: ResolvedConfig, base?: string): Promise<Scope> {
    return {
        root: await realpath(root),
        config: file ? await realpath(file) : null,
        localConfig: localFile ? await realpath(localFile) : null,
        selection: JSON.stringify([
            sources,
            respectGitignore,
            rules.default,
            rules.dependencies,
            Object.keys(rules.contexts)
                .sort()
                .map((name) => {
                    const value = rules.contexts[name];
                    return [name, typeof value === 'string' ? value : value.level, typeof value === 'string' ? 'report' : (value.open ?? 'report')];
                }),
        ]),
        base: base ?? null,
    };
}

function codeOf(error: unknown) {
    return error instanceof Error && (error as NodeJS.ErrnoException).code;
}

function object(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readSheets(document: unknown, scope: Scope): Sheet[] {
    if (!object(document) || document.format !== format) throw new Error('unknown or missing ledger format');
    const { scope: actual, sheets, digest: checksum } = document;
    if (!object(actual) || Object.entries(scope).some(([key, value]) => actual[key] !== value))
        throw new Error('ledger scope differs from the current workspace root, config, model selection or resolved base');
    if (
        Object.keys(document).length !== 4 ||
        Object.keys(actual).length !== Object.keys(scope).length ||
        !Array.isArray(sheets) ||
        typeof checksum !== 'string'
    )
        throw new Error('invalid ledger structure');
    const canonical: Sheet[] = sheets.map((sheet: unknown, index) => {
        if (!object(sheet) || Object.keys(sheet).length !== 2 || sheet.seq !== index + 1 || !Array.isArray(sheet.rows))
            throw new Error('invalid sheet sequence or rows');
        const seen = new Set<string>();
        return {
            seq: sheet.seq,
            rows: sheet.rows.map((row: unknown) => {
                if (
                    !object(row) ||
                    Object.keys(row).length !== 3 ||
                    row.tier !== 'exact' ||
                    typeof row.text !== 'string' ||
                    !row.text.trim() ||
                    typeof row.identity !== 'string' ||
                    !isQuestionIdentity(row.identity)
                )
                    throw new Error('invalid ledger row');
                if (seen.has(row.identity)) throw new Error('duplicate identity in a sheet');
                seen.add(row.identity);
                return { identity: row.identity, text: row.text, tier: 'exact' };
            }),
        };
    });
    if (digest(canonical) !== checksum) throw new Error('ledger digest does not match its sheets');
    return canonical;
}

async function canonicalPath(file: string) {
    const absolute = path.resolve(file);
    try {
        return await realpath(absolute);
    } catch (error) {
        if (codeOf(error) !== 'ENOENT') throw error;
        return path.join(await realpath(path.dirname(absolute)), path.basename(absolute));
    }
}

async function snapshot(file: string, create: boolean) {
    try {
        return await readFile(file, 'utf8');
    } catch (error) {
        if (create && codeOf(error) === 'ENOENT') return undefined;
        throw error;
    }
}

async function load(file: string, scope: Scope, create = false) {
    try {
        const contents = await snapshot(file, create);
        return { sheets: contents === undefined ? [] : readSheets(JSON.parse(contents), scope), contents };
    } catch (error) {
        throw new Error(`Asked ledger '${file}': ${error instanceof Error ? error.message : String(error)}`);
    }
}

export async function readQuestionLedger(file: string, scope: Scope) {
    const destination = await canonicalPath(file);
    const { sheets, contents } = await load(destination, scope);
    return { destination, version: hash(contents!), identities: new Set(sheets.flatMap(({ rows }) => rows.map(({ identity }) => identity))) };
}

export async function recordQuestionLedger(
    file: string,
    scope: Scope,
    rows: readonly RecordedRow[],
    observed?: Awaited<ReturnType<typeof readQuestionLedger>>,
) {
    const destination = await canonicalPath(file);
    const lock = `${destination}.lock`;
    const conflict = () => new Error(`Asked ledger '${file}': conflicting append. Rerun dt ask.`);
    const handle = await open(lock, 'wx').catch((error: unknown) => {
        if (codeOf(error) === 'EEXIST') {
            throw new Error(
                `Asked ledger '${file}': lock file '${lock}' already exists. Check its age and the recorded PID. Remove the lock only after confirming that the owning dt ask process has exited and no append is running.`,
            );
        }
        throw error;
    });
    const draft = `${destination}.${randomUUID()}.tmp`;
    try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }) + '\n');
        const { sheets, contents } = await load(destination, scope, true);
        if (observed?.destination === destination && (contents === undefined || observed.version !== hash(contents))) throw conflict();
        const unique = new Map<string, string>();
        for (const { identity, text } of rows) {
            if (unique.has(identity) && unique.get(identity) !== text) throw new Error('Conflicting text for one question in the sheet');
            unique.set(identity, text);
        }
        sheets.push({ seq: sheets.length + 1, rows: [...unique].map(([identity, text]) => ({ identity, text, tier: 'exact' })) });
        const output = await open(draft, 'wx', 0o600);
        try {
            await output.writeFile(JSON.stringify({ format, scope, sheets, digest: digest(sheets) }, null, 2) + '\n');
        } finally {
            await output.close();
        }
        if ((await snapshot(destination, true)) !== contents) throw conflict();
        await rename(draft, destination);
    } finally {
        await unlink(draft)
            .catch((error: unknown) => {
                if (codeOf(error) !== 'ENOENT') throw error;
            })
            .finally(async () => {
                await handle.close();
                await unlink(lock);
            });
    }
}
