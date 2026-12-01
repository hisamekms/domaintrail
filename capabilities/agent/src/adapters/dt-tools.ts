// `dt fmt` and `dt check` after the agent (ADR 0026, S6), run with this very CLI (the runtime that runs it and its
// entry), never a `dt` found on the PATH, as an argument array in the workspace root. `dt fmt` leaves a file with
// syntax errors untouched and exits 1. `dt check` exits 1 for failing decisions and 2 for static errors. Those
// outcomes mean the tools ran. Their output is not kept: the server analyzes the result itself.
import { spawn } from 'node:child_process';
import type { DslTools } from '../core/ports.js';
import { privateDir } from './dt-shim.js';

/** How `dt` is started: the runtime and the CLI's entry (e.g. `process.execPath` and `dist/dt.js`). */
export interface DtCommand {
    readonly command: string;
    readonly args: readonly string[];
}

export interface DtToolsOptions {
    readonly dt: DtCommand;
    /** The workspace root (`-r`) and the explicit config file (`-c`), if one was given. */
    readonly root: string;
    readonly configPath?: string;
    readonly log: (line: string) => void;
}

/** How long one command may take. */
const TIMEOUT_MS = 5 * 60_000;

async function run(options: DtToolsOptions, command: string): Promise<number | null> {
    const args = [...options.dt.args, '-r', options.root, ...(options.configPath ? ['-c', options.configPath] : []), command];
    // a fresh private working directory outside the workspace, so that no runtime picks a config of it up; `-r` names it
    const cwd = await privateDir(options.root, 'domaintrail-dt-run-');
    try {
        return await spawned(options, args, cwd.dir);
    } finally {
        await cwd.dispose();
    }
}

function spawned(options: DtToolsOptions, args: readonly string[], cwd: string): Promise<number | null> {
    return new Promise((resolve, reject) => {
        const child = spawn(options.dt.command, args, {
            cwd,
            shell: false,
            stdio: ['ignore', 'ignore', 'ignore'],
            timeout: TIMEOUT_MS,
            windowsHide: true,
        });
        child.once('error', reject);
        child.once('close', (code) => resolve(code));
    });
}

export function createDtTools(options: DtToolsOptions): DslTools {
    const ran = async (command: 'fmt' | 'check'): Promise<boolean> => {
        try {
            const code = await run(options, command);
            const completed = code === 0 || code === 1 || (command === 'check' && code === 2);
            if (!completed) options.log(`dt ${command} did not run (exit ${code ?? 'by a signal'})`);
            return completed;
        } catch (e) {
            options.log(`dt ${command} could not start: ${e instanceof Error ? e.message : String(e)}`);
            return false;
        }
    };
    return { format: () => ran('fmt'), check: () => ran('check') };
}
