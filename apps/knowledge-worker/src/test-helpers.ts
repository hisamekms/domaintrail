// The Worker in workerd for the unit tests: bundled from src/worker.ts as `wrangler deploy` would bundle the shipped
// worker.js, run by Miniflare with a local D1 and R2 and the bindings of template/wrangler.jsonc, its migrations
// applied, and listening on a loopback port.
import * as path from 'node:path';
import { Miniflare, type WorkerOptions } from 'miniflare';
import type { D1Database } from './env.js';

const ROOT = path.join(import.meta.dir, '..');
const TEMPLATE = path.join(ROOT, 'template');

interface WranglerConfig {
    name: string;
    compatibility_date: string;
    assets: { directory: string; binding: string };
    d1_databases: { binding: string }[];
    r2_buckets: { binding: string }[];
    triggers: { crons: string[] };
    vars: Record<string, string>;
}

export interface RunningWorker {
    readonly url: string;
    readonly db: D1Database;
    readonly config: WranglerConfig;
    /** Runs the Cron Trigger as if at `time`. */
    scheduled(time: Date): Promise<void>;
    dispose(): Promise<void>;
}

let bundled: Promise<string> | undefined;
/** The Worker bundled once per test process. */
function bundle(): Promise<string> {
    bundled ??= (async (): Promise<string> => {
        const built = await Bun.build({ entrypoints: [path.join(ROOT, 'src', 'worker.ts')], target: 'browser', format: 'esm' });
        if (!built.success) throw new Error(built.logs.map((l) => l.message).join('\n'));
        return built.outputs[0].text();
    })();
    return bundled;
}

/** The statements of a migration file: its `;`-ended statements without the comments. */
export function statementsOf(sql: string): string[] {
    return sql
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n')
        .split(/;\s*$/m)
        .map((s) => s.trim())
        .filter(Boolean);
}

export interface StartOptions {
    /** Apply the template's migrations (default true). */
    readonly migrate?: boolean;
    /** The directory of the page's files, served as the Worker's static assets (the built `page/`); none by default. */
    readonly page?: string;
    /** The port to listen on (default: any free one). */
    readonly port?: number;
}

/** Starts the Worker with the template's bindings, `vars` over its variables, and (unless `migrate: false`) its schema. */
export async function startWorker(vars: Record<string, string> = {}, options: StartOptions = {}): Promise<RunningWorker> {
    const config = Bun.JSONC.parse(await Bun.file(path.join(TEMPLATE, 'wrangler.jsonc')).text()) as WranglerConfig;
    const env: NonNullable<WorkerOptions['config']['env']> = {};
    for (const [name, value] of Object.entries({ ...config.vars, ...vars })) env[name] = { type: 'text', value };
    for (const { binding } of config.d1_databases) env[binding] = { type: 'd1', id: binding };
    for (const { binding } of config.r2_buckets) env[binding] = { type: 'r2', name: binding };
    if (options.page !== undefined) env[config.assets.binding] = { type: 'assets' };

    const mf = new Miniflare({
        workers: [
            {
                config: {
                    name: config.name,
                    compatibilityDate: config.compatibility_date,
                    manifest: {
                        mainModule: 'worker.js',
                        modules: { 'worker.js': { type: 'esm', contents: await bundle() } },
                    },
                    env,
                    assets: options.page === undefined ? undefined : { directory: options.page, hasUserWorker: true, runWorkerFirst: true },
                },
            },
        ],
        host: '127.0.0.1',
        port: options.port ?? 0,
        cf: false,
        enableDevRegistry: false,
    });
    const url = (await mf.ready).toString().replace(/\/$/, '');
    const db = await mf.getD1Database('DB');
    if (options.migrate !== false) {
        const files = [...new Bun.Glob('*.sql').scanSync(path.join(TEMPLATE, 'migrations'))].sort();
        for (const file of files) {
            const sql = await Bun.file(path.join(TEMPLATE, 'migrations', file)).text();
            await db.batch(statementsOf(sql).map((s) => db.prepare(s)));
        }
    }
    return {
        url,
        db,
        config,
        async scheduled(time) {
            const worker = await mf.getWorker();
            await worker.scheduled({ scheduledTime: time, cron: config.triggers.crons[0] });
        },
        dispose: () => mf.dispose(),
    };
}
