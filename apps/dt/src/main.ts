import { GENERATED_MARKER } from '@domaintrail/generation';
import { isModelSource, sourceSelection } from '@domaintrail/analysis';
import { type CliDeps } from './cli/ports.js';
import { type CliIO, consoleIO, runCli } from './cli/main.js';
import { checkLocalReadPaths, CONFIG_FILE_FORMAT, ConfigError, readsOutside, type ResolvedConfig } from './config/config.js';
import { type LanguageServerFiles } from './lsp/server.js';
import { fileTrustStore } from './cli/trust.js';
import { readRevisionSources, resolveModelRevision } from './cli/question-baseline.js';
import { startLanguageServer } from './lsp/start.js';
import {
    createGeneratedOutput,
    createSourceArchive,
    findDomainFiles as findSources,
    gitFileState,
    hasCastLintRule,
    LINT_HINT,
    loadConfig as readConfig,
    loadWorkspace as readWorkspace,
    pruneStateDirs,
    SourceScope,
} from '@domaintrail/workspace';
import { workspaceState } from './wiring/state.js';

/** domaintrail.jsonc, read by the workspace and resolved by the sections' owners as the app composes them. */
const loadConfig = async (opts: { start: string; configPath?: string }): Promise<ResolvedConfig> => {
    const config = await readConfig(opts, CONFIG_FILE_FORMAT);
    // what the AI reads outside the workspace only from a local file git ignores: asked of git (fail closed)
    if (config.localFile && readsOutside(config)) {
        const state = await gitFileState(config.localFile).catch((e: unknown) => {
            throw new ConfigError(`${config.localFile}: git could not tell whether it ignores this file (${e instanceof Error ? e.message : String(e)})`);
        });
        checkLocalReadPaths(config, state);
    }
    return config;
};

/** The sources the configuration names (the analysis's `sources`), found and read by the workspace. */
const findDomainFiles = (root: string, sources: readonly string[], respectGitignore: boolean): Promise<string[]> =>
    findSources(root, sourceSelection(sources, respectGitignore));
const loadWorkspace = (root: string, sources: readonly string[], respectGitignore: boolean): ReturnType<typeof readWorkspace> =>
    readWorkspace(root, sourceSelection(sources, respectGitignore));

/** The language server's view of the workspace: the config and the sources, as `dt check` finds them. */
const languageServerFiles: LanguageServerFiles = {
    loadConfig,
    sourceScope: (root, sources, respectGitignore) => new SourceScope(root, sourceSelection(sources, respectGitignore)),
    findDomainFiles,
    readBase: async (config, ref) => (await readRevisionSources(config, await resolveModelRevision(config, ref))).filter(isModelSource),
};

/** Asks `question` on the terminal (stderr), and whether the answer is yes. */
async function askOnTerminal(question: string): Promise<boolean> {
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
        return /^y(es)?$/i.test((await rl.question(question)).trim());
    } finally {
        rl.close();
    }
}

/** What Ctrl+C stops, in the order registered; stopped in reverse (the agent in process before its server). */
const interruptible: (() => Promise<unknown>)[] = [];

/** Stops `stop` on Ctrl+C (or SIGTERM), after whatever was registered later, then exits with 130. */
function onInterrupt(stop: () => Promise<unknown>): void {
    interruptible.push(stop);
    if (interruptible.length > 1) return;
    const interrupted = (): void => {
        void (async () => {
            for (const s of [...interruptible].reverse()) await s().catch(() => undefined);
        })().finally(() => process.exit(130));
    };
    process.once('SIGINT', interrupted);
    process.once('SIGTERM', interrupted);
}

/**
 * The adapters of `dt`: the workspace on disk, the Live View, the session server, the agent and the language server.
 * The servers are loaded only by the commands that start them.
 */
export function cliDeps(): CliDeps {
    return {
        loadConfig,
        openKnowledgeStore: async (config, approval) => (await import('./wiring/knowledge.js')).openKnowledgeStore(config, approval),
        findDomainFiles,
        loadWorkspace,
        exportSources: ({ root, sources, respectGitignore, configFile }) =>
            createSourceArchive({ root, selection: sourceSelection(sources, respectGitignore), ...(configFile !== undefined && { configFile }) }),
        // loads the layout engine only when `dt export svg` draws
        diagramViews: async (options) => (await import('./wiring/diagram.js')).loadDiagramViews(options),
        castLintHint: async (root) => ((await hasCastLintRule(root)) ? undefined : LINT_HINT),
        // the manifest in the workspace's state directory (an older `.domaintrail/` moved there first, said on stderr)
        generatedOutput: createGeneratedOutput(GENERATED_MARKER, async (root) => (await workspaceState(root, (line) => console.error(line))).state),
        withMutationTests: async (options, use) => (await import('./wiring/mutation-tests.js')).withMutationTests(options, use),
        openWorkspaceState: async (root, log, shouldOpen) => (await workspaceState(root, log, ({ state }) => shouldOpen(state))).state,
        startViewServer: async (options) => (await import('./wiring/view.js')).startViewServer(options),
        startSessionServer: async (options) => {
            const server = await (await import('./wiring/session.js')).startSessionServer(options);
            // Ctrl+C stops the server cleanly: the agent's credential file is removed and the database closed
            onInterrupt(() => server.stop());
            return server;
        },
        issueFacilitatorLink: async (root) => (await import('./wiring/session.js')).issueFacilitatorLink(root),
        issueAgentLink: async (root) => (await import('./wiring/session.js')).issueAgentLink(root),
        issueInvite: async (root, stop) => (await import('./wiring/session.js')).issueInvite(root, stop),
        issueOpenLink: async (root) => (await import('./wiring/session.js')).issueOpenLink(root),
        startTunnel: async ({ port, log }) => {
            const tunnel = await (await import('./wiring/tunnel.js')).startQuickTunnel({ port, log });
            // Ctrl+C stops cloudflared after the server (registered before it, stopped after it)
            onInterrupt(() => tunnel.stop());
            return tunnel;
        },
        checkAgent: async (agent) => {
            const adapters = await import('@domaintrail/agent');
            return agent === 'codex' ? adapters.checkCodex() : adapters.checkClaudeCode();
        },
        localConfigState: (file) => gitFileState(file),
        trust: fileTrustStore(),
        ...(process.stdin.isTTY && process.stderr.isTTY && { confirm: askOnTerminal }),
        startAgent: async (options) => {
            // the agent's `dt` and `dt fmt` / `dt check` after it: `agent.run.dt`, else this very CLI, with the runtime
            // and the entry running it now
            const [command, ...args] = options.dt ?? [];
            const dt = command ? { command, args } : { command: process.execPath, args: process.argv[1] ? [process.argv[1]] : [] };
            const agent = await (await import('./wiring/subscriber.js')).startSubscriber({ ...options, dt });
            // Ctrl+C: the run in hand is released or failed as interrupted, and its agent stopped, before exiting
            onInterrupt(() => agent.stop());
            return agent;
        },
        pruneState: (options) => pruneStateDirs(options),
        // loads the language server only when `dt lsp` starts it
        startLanguageServer: (options) => startLanguageServer(options, languageServerFiles),
        startMcpServer: async (options) => (await import('./mcp/start.js')).startMcpServer(options, { loadWorkspace }),
        // loads the layout engine only when `dt publish` lays the stormings out
        publishStormings: async (options) => (await import('./wiring/publish.js')).publishStormings(options),
    };
}

/** Runs `dt` with `argv` and returns the process exit code. */
export function runDt(argv: readonly string[], io: CliIO = consoleIO): Promise<number> {
    return runCli(argv, io, cliDeps());
}
