import { isQuestionIdentity, questionPayloadScope, type PreviewCoverage } from '@domaintrail/modeling';
import { checkPlain, plainDirectory, PRIVATE_FILE, StateDirError } from '@domaintrail/workspace';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile, realpath, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import type { Deferral } from './question-deferrals.js';
import { wordingKey, type RecordedWording } from './question-wording-match.js';
import type { ResolvedConfig } from '../config/config.js';

const format = 'dt-asked/2';

interface Scope {
    root: string;
    config: string | null;
    localConfig: string | null;
    selection: string;
    base: string | null;
}

interface Sheet {
    seq: number;
    rows: RecordedRow[];
}

interface RowText {
    identity: string;
    text: string;
}
export type PreviewRow = RowText & { tier: 'preview'; covers: PreviewCoverage };
type RecordedRow = ((RowText & { tier: 'exact' }) | PreviewRow) & { position?: number };
export type SheetRow = RowText & { covers?: PreviewCoverage };
export type EarlierSheetRow = { sheet: number; row: number; text: string };
export type QuestionAnnotation =
    | 'narrowed from an earlier sheet'
    | 'new'
    | 'covered by an earlier preview'
    | 'related to an earlier preview'
    | 'previously recorded, still open';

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
            rules.default === 'off',
            Object.keys(rules.contexts)
                .sort()
                .flatMap((name) => {
                    const value = rules.contexts[name];
                    const off = (typeof value === 'string' ? value : value.level) === 'off';
                    return off === (rules.default === 'off') ? [] : [[name, off]];
                }),
        ]),
        base: base ?? null,
    };
}

function codeOf(error: unknown) {
    return error instanceof Error && (error as NodeJS.ErrnoException).code;
}

function filesystemError(error: unknown) {
    return error instanceof Error && typeof (error as NodeJS.ErrnoException).syscall === 'string';
}

function stateFailure(file: string, error: unknown): Error {
    const detail = (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, ' ').trimEnd();
    const punctuation = /[.!?]$/.test(detail) ? '' : '.';
    const remedy = filesystemError(error) ? ' Set DOMAINTRAIL_STATE_DIR to a writable directory or pass a file to --record or --asked.' : '';
    return new Error(`Cannot use the question ledger at ${file}. ${detail}${punctuation}${remedy}`);
}

function missingLedger(file: string): Error {
    return new Error(`Question ledger not found at ${file}. Record the first sheet with dt ask --record (without --asked), keeping any --base option.`);
}

export async function defaultQuestionLedger(
    base: string | undefined,
    record: boolean,
    openState: (shouldOpen: (state: string) => Promise<boolean>) => Promise<string>,
): Promise<string> {
    const ledgerPath = (state: string) => path.join(state, 'asked', `${base?.slice(0, 12) ?? 'no-base'}.json`);
    let candidate: string | undefined;
    let shouldOpen = false;
    let file: string;
    try {
        const state = await openState(async (state) => {
            candidate = ledgerPath(state);
            shouldOpen =
                record ||
                ((await checkPlain(state, 'directory')) === 'present' &&
                    (await checkPlain(path.dirname(candidate), 'directory')) === 'present' &&
                    (await checkPlain(candidate, 'file')) === 'present');
            return shouldOpen;
        });
        file = ledgerPath(state);
        const dir = path.dirname(file);
        if (shouldOpen && (record || (await checkPlain(dir, 'directory')) === 'present')) await plainDirectory(dir);
    } catch (error) {
        throw candidate === undefined ? error : stateFailure(candidate, error);
    }
    if (!shouldOpen) throw missingLedger(file);
    return file;
}

export async function useDefaultQuestionLedger<T>(file: string, operation: Promise<T>, reading = false): Promise<T> {
    try {
        return await operation;
    } catch (error) {
        const cause = error instanceof Error ? (error.cause ?? error) : error;
        if (reading && codeOf(cause) === 'ENOENT') throw missingLedger(file);
        if (cause instanceof StateDirError || filesystemError(cause)) throw stateFailure(file, cause);
        throw error;
    }
}

function object(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function previewCoverage(value: unknown): value is PreviewCoverage {
    if (!object(value)) return false;
    const strings = (entries: unknown): entries is string[] => Array.isArray(entries) && entries.every((entry: unknown) => typeof entry === 'string');
    const { scope } = value;
    if (typeof scope !== 'string' || !isQuestionIdentity(scope)) return false;
    if (value.kind === 'window') {
        return (
            Object.keys(value).length === 6 &&
            scope.startsWith('dtq/1|previewWindow|') &&
            typeof value.timing === 'string' &&
            strings(value.roles) &&
            strings(value.fields) &&
            strings(value.events)
        );
    }
    return (
        value.kind === 'delivery' &&
        Object.keys(value).length === 5 &&
        scope.startsWith('dtq/1|previewDelivery|') &&
        strings(value.cases) &&
        value.cases.length > 0 &&
        strings(value.enteredStates) &&
        strings(value.causes) &&
        value.causes.length > 0 &&
        value.causes.every((cause) => cause === 'local' || cause === 'rule')
    );
}

// Validate the old scope against settings that select questions before ignoring its rows.
function legacyModelSelection(selection: unknown) {
    if (typeof selection !== 'string') return undefined;
    const value: unknown = JSON.parse(selection);
    if (!Array.isArray(value) || value.length !== 5) return selection;
    const [sources, respectGitignore, defaultLevel, , contexts] = value;
    if (!Array.isArray(contexts) || typeof defaultLevel !== 'string') return undefined;
    const defaultOff = defaultLevel === 'off';
    const overrides = contexts.flatMap((entry: unknown) => {
        if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'string') throw new Error('invalid model selection');
        const off = entry[1] === 'off';
        return off === defaultOff ? [] : [[entry[0], off]];
    });
    return JSON.stringify([sources, respectGitignore, defaultOff, overrides]);
}

function readSheets(document: Record<string, unknown>, scope: Scope): Sheet[] {
    const { scope: actual, sheets, digest: checksum } = document;
    if (
        !object(actual) ||
        Object.entries(scope).some(
            ([key, value]) => (key === 'selection' && document.format === 'dt-asked/1' ? legacyModelSelection(actual[key]) : actual[key]) !== value,
        )
    )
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
        let lastPosition = 0;
        return {
            seq: sheet.seq,
            rows: sheet.rows.map((row: unknown, index: number) => {
                if (!object(row) || typeof row.text !== 'string' || !row.text.trim() || typeof row.identity !== 'string' || !isQuestionIdentity(row.identity))
                    throw new Error('invalid ledger row');
                if (seen.has(row.identity)) throw new Error('duplicate identity in a sheet');
                seen.add(row.identity);
                const preview = /^dtq\/1\|preview(Window|Delivery)\|/.exec(row.identity)?.[1];
                const { identity, text, covers, position } = row;
                if (position !== undefined && (typeof position !== 'number' || !Number.isSafeInteger(position) || position < index + 1))
                    throw new Error('invalid sheet row position');
                const number = position ?? index + 1;
                if (number <= lastPosition) throw new Error('invalid sheet row position');
                lastPosition = number;
                const fields = Object.keys(row).length - (position === undefined ? 0 : 1);
                const location = position === undefined ? {} : { position };
                if (!preview && row.tier === 'exact' && fields === 3) return { identity, text, tier: 'exact', ...location };
                if (preview && row.tier === 'preview' && fields === 4 && previewCoverage(covers) && covers.kind === preview.toLowerCase())
                    return { identity, text, tier: 'preview', covers, ...location };
                throw new Error('invalid ledger row');
            }),
        };
    });
    if (digest(canonical) !== checksum) throw new Error('ledger digest does not match its sheets');
    return canonical;
}

async function canonicalPath(file: string, privateState: boolean) {
    const absolute = path.resolve(file);
    if (privateState) return path.join(await realpath(path.dirname(absolute)), path.basename(absolute));
    try {
        return await realpath(absolute);
    } catch (error) {
        if (codeOf(error) !== 'ENOENT') throw error;
        return path.join(await realpath(path.dirname(absolute)), path.basename(absolute));
    }
}

async function snapshot(file: string, create: boolean, privateState: boolean) {
    try {
        if (!privateState) return await readFile(file, 'utf8');
        if ((await checkPlain(file, 'file')) === 'absent' && create) return undefined;
        const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            return await handle.readFile('utf8');
        } finally {
            await handle.close();
        }
    } catch (error) {
        if (create && codeOf(error) === 'ENOENT') return undefined;
        throw error;
    }
}

async function load(
    file: string,
    scope: Scope,
    recording: boolean,
    privateState: boolean,
): Promise<{ sheets: Sheet[]; contents?: string; ignoredFormat?: string }> {
    try {
        const contents = await snapshot(file, recording, privateState);
        if (contents === undefined) return { sheets: [], contents };
        const document: unknown = JSON.parse(contents);
        if (!object(document) || typeof document.format !== 'string' || !document.format.trim()) throw new Error('invalid or missing ledger format');
        const ignoredFormat = document.format === format ? undefined : document.format;
        if (recording && ignoredFormat) {
            throw new Error(`uses format ${ignoredFormat}; this dt records ${format}. Delete the file or record into a new file.`);
        }
        if (ignoredFormat && ignoredFormat !== 'dt-asked/1') return { sheets: [], contents, ignoredFormat };
        const sheets = readSheets(document, scope);
        return { sheets: ignoredFormat ? [] : sheets, contents, ignoredFormat };
    } catch (error) {
        throw new Error(`Asked ledger '${file}': ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
}

export async function readQuestionLedger(file: string, scope: Scope, warn?: (message: string) => void, privateState = false) {
    const destination = await canonicalPath(file, privateState);
    const { sheets, contents, ignoredFormat } = await load(destination, scope, false, privateState);
    if (ignoredFormat) warn?.(`ledger ${file} uses format ${ignoredFormat}; this dt reads ${format} — ignoring it, every row is treated as new`);
    const rows = sheets.flatMap(({ rows }) => rows);
    const wholeQuestions = new Map<string, EarlierSheetRow>();
    const wordings = new Map<string, RecordedWording>();
    for (const { seq, rows } of sheets) {
        rows.forEach(({ identity, text, position }, index) => {
            const row = position ?? index + 1;
            const key = wordingKey(identity, text);
            if (key && !wordings.has(key)) wordings.set(key, { identity, sheet: seq, row, text });
            const scope = questionPayloadScope(identity);
            // A whole question has a canonical null payload, so its scope key
            // determines exactly one identity. Keep the first recording.
            if (scope?.whole && !wholeQuestions.has(scope.key)) {
                wholeQuestions.set(scope.key, { sheet: seq, row, text });
            }
        });
    }
    return {
        destination,
        version: hash(contents!),
        identities: new Set(rows.map(({ identity }) => identity)),
        wholeQuestions,
        wordings,
        previews: rows.filter((row): row is PreviewRow => row.tier === 'preview'),
    };
}

export async function recordQuestionLedger(
    file: string,
    scope: Scope,
    rows: readonly (SheetRow & { deferredBy?: Deferral })[],
    observed?: Awaited<ReturnType<typeof readQuestionLedger>>,
    privateState = false,
) {
    const destination = await canonicalPath(file, privateState);
    const lock = `${destination}.lock`;
    const conflict = () => new Error(`Asked ledger '${file}': conflicting append. Rerun dt ask.`);
    const handle = await open(lock, 'wx', privateState ? PRIVATE_FILE : undefined).catch(async (error: unknown) => {
        if (codeOf(error) === 'EEXIST') {
            if (privateState) await checkPlain(lock, 'file');
            throw new Error(
                `Asked ledger '${file}': lock file '${lock}' already exists. Check its age and the recorded PID. Remove the lock only after confirming that the owning dt ask process has exited and no append is running.`,
            );
        }
        throw error;
    });
    const draft = `${destination}.${randomUUID()}.tmp`;
    try {
        if (privateState && process.platform !== 'win32') await handle.chmod(PRIVATE_FILE);
        await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }) + '\n');
        const { sheets, contents } = await load(destination, scope, true, privateState);
        if (observed?.destination === destination && (contents === undefined || observed.version !== hash(contents))) throw conflict();
        const unique = new Map<string, RecordedRow>();
        for (const [index, { identity, text, covers, deferredBy }] of rows.entries()) {
            if (deferredBy) continue;
            const row: RecordedRow = covers ? { identity, text, tier: 'preview', covers } : { identity, text, tier: 'exact' };
            const prior = unique.get(identity);
            if (prior) {
                const { position: _position, ...recorded } = prior;
                if (JSON.stringify(recorded) !== JSON.stringify(row)) throw new Error('Conflicting text for one question in the sheet');
                continue;
            }
            // A held row still occupies a position in the published sheet.
            if (index !== unique.size) row.position = index + 1;
            unique.set(identity, row);
        }
        const seq = sheets.length + 1;
        sheets.push({ seq, rows: [...unique.values()] });
        const output = await open(draft, 'wx', PRIVATE_FILE);
        try {
            if (privateState && process.platform !== 'win32') await output.chmod(PRIVATE_FILE);
            await output.writeFile(JSON.stringify({ format, scope, sheets, digest: digest(sheets) }, null, 2) + '\n');
        } finally {
            await output.close();
        }
        if ((await snapshot(destination, true, privateState)) !== contents) throw conflict();
        await rename(draft, destination);
        return seq;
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
