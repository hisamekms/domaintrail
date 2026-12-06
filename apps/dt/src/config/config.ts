// domaintrail.jsonc as the app composes it (ADR 0027, Project analysis and configuration; ADR 0030, the sections): each
// owner defines the type, defaults and validation of its section — the analysis `sources`, the generation `generate`
// and `lintHint`, the app the ports and hosts (./server.ts: `open`), the owners of `collab` and `agent` (./collab.ts),
// Collaboration the `classifier` and `templates`, Knowledge the `knowledge` (its store, project and extraction) — and this module puts them together: the file's keys, its validation in a fixed
// order (the first error wins), the old sections `session` and `view` refused with where their keys went, and the
// resolved configuration. The workspace reads the file (`loadConfig`, given `CONFIG_FILE_FORMAT` by the composition)
// and knows none of the sections. The CLI and the language server read the resolved configuration and its errors.
//
// The local override (`domaintrail.local.jsonc`, or `.local.json`; `<name>.local.<ext>` beside a `-c <name>.<ext>`):
// the user's own settings, never committed, read after the project's file and merged into it (`mergeConfig`: objects
// key by key, arrays and scalars replaced), any setting included. The project's file is validated on its own (its
// errors name it), then the merge (its errors name the local file: the project's alone was valid). The two files sit
// in one directory, so their relative paths resolve alike. Without a project file, a local file alone is the
// configuration.
import * as path from 'node:path';
import {
    type GenerationConfigFile,
    GENERATION_CONFIG_KEYS,
    type ResolvedGenerationConfig,
    resolveGenerationConfig,
    unknownTestsTypes,
    unknownTsContexts,
    validateGenerationConfig,
} from '@domaintrail/generation';
import { type ResolvedSourcesConfig, resolveSourcesConfig, type SourcesConfigFile, SOURCES_CONFIG_KEYS, validateSourcesConfig } from '@domaintrail/analysis';
import {
    type ClassifierConfigFile,
    type MessageTemplateConfig,
    resolveCollaborationConfig,
    type ResolvedCollaborationConfig,
    validateClassifierConfig,
    validateTemplatesConfig,
} from '@domaintrail/collaboration';
import {
    type KnowledgeConfigFile,
    KNOWLEDGE_CONFIG_KEYS,
    resolveKnowledgeConfig,
    type ResolvedKnowledgeConfig,
    validateKnowledgeConfig,
} from '@domaintrail/knowledge';
import { DOMAIN_LANGUAGE } from '@domaintrail/modeling';
import { type OpenConfigFile, resolveOpenConfig, SERVER_CONFIG_KEYS, validateOpenConfig } from './server.js';
import {
    type AgentSectionFile,
    checkAgent,
    COLLAB_AGENT_CONFIG_KEYS,
    type CollabSectionFile,
    type ResolvedAgentSection,
    type ResolvedCollabConfig,
    resolveAgent,
    resolveCollab,
    validateAgent,
    validateCollab,
} from './collab.js';

const RULE_LEVELS = ['off', 'questions', 'tests'] as const;
type RuleLevel = (typeof RULE_LEVELS)[number];
type OpenPolicy = 'report' | 'fail';
type RuleContext = RuleLevel | { level: RuleLevel; open?: OpenPolicy };

interface RulesConfig {
    dependencies?: boolean;
    default?: RuleLevel;
    contexts?: Record<string, RuleContext>;
}

/** Config file names, in order of preference within one directory. */
export const CONFIG_FILES = ['domaintrail.jsonc', 'domaintrail.json'] as const;

/** The local override's names beside a config file of `CONFIG_FILES`, in order of preference. */
export const LOCAL_CONFIG_FILES = ['domaintrail.local.jsonc', 'domaintrail.local.json'] as const;

/**
 * The local override's names beside the config file `file` (absolute): `LOCAL_CONFIG_FILES` beside one of
 * `CONFIG_FILES`, else `<name>.local.<ext>` (`-c team.jsonc`: `team.local.jsonc`).
 */
export function localConfigFiles(file: string): string[] {
    const dir = path.dirname(file);
    const base = path.basename(file);
    if ((CONFIG_FILES as readonly string[]).includes(base)) return LOCAL_CONFIG_FILES.map((name) => path.join(dir, name));
    const ext = path.extname(base);
    return [path.join(dir, `${base.slice(0, base.length - ext.length)}.local${ext}`)];
}

/** The keys of domaintrail.jsonc, by where they sit (`''`: the top level; `*`: any key), from every section's owner. */
export const CONFIG_KEYS: Readonly<Record<string, readonly string[]>> = mergeKeys([
    { '': ['$schema', 'language', 'rules'], rules: ['default', 'contexts', 'dependencies'] },
    SOURCES_CONFIG_KEYS,
    GENERATION_CONFIG_KEYS,
    SERVER_CONFIG_KEYS,
    ...COLLAB_AGENT_CONFIG_KEYS,
    KNOWLEDGE_CONFIG_KEYS,
]);

function mergeKeys(parts: readonly Readonly<Record<string, readonly string[]>>[]): Record<string, readonly string[]> {
    const out: Record<string, string[]> = {};
    for (const part of parts) for (const [where, keys] of Object.entries(part)) (out[where] ??= []).push(...keys);
    return out;
}

/** Contents of domaintrail.jsonc / domaintrail.json. Paths are relative to the config file. */
export interface DomainTrailConfigFile extends SourcesConfigFile, GenerationConfigFile, OpenConfigFile {
    $schema?: string;
    /** The DomainTrail language version of the model, which `dt migrate domain` records (absent: 0, the oldest). */
    language?: number;
    rules?: RulesConfig;
    /** Collaboration sessions (`dt collab`, ADR 0026, ADR 0030). */
    collab?: CollabSectionFile;
    /** The agent (`dt agent`, or in process): its API's port and its roles. */
    agent?: AgentSectionFile;
    /** The classifier of the addressed messages (Clef), called by the server in both modes. */
    classifier?: ClassifierConfigFile;
    /** The team's message templates of the chat (after `/`), in both modes. */
    templates?: MessageTemplateConfig[];
    /** Knowledge taken from the sessions (ADR 0031): its store, its project and when it is extracted. */
    knowledge?: KnowledgeConfigFile;
}

export type { ResolvedAgentSection, ResolvedCollabConfig, ResolvedKnowledgeConfig };
export type ResolvedClassifierConfig = ResolvedCollaborationConfig['classifier'];

export interface ResolvedConfig extends ResolvedSourcesConfig, ResolvedGenerationConfig {
    /** Directory all paths are relative to: the config file's directory, or the given root. */
    root: string;
    /** Absolute path of the config file, if one was found. */
    file?: string;
    /** Absolute path of its local override (or of the local file alone), if one was found: merged into it. */
    localFile?: string;
    /** The DomainTrail language version the workspace records (`DOMAIN_LANGUAGE`); absent: none, the oldest. */
    language?: number;
    rules: Required<RulesConfig>;
    open: { port: number; host: string };
    collab: ResolvedCollabConfig;
    agent: ResolvedAgentSection;
    classifier: ResolvedClassifierConfig;
    templates: readonly MessageTemplateConfig[];
    knowledge: ResolvedKnowledgeConfig;
}

export class ConfigError extends Error {}

/** The configuration without a config file: the defaults, rooted at `root`. */
export function defaultConfig(root: string): ResolvedConfig {
    return { root: path.resolve(root), ...resolved({}, undefined, path.resolve(root)) };
}

/**
 * Resolves the contents of the config file `file` (an absolute path): its directory is the root. Throws a ConfigError
 * when they are not valid. Reading the file is the workspace's (`loadConfig`).
 */
export function resolveConfig(text: string, file: string): ResolvedConfig {
    const fail = (msg: string): never => {
        throw new ConfigError(`${file}: ${msg}`);
    };
    const config = validate(parseJsonc(text, file), fail);
    refuseSharedReadPaths(config, file, fail);
    // the only check that reads the disk (the agent's adapter: symbolic links), after the pure validation
    checkAgent(config.agent, path.dirname(file), fail);
    return { root: path.dirname(file), file, ...resolved(config, path.dirname(file)) };
}

/**
 * Resolves the config file `project` (absent: the local file alone) merged with its local override `local`
 * (`mergeConfig`). An error of the project's file names it; an error of the merge names the local file.
 */
export function resolveConfigWithLocal(
    project: { readonly text: string; readonly file: string } | undefined,
    local: { readonly text: string; readonly file: string },
): ResolvedConfig {
    const failIn =
        (file: string) =>
        (msg: string): never => {
            throw new ConfigError(`${file}: ${msg}`);
        };
    let base: unknown = {};
    if (project) {
        base = parseJsonc(project.text, project.file);
        const config = validate(base, failIn(project.file));
        refuseSharedReadPaths(config, project.file, failIn(project.file));
        checkAgent(config.agent, path.dirname(project.file), failIn(project.file));
    }
    const override = parseJsonc(local.text, local.file);
    if (!isObject(override)) return failIn(local.file)('expected an object');
    const dir = path.dirname(local.file);
    const config = validate(mergeConfig(base, override), failIn(local.file));
    checkAgent(config.agent, dir, failIn(local.file));
    return { root: dir, ...(project && { file: project.file }), localFile: local.file, ...resolved(config, dir) };
}

/**
 * Refuses paths to read outside the workspace in a project config file (`file`): they are honoured only from the
 * local override, which git ignores (`checkLocalReadPaths`), so that what the AI may read on a machine is that
 * person's choice, never a commit's.
 */
function refuseSharedReadPaths(config: DomainTrailConfigFile, file: string, fail: (msg: string) => never): void {
    const parts: [string, readonly string[] | undefined][] = [
        ['agent.read.paths', config.agent?.read?.paths],
        ['agent.answer.read.paths', config.agent?.answer?.read?.paths],
        ['agent.run.read.paths', config.agent?.run?.read?.paths],
    ];
    const local = path.basename(localConfigFiles(file)[0]);
    for (const [at, paths] of parts) if (paths?.length) fail(`'${at}' is read only from your local config file: move it to ${local} (git-ignored)`);
}

/** Whether the configuration reads anything outside the workspace (`agent.read*`). */
export const readsOutside = (config: ResolvedConfig): boolean => config.agent.read.answer.length > 0 || config.agent.read.run.length > 0;

/**
 * Refuses the paths to read outside the workspace of a local override that git would commit (`state`: tracked, or
 * not ignored): they are honoured only from one git ignores, or outside any repository. The CLI asks git and calls it
 * after loading.
 */
export function checkLocalReadPaths(config: ResolvedConfig, state: 'tracked' | 'unignored' | 'ignored' | undefined): void {
    if (!config.localFile || !readsOutside(config) || state === 'ignored' || state === undefined) return;
    const name = path.basename(config.localFile);
    throw new ConfigError(
        `${config.localFile}: agent.read.paths (and agent.answer/run.read.paths) are read only from a local config file git ignores, and git ${state === 'tracked' ? 'tracks' : 'does not ignore'} this one: ${state === 'tracked' ? `\`git rm --cached ${name}\`, then ` : ''}add ${name} to .gitignore`,
    );
}

/**
 * `override` merged into `base`: two objects key by key (recursively), anything else (an array, a scalar, `null`) is
 * replaced by the override's.
 */
export function mergeConfig(base: unknown, override: unknown): unknown {
    if (!isObject(base) || !isObject(override)) return override;
    const out: Record<string, unknown> = {};
    // own properties only, `__proto__` included as a key (JSON.parse makes it one): never a prototype
    const put = (key: string, value: unknown): void => {
        Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
    };
    for (const [key, value] of Object.entries(base)) put(key, value);
    for (const [key, value] of Object.entries(override)) put(key, Object.hasOwn(base, key) ? mergeConfig(base[key], value) : value);
    return out;
}

/**
 * Every section with its defaults, in the order the resolved configuration always had. `dir` resolves the runner's
 * `dt`; `root` (by default `dir`) names the `files` store's project when the file names none.
 */
function resolved(config: DomainTrailConfigFile, dir?: string, root: string | undefined = dir): Omit<ResolvedConfig, 'root' | 'file'> {
    return {
        ...resolveSourcesConfig(config),
        ...resolveGenerationConfig(config),
        rules: resolveRules(config.rules),
        open: resolveOpenConfig(config),
        collab: resolveCollab(config.collab),
        agent: resolveAgent(config.agent, dir),
        classifier: resolveCollaborationConfig({ classifier: config.classifier }).classifier,
        templates: config.templates ?? [],
        knowledge: resolveKnowledgeConfig(config.knowledge, path.basename(root ?? '')),
        ...(config.language !== undefined && { language: config.language }),
    };
}

function resolveRules(rules?: RulesConfig): ResolvedConfig['rules'] {
    return { default: rules?.default ?? 'questions', contexts: rules?.contexts ?? {}, dependencies: rules?.dependencies ?? false };
}

/** Reads only the rules section of historical configuration, with the same local merge as the CLI. */
export function resolveRuleFiles(project?: { text: string; file: string }, local?: { text: string; file: string }): ResolvedConfig['rules'] {
    const read = ({ text, file }: { text: string; file: string }) => {
        const fail = (msg: string): never => {
            throw new ConfigError(`${file}: ${msg}`);
        };
        const config = parseJsonc(text, file);
        if (!isObject(config)) return fail('expected an object');
        const { rules } = config;
        validateRulesConfig(rules, fail);
        return rules;
    };
    const base = project && read(project);
    const rules = local ? mergeConfig(base, read(local) ?? {}) : base;
    validateRulesConfig(rules, (msg) => {
        throw new ConfigError(`${local?.file ?? project?.file}: ${msg}`);
    });
    return resolveRules(rules);
}

/** The file to read and how: what the composition gives the workspace's `loadConfig`. */
export const CONFIG_FILE_FORMAT = {
    files: CONFIG_FILES,
    resolve: resolveConfig,
    localFiles: localConfigFiles,
    resolveWithLocal: resolveConfigWithLocal,
    defaults: defaultConfig,
    notFound: (configPath: string): Error => new ConfigError(`Config file not found: ${configPath}`),
};

/**
 * Throws a ConfigError when `generate.ts.contexts` names a context the model does not have.
 * Only known once the model is analyzed, so `dt generate` calls it after checking.
 */
export function checkTsContexts(config: ResolvedConfig, contexts: readonly string[]): void {
    const wrong = unknownTsContexts(config, contexts);
    if (wrong !== undefined) throw new ConfigError(`${config.file ?? config.localFile ?? 'config'}: ${wrong}`);
}

export function ruleLevel(rules: ResolvedConfig['rules'], context: string): RuleLevel {
    const setting = ruleContext(rules, context);
    return typeof setting === 'object' ? setting.level : (setting ?? rules.default);
}

export function ruleOpenPolicy(rules: ResolvedConfig['rules'], context: string): OpenPolicy {
    const setting = ruleContext(rules, context);
    return typeof setting === 'object' ? (setting.open ?? 'report') : 'report';
}

function ruleContext(rules: ResolvedConfig['rules'], context: string): RuleContext | undefined {
    return Object.hasOwn(rules.contexts, context) ? rules.contexts[context] : undefined;
}

/** The rule-using commands can check context names once the current model is known. */
export function checkRuleContexts(config: ResolvedConfig, contexts: readonly string[]): void {
    const unknown = Object.keys(config.rules.contexts).filter((context) => !contexts.includes(context));
    if (unknown.length) {
        throw new ConfigError(
            `${config.file ?? config.localFile ?? 'config'}: 'rules.contexts' names unknown contexts: ${unknown.join(', ')} (contexts: ${contexts.join(', ') || 'none'}).`,
        );
    }
}

/** Throws a ConfigError when `generate.ts.tests.types` names a type the model does not have (known after checking). */
export function checkTestsTypes(config: ResolvedConfig, types: readonly string[]): void {
    const wrong = unknownTestsTypes(config, types);
    if (wrong !== undefined) throw new ConfigError(`${config.file ?? config.localFile ?? 'config'}: ${wrong}`);
}

/**
 * The config file's text with `"language": version` at its top level (`dt migrate domain` records the version it
 * reached): the value replaced where the key is, else the key added first in the object (after a leading
 * `$schema`), at the indent of the next line. Comments and layout stay. `text` must be a valid config file (an object).
 */
export function withLanguage(text: string, version: number): string {
    // the top-level tokens: skip strings, comments and nested objects/arrays to find the key and the opening brace
    let depth = 0;
    let open = -1;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '/' && text[i + 1] === '/') i = text.indexOf('\n', i) === -1 ? text.length : text.indexOf('\n', i);
        else if (ch === '/' && text[i + 1] === '*') i = text.indexOf('*/', i + 2) + 1;
        else if (ch === '"') {
            const start = i++;
            while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
            const value = /^\s*:\s*/.exec(text.slice(i + 1));
            if (depth === 1 && text.slice(start, i + 1) === '"language"' && value) {
                const at = i + 1 + value[0].length;
                const old = /^-?[\d.eE+-]+|^"(?:[^"\\]|\\.)*"|^\w+/.exec(text.slice(at))?.[0] ?? '';
                return text.slice(0, at) + String(version) + text.slice(at + old.length);
            }
        } else if (ch === '{' || ch === '[') {
            if (++depth === 1 && open === -1) open = i;
        } else if (ch === '}' || ch === ']') depth--;
    }
    if (open === -1) return text;
    const rest = text.slice(open + 1);
    const indent = /^[ \t]*\r?\n([ \t]+)/.exec(rest)?.[1] ?? '  ';
    // after a leading `"$schema": "…",` line, where `dt init` writes it
    const schema = /^[ \t]*\r?\n[ \t]*"\$schema"\s*:\s*"[^"\n]*"\s*,[ \t]*\r?\n/.exec(rest);
    if (schema) {
        const at = open + 1 + schema[0].length;
        return `${text.slice(0, at)}${indent}"language": ${version},\n${text.slice(at)}`;
    }
    // an empty object takes the key without a comma (a .json file has no trailing commas)
    const empty = /^\s*}/.test(rest.replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ''));
    return `${text.slice(0, open + 1)}\n${indent}"language": ${version}${empty ? '' : ','}${empty ? '\n' : ''}${rest.replace(/^[ \t]*(?=\r?\n)/, '')}`;
}

/** JSON with comments and trailing commas (JSONC). */
export function parseJsonc(text: string, file = 'config'): unknown {
    let out = '';
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        if (ch === '"') {
            const start = i++;
            while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
            out += text.slice(start, ++i);
        } else if (ch === '/' && text[i + 1] === '/') {
            while (i < text.length && text[i] !== '\n') i++;
        } else if (ch === '/' && text[i + 1] === '*') {
            const end = text.indexOf('*/', i + 2);
            i = end === -1 ? text.length : end + 2;
        } else {
            out += ch;
            i++;
        }
    }
    try {
        return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
    } catch (e) {
        throw new ConfigError(`${file}: invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
    }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The sections' checks in the order of the file's documentation: the first error is the one reported. */
function validate(raw: unknown, fail: (msg: string) => never): DomainTrailConfigFile {
    if (!isObject(raw)) return fail('expected an object');
    for (const key of Object.keys(raw)) {
        if (key === 'session') fail(sessionRenamed(raw.session));
        if (key === 'view') fail(viewRenamed(raw.view));
        if (!CONFIG_KEYS[''].includes(key)) fail(`unknown key '${key}'`);
    }
    if (raw.language !== undefined && (typeof raw.language !== 'number' || !Number.isInteger(raw.language) || raw.language < 0))
        fail(`'language' must be a whole number from 0 (the DomainTrail language version), got ${JSON.stringify(raw.language)}`);
    if (typeof raw.language === 'number' && raw.language > DOMAIN_LANGUAGE)
        fail(`'language' is ${raw.language}, newer than this dt's language (${DOMAIN_LANGUAGE}): update dt`);
    validateSourcesConfig(raw, fail);
    validateRulesConfig(raw.rules, fail);
    validateGenerationConfig(raw, fail);
    validateOpenConfig(raw, fail);
    if (raw.collab !== undefined) validateCollab(raw.collab, CONFIG_KEYS, fail);
    if (raw.agent !== undefined) validateAgent(raw.agent, CONFIG_KEYS, fail);
    validateClassifierConfig(raw.classifier, fail);
    validateTemplatesConfig(raw.templates, fail);
    validateKnowledgeConfig(raw.knowledge, fail);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- every key was checked above
    return raw as DomainTrailConfigFile;
}

function validateRulesConfig(rules: unknown, fail: (msg: string) => never): asserts rules is RulesConfig | undefined {
    if (rules === undefined) return;
    if (!isObject(rules)) return fail("'rules' must be an object");
    for (const key of Object.keys(rules)) if (!CONFIG_KEYS.rules.includes(key)) fail(`unknown key 'rules.${key}'`);
    const check = (level: unknown, at: string): void => {
        if (level === 'verify') fail(`'${at}': the 'verify' rule level is not available; use 'tests'`);
        if (!(RULE_LEVELS as readonly unknown[]).includes(level)) fail(`'${at}' must be one of ${RULE_LEVELS.join(', ')}`);
    };
    if (rules.default !== undefined) check(rules.default, 'rules.default');
    if (rules.dependencies !== undefined && typeof rules.dependencies !== 'boolean') fail("'rules.dependencies' must be a boolean");
    if (rules.contexts === undefined) return;
    if (!isObject(rules.contexts)) return fail("'rules.contexts' must be an object keyed by context name");
    for (const [context, setting] of Object.entries(rules.contexts)) {
        const at = `rules.contexts.${context}`;
        if (isObject(setting)) {
            for (const key of Object.keys(setting)) if (key !== 'level' && key !== 'open') fail(`unknown key '${at}.${key}'`);
            check(setting.level, `${at}.level`);
            if (setting.open !== undefined && setting.open !== 'report' && setting.open !== 'fail') fail(`'${at}.open' must be one of report, fail`);
        } else {
            check(setting, at);
        }
    }
}

/**
 * The error of the old `session` section (ADR 0030: no compatibility): where each of its keys went —
 * `session.agent.port` to `agent.port`, the other `session.agent.*` to `agent.run`, `session.classifier` to the
 * top-level `classifier`, the rest to `collab`.
 */
export function sessionRenamed(session: unknown): string {
    const moves: string[] = [];
    if (isObject(session)) {
        const rest = Object.keys(session).filter((k) => k !== 'agent' && k !== 'classifier');
        if (rest.length) moves.push(`${rest.map((k) => `session.${k}`).join(', ')} to collab`);
        const agent = session.agent;
        if (isObject(agent)) {
            for (const key of Object.keys(agent)) {
                if (key === 'port') moves.push('session.agent.port to agent.port');
                else if (key === 'run') moves.push('session.agent.run.* to agent.run');
                else moves.push(`session.agent.${key} to agent.run.${key}`);
            }
        } else if (agent !== undefined) moves.push('session.agent to agent (its port) and agent.run (the rest)');
        if (session.classifier !== undefined) moves.push('session.classifier to classifier');
    }
    return moves.length
        ? `'session' was renamed: move ${moves.join('; ')}`
        : "'session' was renamed: move session.agent.port to agent.port, the other session.agent.* to agent.run, session.classifier to classifier, the rest to collab";
}

/** The error of the old `view` section: it is `open` (as `dt view` is `dt open`). */
export function viewRenamed(view: unknown): string {
    const keys = isObject(view) ? Object.keys(view) : [];
    return keys.length ? `'view' was renamed to 'open': move ${keys.map((k) => `view.${k} to open.${k}`).join(', ')}` : "'view' was renamed to 'open'";
}
