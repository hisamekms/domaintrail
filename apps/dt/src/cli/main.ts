import { readdirSync, readFileSync } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Command, type CommanderError, InvalidArgumentError, Option } from 'commander';
import {
    ruleReading,
    analyzeDomain,
    completeChanges,
    compareRenames,
    type ChangedRules,
    type DeclarationDiff,
    type UndecidedRuleChange,
    type RenameTracking,
    DOMAIN_LANGUAGE,
    type DomainModel,
    semanticIROf,
    contextNames,
    formatDomain,
    generationGateDiagnostics,
    hasExternalObligations,
    migrateDomain,
    migrateEntityComparisons,
    functionUses,
} from '@domaintrail/modeling';
import { declarations, formatStorming, isStormingFile, migrateStorming, openGaps } from '@domaintrail/storming';
import {
    generatedContextModules,
    generateTypeScript,
    type GeneratedFile,
    policyModes,
    staysInside,
    targetCapabilityDiagnostics,
    testsWarnings,
} from '@domaintrail/generation';
import { type Analysis, analyze, isModelSource, sourceMatcher } from '@domaintrail/analysis';
import { compareDiagnostics, formatDiagnostic, jsonDiagnostic, type JsonDiagnostic, type SourceFile } from '@domaintrail/kernel';
import { JOURNEY_FILE, journeyDiagnostics, journeyNames } from '@domaintrail/collaboration';
import { KNOWLEDGE_DIR, knowledgeDiagnostics, readKnowledgeFiles } from '@domaintrail/knowledge';
import { checkRuleContexts, checkTestsTypes, checkTsContexts, ConfigError, type ResolvedConfig, withLanguage } from '../config/config.js';
import { guideOverview, guideTopic, parseGuide, practiceOf } from './guide.js';
import {
    AGENT_ROLES,
    type AgentOptions,
    type AgentRole,
    type CliDeps,
    SessionError,
    type SessionSettings,
    type SourcesExportOptions,
    type StartedAgent,
    type StartedSession,
    type StartedTunnel,
    StateError,
    TunnelError,
} from './ports.js';
import { checkSvgOptions, exportSvg, SvgExportError, type SvgExportOptions } from './export-svg.js';
import {
    compactTopicText,
    decisions,
    decisionSummary,
    emptyDecisions,
    openDecisionReport,
    questionSheet,
    requesterEvaluation,
    sheetText,
    topicText,
    type DecisionOptions,
} from './decisions.js';
import { changedRulesText } from './changed-rules-text.js';
import { defaultQuestionLedger, ledgerScope, readQuestionLedger, recordQuestionLedger, useDefaultQuestionLedger } from './question-ledger.js';
import { questionBaseline, QuestionBaselineError, readRevisionSources, resolveModelRevision } from './question-baseline.js';
import { compareDependencies, dependenciesText, dependencyCatalog, dependencyChangeText, dependencyNotes } from './dependencies.js';
import { lookup, showAllJson, showJson, showText, WHOLE_MODEL_SCHEMA_VERSION } from './show.js';
import { showTypeScript, showTypeScriptText } from './show-typescript.js';
import {
    approveSettings,
    checkApproved,
    NotApproved,
    pinnedApproval,
    PUBLISH_PROJECT_ENV,
    PUBLISH_URL_ENV,
    type SettingsApproval,
    type StartFlags,
} from './trust.js';
import { PublishError } from './publish.js';
import guide from '../../../../docs/guide.md' with { type: 'text' };
import { designLevelAdvice } from './storming-advice.js';
import { applyInitPlan, initPlan, initPlanText } from './init.js';
import { registerKnowledgeCommand } from './knowledge.js';
import { mutate, parseMutationJobs, parseMutationTimeout } from './mutate.js';
import { tsFiles, tsOutputs } from './typescript-output.js';

export interface CliIO {
    out: (line: string) => void;
    err: (line: string) => void;
    /** Bytes to stdout (`dt export sources -o -`); absent where there is no binary output. */
    bytes?: (data: Uint8Array) => Promise<void>;
}

/** Lines to stdout and stderr. */
export const consoleIO: CliIO = {
    out: (l) => console.log(l),
    err: (l) => console.error(l),
    bytes: (data) => new Promise<void>((resolve, reject) => void process.stdout.write(data, (e) => (e ? reject(e) : resolve()))),
};

/** An expected failure: printed as one line on stderr, exiting with `exitCode`. */
class CliError extends Error {
    constructor(
        message: string,
        readonly exitCode = 1,
    ) {
        super(message);
    }
}

type Format = 'text' | 'json';

const baseOption = () => new Option('--base <ref>', 'review decisions, rules, bindings and dependencies against a Git revision');
const langOption = () => new Option('--lang <lang>', 'language of decision details (default: en)').choices(['ja', 'en']);

function usageErrorWithExitThree(error: CommanderError): never {
    if (error.exitCode !== 0) error.exitCode = 3;
    throw error;
}

const formatOption = () => new Option('--format <format>', 'output format').choices(['text', 'json']).default('text');

type DeclarationReview = { declarations: DeclarationDiff };

/** What `--format json` prints: one JSON document on stdout (see schema/diagnostics.schema.json). */
interface JsonReport {
    diagnostics?: JsonDiagnostic[];
    renameTracking?: RenameTracking;
    decisions?:
        | (ReturnType<typeof decisions> & { review?: { declarations?: DeclarationDiff } })
        | (ReturnType<typeof openDecisionReport> & { review?: DeclarationReview })
        | { review: DeclarationReview };
    rules?: { id: string; label?: string; reading: string }[];
    summary?: { files: number; errors: number; warnings: number; infos?: number };
    /** Output directories written by `generate ts`, relative to the working directory. */
    written?: string[];
    /** Public names added or removed since the previous generation, grouped by context. */
    exports?: ExportChange[];
    /** `generate ts`: advice about the project (what text mode prints after `hint: `). */
    hints?: string[];
    /** Why the command failed, unless only because of the diagnostics of `check`. */
    error?: string;
}

/**
 * Checks the workspace. In text mode the diagnostics and the summary are printed; in JSON mode they are put into
 * `report`, printed by the caller.
 */
/**
 * The journey file's findings (`domaintrail.journey.json` at the root, when there is one): J001 when it does not read
 * against its schema (an error), J002 / J003 when a journey names a storming or a context the workspace lacks.
 */
async function journeyCheck(root: string, analysis: Analysis): Promise<Analysis> {
    const text = await readFile(path.join(root, JOURNEY_FILE), 'utf8').catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return undefined;
        throw e;
    });
    if (text === undefined) return analysis;
    const names = journeyNames(
        analysis.model ? contextNames(analysis.model) : [],
        analysis.stormings.stormings.map((s) => s.id),
    );
    const found = journeyDiagnostics(text, names);
    if (found.length === 0) return analysis;
    return {
        ...analysis,
        diagnostics: [...analysis.diagnostics, ...found].sort(compareDiagnostics),
        ok: analysis.ok && !found.some((d) => d.severity === 'error'),
    };
}

/**
 * The knowledge items' files (`knowledge/kn_*.md` at the root, the `files` store of ADR 0031), when there are any: K001
 * when one does not read (an error), K002 when an item is about a sticky that no `.dtes` of the workspace has.
 */
async function knowledgeCheck(root: string, analysis: Analysis): Promise<Analysis> {
    const files = await readKnowledgeFiles(path.join(root, KNOWLEDGE_DIR), root);
    if (files.length === 0) return analysis;
    const { stormings } = analysis;
    const found = knowledgeDiagnostics(files, {
        stickies: new Set(
            stormings.stormings.flatMap((s) =>
                declarations(s)
                    .filter((d) => d.kind !== 'timeline' && d.kind !== 'group' && d.kind !== 'stage')
                    .map((d) => `${s.id}.${d.id}`),
            ),
        ),
        stormings: new Set(stormings.stormings.map((s) => s.id)),
        complete: stormings.syntaxOk,
    });
    if (found.length === 0) return analysis;
    return {
        ...analysis,
        diagnostics: [...analysis.diagnostics, ...found].sort(compareDiagnostics),
        ok: analysis.ok && !found.some((d) => d.severity === 'error'),
    };
}

async function loadCheckSources(cfg: ResolvedConfig, deps: CliDeps) {
    return (await deps.loadWorkspace(cfg.root, cfg.sources, cfg.respectGitignore)).filter((source) => isModelSource(source) || isStormingFile(source.path));
}

async function runCheck(
    config: ResolvedConfig,
    io: CliIO,
    deps: CliDeps,
    report?: JsonReport,
    options: {
        forGeneration?: boolean;
        advice?: { storming?: string; timeline?: string };
        lang?: DecisionOptions['lang'];
        scope?: 'dtes';
        noKnowledge?: boolean;
        explain?: boolean;
        sources?: SourceFile[];
        comparison?: { baseline: Awaited<ReturnType<typeof questionBaseline>>; ref: string; detail?: 'declarations' | 'rules' | 'open' };
    } = {},
): Promise<Analysis & { declarationDiff?: DeclarationDiff; changedRules?: ChangedRules; undecidedRuleChanges?: UndecidedRuleChange[] }> {
    const root = config.root;
    const sources = options.sources ?? (await loadCheckSources(config, deps));
    const model = await analyze(sources, config);
    const comparison = options.comparison && compareRenames(options.comparison.baseline, model, options.comparison.ref, options.comparison.detail);
    const undecidedRuleChanges = comparison?.undecidedRules ?? comparison?.declarations?.undecidedRules;
    const analyzed = comparison
        ? {
              ...model,
              diagnostics: [...model.diagnostics, ...comparison.diagnostics].sort(compareDiagnostics),
              ok: model.ok && !comparison.diagnostics.some((d) => d.severity === 'error'),
          }
        : model;
    const gateDiagnostics = options.forGeneration
        ? [
              ...(analyzed.sourceModel ? generationGateDiagnostics(analyzed.sourceModel) : []),
              ...(analyzed.model ? targetCapabilityDiagnostics(analyzed.model, 'ts') : []),
          ]
        : [];
    const gated = gateDiagnostics.length
        ? {
              ...analyzed,
              diagnostics: [...analyzed.diagnostics, ...gateDiagnostics].sort(compareDiagnostics),
              ok: analyzed.ok && !gateDiagnostics.some((d) => d.severity === 'error'),
          }
        : analyzed;
    // Keep the .dt model as input for .dtes ref linking, while reporting only the selected sources.
    const scoped: Analysis =
        options.scope === 'dtes'
            ? {
                  ...gated,
                  files: gated.stormings.files,
                  diagnostics: gated.stormings.diagnostics,
                  ok: gated.stormings.syntaxOk && !gated.stormings.diagnostics.some((d) => d.severity === 'error'),
              }
            : gated;
    const checked = options.scope === 'dtes' ? scoped : await journeyCheck(root, scoped);
    // the items' files are the `files` store's: with `cloudflare` the workspace has none to check
    const base = options.scope !== 'dtes' && !options.noKnowledge && config.knowledge.store === 'files' ? await knowledgeCheck(root, checked) : checked;
    const incomplete =
        options.scope === 'dtes' && sources.some((s) => !isStormingFile(s.path)) && !analyzed.syntaxOk
            ? 'The .dtes ref check is incomplete because the .dt model could not be parsed. Fix the .dt syntax errors and run dt check again.'
            : undefined;
    const withAdvice = options.advice
        ? { ...base, diagnostics: [...base.diagnostics, ...designLevelAdvice(base.stormings.stormings, options.advice)].sort(compareDiagnostics) }
        : base;
    const analysis = incomplete ? { ...withAdvice, ok: false } : withAdvice;
    const errors = analysis.diagnostics.filter((d) => d.severity === 'error').length;
    const warnings = analysis.diagnostics.filter((d) => d.severity === 'warning').length;
    const infos = analysis.diagnostics.filter((d) => d.severity === 'info').length;
    const noFiles = options.scope === 'dtes' ? `No .dtes files found under ${root} (sources: ${config.sources.join(', ')}).` : noSourcesMessage(config);
    const readings =
        options.explain && options.scope !== 'dtes'
            ? (analysis.model?.elements.flatMap((el) => (el.kind === 'rule' ? [{ id: el.id, label: el.label, reading: ruleReading(el.rule) }] : [])) ?? [])
            : undefined;
    if (report) {
        if (readings) report.rules = readings;
        if (comparison) report.renameTracking = comparison.tracking;
        report.diagnostics = analysis.diagnostics.map(jsonDiagnostic);
        report.summary = { files: analysis.files.length, errors, warnings, ...(infos > 0 && { infos }) };
        if (analysis.files.length === 0) report.error = noFiles;
        else if (incomplete) report.error = incomplete;
        return { ...analysis, declarationDiff: comparison?.declarations, undecidedRuleChanges };
    }
    for (const d of analysis.diagnostics) {
        for (const line of formatDiagnostic(d).split('\n')) (d.severity === 'error' ? io.err : io.out)(line);
    }
    for (const rule of readings ?? []) {
        io.out(`rule ${rule.id}${rule.label ? ` ${JSON.stringify(rule.label)}` : ''}`);
        io.out(`  Reading: ${rule.reading.replaceAll('\n', '\n           ')}`);
    }
    // the gaps an open hotspot keeps open (ADR 0032): not errors, but not to be forgotten
    const gaps = analysis.stormings.stormings.flatMap((s) => openGaps(s).map((g) => `${s.id}/${g.elementId}`));
    if (gaps.length) io.out(`${gaps.length} element(s) incomplete under open hotspots: ${gaps.join(', ')}.`);
    const summary = `${analysis.files.length} file(s) checked: ${errors} error(s), ${warnings} warning(s)${infos ? `, ${infos} info(s)` : ''}.`;
    if (analysis.files.length === 0) io.err(noFiles);
    if (analysis.files.length > 0 || comparison) {
        if (incomplete) io.err(incomplete);
        (errors || incomplete ? io.err : io.out)(summary);
    }
    if (comparison) {
        const { correspondences, ambiguous } = comparison.tracking;
        const japanese = options.lang === 'ja';
        const kindText = (kind: 'rename' | 'move') => (japanese ? (kind === 'move' ? '移動' : '改名') : kind);
        io.out(
            japanese
                ? `改名と移動の追跡: 対応 ${correspondences.length} 件、曖昧 ${ambiguous.length} 件。`
                : `Rename tracking: ${correspondences.length} correspondence(s), ${ambiguous.length} ambiguous declaration(s).`,
        );
        for (const { from, to, declarationKind, kind, basis, confidence } of correspondences) {
            const origin = japanese ? (basis === 'declared' ? '宣言' : '推定') : basis;
            const address = japanese ? `\`${declarationKind} ${from}\` → \`${to}\`` : `${declarationKind} ${from} -> ${to}`;
            io.out(`  ${address} (${kindText(kind)}, ${origin}, ${confidence.toFixed(2)})`);
        }
        for (const { from, declarationKind, candidates } of ambiguous) {
            const address = japanese ? `\`${declarationKind} ${from}\`` : `${declarationKind} ${from}`;
            const names = candidates.map(({ to, kind, confidence }) => `${japanese ? `\`${to}\`` : to} (${kindText(kind)}, ${confidence.toFixed(2)})`);
            io.out(`  ${address}: ${names.join(', ')}`);
        }
    }
    return { ...analysis, changedRules: comparison?.changedRules, undecidedRuleChanges };
}

/** Runs the CLI and returns the process exit code; `deps` are wired by `main.ts` (`cliDeps`). */
export async function runCli(argv: readonly string[], io: CliIO, deps: CliDeps): Promise<number> {
    let exitCode = 0;
    let operationalErrorCode: 3 | undefined;
    /** Set by commands run with `--format json`; printed once at the end, failures included. */
    let report: JsonReport | undefined;
    const fail = (message: string, code: number): void => {
        if (report) report.error = message;
        else io.err(message);
        // A decision review can fail after check has already reported static errors.
        if (exitCode !== 2 || code !== 3) exitCode = code;
    };
    const program = new Command()
        .name('dt')
        .description('Domain Modeling DSL: check, generate TypeScript, and view models live.')
        .option('-r, --root <dir>', 'where to look for domaintrail.jsonc / domaintrail.json (and the workspace root without one)', '.')
        .option(
            '-c, --config <file>',
            'config file (default: domaintrail.jsonc / domaintrail.json in the root or a parent; <name>.local.<ext> beside it is merged in)',
        )
        .exitOverride()
        .configureOutput({ writeOut: (s) => io.out(s.trimEnd()), writeErr: (s) => io.err(s.trimEnd()) })
        .addHelpText(
            'after',
            `
Examples:
  dt init                       inspect this project and propose a DomainTrail layout
  dt check                      validate every .dt and .dtes file below the current directory
  dt -r domain generate ts      check, then write TypeScript (by default into domain/generated/domain)
  dt fmt                        rewrite every .dt and .dtes file in the canonical layout (run it after editing)
  dt migrate domain             rewrite .dt files to the current language (and → &&, entity a == b → a.id == b.id once)
  dt migrate dtes               rewrite .dtes files of earlier versions (v0.1's \`actor\`/\`target\`, a policy's command's \`reads\`) to the current grammar
  dt open                       the Live View with the chat and the AI at http://127.0.0.1:4321 (runs until Ctrl+C)
  dt lsp                        language server over stdio, started by editors and AI agents
  dt mcp                        MCP server over stdio: the project's knowledge for Claude Code (read-only)
  dt knowledge list             search and page through knowledge items (read-only)
  dt knowledge show kn_...      show an item and optionally its history
  dt ask                        prepare the requester sheet for open decisions
  dt show <topic>                inspect the findings and evidence for a decision topic
  dt show Sales.Order           one element resolved (field sets, labels, commands, used by), instead of reading files
  dt export sources             the .dt and .dtes files and the config as <workspace>-sources.zip, to share without git
  dt export svg --storming S -o s.svg   a diagram as the Live View's 書き出し → SVG saves it, without a browser

New to this project, or an AI agent? Run \`dt init --format json\` to inspect its layout and unresolved decisions.
Then run \`dt guide\` for the change loop and topic names. Read one with \`dt guide <topic>\` or use
\`dt guide quick\` for the syntax cheat sheet.`,
        );

    program
        .command('init')
        .description('Assess this project and propose a DomainTrail layout; apply only a new single-package config.')
        .option('--apply', 'create the proposed config only for a new single-package project with no existing model')
        .addOption(formatOption())
        .addHelpText(
            'after',
            `
Runs without prompts. The default is read-only. JSON output includes the evidence, reasons, unresolved decisions,
proposed config and next commands. Existing configurations and source files are never rewritten or moved. Multiple
independent products in one workspace are unsupported; run init from each product root instead. --apply creates only
a new single-package domaintrail.jsonc with no existing model and is safe to repeat. In a monorepo, use the reported
ownership decision and dt guide output-dirs to edit the config after agreement. With -c, init inspects the directory
of that explicit config file as the workspace root; otherwise -r/cwd selects the directory to inspect.

Examples:
  dt init --format json
  dt init --apply`,
        )
        .action(async (opts: { apply?: boolean; format: Format }) => {
            const cfg = await config().catch((error: unknown) => {
                if (opts.format === 'json' && (error instanceof ConfigError || error instanceof CliError)) {
                    io.out(JSON.stringify({ error: error.message }));
                    exitCode = error instanceof ConfigError ? 2 : error.exitCode;
                    return undefined;
                }
                throw error;
            });
            if (!cfg) return;
            // An explicit -c selects the config's own workspace root, even when -r/cwd points elsewhere.
            const root = program.opts().config ? cfg.root : path.resolve(program.opts().root);
            const plan = await initPlan(root, cfg, deps);
            if (opts.apply && plan.status === 'ready') {
                try {
                    await applyInitPlan(plan);
                } catch (error) {
                    if (errorCode(error) !== 'EEXIST') throw error;
                    plan.status = 'needs_decision';
                    plan.reasons.push('domaintrail.jsonc appeared after the plan was computed; init did not overwrite it.');
                    plan.decisions.push('Re-run dt init to inspect the current configuration.');
                    plan.changes = [];
                    plan.next = ['dt init'];
                }
            }
            if (opts.apply && (plan.status === 'needs_decision' || plan.status === 'unsupported')) exitCode = 1;
            io.out(opts.format === 'json' ? JSON.stringify(plan, null, 2) : initPlanText(plan));
        });

    program
        .command('check')
        .description('Validate the workspace and summarize open decisions.')
        .exitOverride(usageErrorWithExitThree)
        .addOption(baseOption())
        .addOption(langOption())
        .option('--json', 'alias for --format json')
        .option('--only-open', 'report only open decisions, with the usual static diagnostics')
        .option('--for-generation', 'also run the model checks required for TypeScript generation')
        .option('--no-knowledge', 'skip checks of the files knowledge store')
        .addOption(new Option('--scope <scope>', 'report diagnostics only for this source scope').choices(['all', 'dtes']).default('all'))
        .addHelpText(
            'after',
            `
Prints \`file:line:col - error CODE: message\` per problem (errors on stderr, warnings on stdout), followed by an
indented \`hint:\` line when there is a suggested fix, then a summary line. With --format json, prints one JSON document
on stdout instead: {"diagnostics": [...], "summary": {...}, "decisions": {...}}, or {"error": "..."} when the check could not run.
Use --base <ref> to review this change. Changed rules reports the same result for every input, one verified
example of a different result, or that the result was not compared. It includes callers of changed functions.
Expression-only edits with proven equal results appear together at the end. JSON includes renameTracking and the
declaration diff with structured comparisons in decisions.review.declarations.
Use dt ask for the requester sheet and dt show <topic> for evidence.
Checks the Event Storming files (.dtes) too, their \`ref\`s against the .dt model; their rules start with S. An info
(on stdout) only informs; the gaps of a storming that open hotspots keep undecided are listed before the summary.
Checks the knowledge items' files (knowledge/kn_*.md) when there are any and the knowledge store is \`files\`; their
rules start with K.
\`--no-knowledge\` skips only knowledge file diagnostics; model, storming and journey checks still run.
\`--for-generation\` adds the generation gate and TypeScript target checks used by \`dt generate ts\`.
Output paths and other project requirements are checked during generation.
\`--scope dtes\` checks only .dtes files, using .dt files to resolve their refs. It omits journey and knowledge
diagnostics (so \`--no-knowledge\` adds nothing), and fails if no .dtes file is found or a broken .dt model prevents
the ref check. Use \`--base\` and \`--for-generation\` with the default scope.
The compact decisions block follows the diagnostics. Use --only-open to list remaining open items by topic
and omit answered and reported items and change detail. With JSON, decisions contains open topic counts,
item IDs and obligation lines, plus persistent items outside the change. Rename tracking and the declaration diff still apply.
Exits 0 when checks pass, 1 for open decisions configured to fail, 2 for static errors, and 3 for configuration,
I/O or usage errors. See \`dt guide decisions\`.

Examples:
  dt check
  dt check --base HEAD --only-open
  dt check --base HEAD --json
  dt check --for-generation
  dt check --no-knowledge
  dt check --scope dtes --format json
  dt check --storming-level design-level --storming OrderToCash --timeline Normal
  dt -r domain check
  dt -c config/domaintrail.jsonc check`,
        )
        .addOption(formatOption())
        .option('--explain', 'show the generated reading of each cross-aggregate rule')
        .addOption(new Option('--storming-level <level>', 'include explicit storming-level exploration advice').choices(['design-level']))
        .option('--storming <id>', 'limit Design Level advice to one storming ID')
        .option('--timeline <id>', 'limit Design Level advice to one timeline ID (use with --storming)')
        .action(
            async (opts: {
                format: Format;
                json?: boolean;
                onlyOpen?: boolean;
                base?: string;
                lang?: DecisionOptions['lang'];
                forGeneration?: boolean;
                explain?: boolean;
                knowledge?: boolean;
                scope: 'all' | 'dtes';
                stormingLevel?: 'design-level';
                storming?: string;
                timeline?: string;
            }) => {
                operationalErrorCode = 3;
                if (opts.json || opts.format === 'json') report = {};
                if (opts.scope === 'dtes' && opts.forGeneration) throw new CliError('--for-generation cannot be combined with --scope dtes.', 3);
                if (opts.scope === 'dtes' && opts.base !== undefined) throw new CliError('--base cannot be combined with --scope dtes.', 3);
                if ((opts.storming || opts.timeline) && !opts.stormingLevel)
                    throw new CliError('--storming and --timeline require --storming-level design-level.', 3);
                if (opts.timeline && !opts.storming) throw new CliError('--timeline requires --storming <id>.', 3);
                const cfg = await config();
                const candidateMessage = configCandidateMessage(cfg, 'check');
                if (candidateMessage) io.err(`Warning: ${candidateMessage}`);
                const sources = await loadCheckSources(cfg, deps);
                if (!sources.length && opts.scope === 'all' && opts.base === undefined) {
                    if (report) {
                        if (opts.explain) report.rules = [];
                        report.diagnostics = [];
                        report.summary = { files: 0, errors: 0, warnings: 0 };
                    }
                    fail(noSourcesMessage(cfg), 3);
                    return;
                }
                // Report current static errors even when the ref is unusable.
                const [base] =
                    opts.base === undefined
                        ? []
                        : await Promise.allSettled([
                              resolveModelRevision(cfg, opts.base).then((ref) => questionBaseline(cfg, ref, program.opts().root, program.opts().config)),
                          ]);
                const detail: Parameters<typeof compareRenames>[3] = report ? 'declarations' : opts.onlyOpen ? 'open' : 'rules';
                const comparison = opts.base !== undefined && base?.status === 'fulfilled' ? { baseline: base.value, ref: opts.base, detail } : undefined;
                const a = await runCheck(cfg, io, deps, report, {
                    sources,
                    comparison,
                    lang: opts.lang,
                    forGeneration: opts.forGeneration,
                    explain: opts.explain,
                    noKnowledge: opts.knowledge === false,
                    scope: opts.scope === 'dtes' ? 'dtes' : undefined,
                    advice: opts.stormingLevel ? { storming: opts.storming, timeline: opts.timeline } : undefined,
                });
                exitCode = a.files.length === 0 ? 3 : a.ok ? 0 : 2;
                if (opts.scope === 'dtes') return;
                const showRules = detail === 'rules';
                if (base?.status === 'rejected') {
                    if (showRules && base.reason instanceof QuestionBaselineError && base.reason.exitCode === 2) {
                        fail(base.reason.message, base.reason.exitCode);
                        for (const line of changedRulesText(undefined, opts.base, opts.lang)) io.out(line);
                        return;
                    }
                    throw base.reason;
                }
                const printRuleChanges = (showJsonHint = true) => {
                    if (showRules && comparison) {
                        for (const line of changedRulesText(a.changedRules, comparison.ref, opts.lang, showJsonHint)) io.out(line);
                    }
                    for (const { id, target, kind } of a.undecidedRuleChanges ?? []) {
                        const name = target.replace(/[:#]/g, '.');
                        if (opts.lang === 'ja') {
                            io.out(
                                kind === 'targetChanged'
                                    ? `保留宣言 ${id} · 対象 ${name} の意味が変わりました。`
                                    : `保留宣言 ${id} · ${name} · ${kind === 'added' ? '追加' : '削除'}`,
                            );
                        } else {
                            io.out(kind === 'targetChanged' ? `Undecided ${id}: the meaning of ${name} changed.` : `Undecided ${id} ${kind} for ${name}.`);
                        }
                    }
                };
                if (a.files.length === 0) {
                    printRuleChanges();
                    if (report && a.declarationDiff) report.decisions = { review: { declarations: a.declarationDiff } };
                    return;
                }
                const result = a.model ? await decisionReport(cfg, a, a.model, opts, comparison?.baseline) : emptyDecisions;
                if (report) {
                    const declarationDiff = a.declarationDiff;
                    report.decisions = opts.onlyOpen
                        ? { ...openDecisionReport(result), ...(declarationDiff && { review: { declarations: declarationDiff } }) }
                        : { ...result, ...(declarationDiff && result.review && { review: { ...result.review, declarations: declarationDiff } }) };
                } else {
                    const lines = decisionSummary(result, !a.ok, opts.lang, opts.onlyOpen);
                    const nextPrefix = opts.lang === 'ja' ? '次の操作:' : 'next:';
                    printRuleChanges(!lines.some((line) => line.startsWith(nextPrefix) && line.includes(' --json`')));
                    const count = a.index.elements.filter(({ $type }) => $type === 'UndecidedDecl').length;
                    if (count) {
                        const next = lines.findIndex((line) => line.startsWith(nextPrefix));
                        lines.splice(next < 0 ? lines.length : next, 0, opts.lang === 'ja' ? `保留宣言: ${count} 件` : `undecided declarations: ${count}`);
                    }
                    for (const line of lines) io.out(line);
                }
                if (exitCode === 0 && result.categories.failing) exitCode = 1;
            },
        );

    program
        .command('verify', { hidden: true })
        .description('Deprecated. Use dt check to run the same static checks.')
        .exitOverride((error) => {
            if (error.exitCode !== 0) error.exitCode = 3;
            throw error;
        })
        .addHelpText(
            'after',
            `
This command will be removed in a later version. Update CI jobs to use dt check and account for the exit codes below.

Outcome                        dt verify   dt check
Success                        0           0
Static error                   1           2
Syntax error (SYNTAX)          3           2
No sources                     1           3
Configuration, I/O or usage    3           3

dt check can also exit 1 for open decisions configured to fail.`,
        )
        .action(async () => {
            io.err('Warning: dt verify is deprecated and will be removed in a later version. dt check runs the same static checks.');
            try {
                const cfg = await config();
                const analysis = await runCheck(cfg, io, deps);
                if (!analysis.ok || analysis.files.length === 0) {
                    exitCode = analysis.diagnostics.some(({ code }) => code === 'SYNTAX') ? 3 : 1;
                    return;
                }
                if (analysis.model) checkRuleContexts(cfg, contextNames(analysis.model));
            } catch (error) {
                if (error instanceof ConfigError || error instanceof CliError || (error instanceof Error && errorCode(error))) {
                    throw new CliError(error.message, 3);
                }
                throw error;
            }
        });

    program
        .command('generate')
        .description('Generate code from a valid model.')
        .exitOverride(usageErrorWithExitThree)
        .argument('<target>', 'generation target (ts)')
        .option('-o, --out <dir>', 'output directory relative to the root (default: generate.ts.out, else generated/domain)')
        .addOption(formatOption())
        .addHelpText(
            'after',
            `
Runs the static and generation checks first and writes nothing if the model has errors (exit 2). Errors in .dtes files are reported but do not
block generation, which reads the .dt files only. Files generated before are replaced, and those
left over from earlier runs (a moved output directory, a removed context) are deleted; other files are never touched.
--out replaces generate.ts.out only: contexts listed in generate.ts.contexts keep their own directories. Like the
directories in the config, it must stay inside the root (exit 3 otherwise) and not lead through a symlink.
A context with generate.ts.contexts.<Context>.module is imported from that module by the code of other directories,
and its contract tests are written into <its out>/tests.
With generate.ts.tests in the config, also writes the contract tests (fast-check arbitraries and a suite per
context, by default into <out>/tests). The tests rule level enables test generation for rule scenarios
even when generate.ts.tests is omitted. See \`dt guide tests\`.
With --format json, prints one JSON document like \`check\`, with the directories written ("written") or why
nothing was written ("error").
Type-check your own code against the output with \`tsc --noEmit\`. Without a lint rule against casts to domain types
(no-unsafe-type-assertion) in an oxlint or ESLint config from the root up, prints a hint ("hints" in JSON); see
\`dt guide lint\`, or set "lintHint": false.

Examples:
  dt generate ts
  dt generate ts --out src/domain/generated

Set \`generate.ts.domain\` to opt in to the generated purity config. \`oxlint.domain.json\` is written to the default
\`generate.ts.out\` and ignores \`--out\`; extend it from your oxlint config and run \`dt generate ts\` before linting.`,
        )
        .action(async (target: string, opts: { out?: string; format: Format }) => {
            operationalErrorCode = 3;
            if (opts.format === 'json') report = {};
            if (target !== 'ts') {
                fail(`Unknown target '${target}'. Supported: ts`, 3);
                return;
            }
            const cfg = await config();
            const candidateMessage = configCandidateMessage(cfg, 'generate ts');
            if (candidateMessage) {
                if (program.getOptionValueSource('root') === 'default') {
                    fail(candidateMessage, 3);
                    return;
                }
                io.err(`Warning: ${candidateMessage}`);
            }
            if (opts.out !== undefined && !staysInside(opts.out)) {
                throw new ConfigError(`--out must stay inside ${cfg.root} (the directory of the config file, else the root): '${opts.out}'`);
            }
            const a = await runCheck(cfg, io, deps, report, { forGeneration: true });
            if (a.files.length === 0) {
                exitCode = 3; // reported by runCheck
                return;
            }
            // a storming is exploration: its errors are reported but never block generation (ADR 0024)
            // nor do the journey file's: generation reads the .dt files only
            const modelErrors = a.diagnostics.some((d) => d.severity === 'error' && !isStormingFile(d.file) && d.file !== JOURNEY_FILE);
            if (modelErrors) {
                fail('Generation skipped because the model has errors.', 2);
                return;
            }
            if (a.documents.length === 0 || !a.model) {
                fail(`Generation skipped: no .dt files found under ${cfg.root} (sources: ${cfg.sources.join(', ')}).`, 3);
                return;
            }
            checkTsContexts(cfg, contextNames(a.model));
            checkRuleContexts(cfg, contextNames(a.model));
            const output = tsOutputs(cfg, a.model, opts.out);
            const { defaultOut, testsOut, dirs, tests } = output;
            if (hasExternalObligations(a.model) && !tests) {
                fail('Generation skipped: external checks require generate.ts.tests so contract tests are emitted.', 3);
                return;
            }
            checkTestsTypes(
                cfg,
                a.model.elements.map((e) => e.id),
            );
            // No output directory may leave the project through a symlink, --out included.
            for (const dir of new Set([defaultOut, ...Object.values(cfg.tsContexts).map((d) => path.resolve(cfg.root, d)), ...(testsOut ? [testsOut] : [])])) {
                const linked = await deps.generatedOutput.symlinkOnPath(cfg.root, dir);
                if (linked) {
                    fail(`Generation skipped: ${linked} is a symlink; an output directory must be a plain directory inside ${cfg.root}.`, 3);
                    return;
                }
            }
            if (cfg.tsDomain?.length) {
                const matchesDomain = sourceMatcher(cfg.tsDomain);
                const generatedDirs = new Set([defaultOut, ...Object.values(dirs).map((dir) => path.resolve(cfg.root, dir))]);
                const generatedPaths = [...generatedDirs].flatMap((dir) => [
                    path.relative(cfg.root, path.join(dir, '_runtime.ts')),
                    path.relative(cfg.root, path.join(dir, 'tests', '_register.ts')),
                ]);
                if (testsOut) generatedPaths.push(path.relative(cfg.root, path.join(testsOut, '_register.ts')));
                if (generatedPaths.some(matchesDomain))
                    io.err('Warning: generate.ts.domain matches generated TypeScript output; keep generated output outside the domain globs or ignore it.');
            }
            const ir = semanticIROf(a);
            if (tests) for (const w of testsWarnings(a.model, ir, tests.types)) io.err(`Warning: ${w}`);
            const files = tsFiles(cfg, a, a.model, output, ir);
            // Every directory written to, those the generator chose included (the contract tests of a context with a
            // `module`, in <its out>/tests), checked the same way before anything is written.
            for (const dir of new Set(files.map((f) => path.dirname(f.file)))) {
                const linked = await deps.generatedOutput.symlinkOnPath(cfg.root, dir);
                if (linked) {
                    fail(`Generation skipped: ${linked} is a symlink; an output directory must be a plain directory inside ${cfg.root}.`, 3);
                    return;
                }
            }
            const foreign = await deps.generatedOutput.foreignFiles(files.map((f) => f.file));
            if (foreign.length) {
                const names = foreign.map((f) => path.relative(process.cwd(), f) || f);
                fail(`Generation skipped: ${names.join(', ')} ${foreign.length > 1 ? 'are' : 'is'} not generated by domaintrail and would be overwritten.`, 3);
                return;
            }
            const outDirs = [...new Set(files.map((f) => path.dirname(f.file)))];
            const { recorded, manifest, previous } = await deps.generatedOutput.replace(cfg.root, files);
            if (!recorded)
                io.err(
                    `Warning: generated files not recorded in ${manifest}, which is not a plain file in a plain directory; they will not be removed automatically.`,
                );
            const written = outDirs.map((d) => path.relative(process.cwd(), d) || '.');
            const hint = cfg.lintHint ? await deps.castLintHint(cfg.root) : undefined;
            const hints = hint ? [hint] : [];
            const exports = previous ? exportChanges(previous, files) : [];
            if (report) {
                report.written = written;
                if (exports.length) report.exports = exports;
                if (hints.length) report.hints = hints;
            } else {
                io.out(`TypeScript written to ${written.join(', ')}`);
                for (const change of exports) io.out(formatExportChange(change));
                for (const h of hints) io.out(`hint: ${h}`);
            }
        });

    program
        .command('mutate')
        .description('Find gaps in model tests (experimental).')
        .exitOverride(usageErrorWithExitThree)
        .option('--only <target>', 'select a context, function, aggregate or command')
        .option('--changed <ref>', 'select functions and commands whose definitions differ from a Git revision')
        .option('--timeout <seconds>', 'limit each test file run, including its baseline', parseMutationTimeout)
        .option('--jobs <n>', 'limit concurrent configured test runs', parseMutationJobs)
        .argument('[test-command...]')
        .addHelpText(
            'after',
            `
Use --only, --changed, or both for their intersection. --changed compares whole declarations with the exact
commit and reports selected commands and removed clauses. It ignores formatting, display labels and descriptions.
--only accepts Context, Context.function, Context.Aggregate and Context.Aggregate.command.
An exact function name takes precedence over an aggregate with the same target.

Run dt generate ts first. In domaintrail.jsonc, set "mutate": { "runner": "bun", "tests": ["test/model/**/*.test.ts"] }
with runner "bun" or "node". Each mutation runs only the files that called its function or evaluated its clause in the baseline.

An explicit test command after -- overrides the configuration and cannot use --jobs. Function mutations require
it to load the generated context module directly through Bun or Node. Requires mutations use its baseline records.

Mutation kinds include && and || operands, ternary and first conditions, first branch swaps, comparison boundary
edits, and Bool-valued enum or union match arms. A comparison boundary edit toggles equality in <, <=, > or >=.
A requires clause mutation replaces its condition with true. Declared checks and literal true clauses are left out.
When no selected test calls a command's generated check, one notice lists how many clauses were skipped.
A hand-written implementation may enforce those rules itself. These notices do not affect the verdict counts.

Verdicts
  killed          The tests failed against the changed model.
  survived        The tests still passed. For requires clauses, the report says whether a selected test
                  violated the clause. If one did, check the assertion on the result.
  no coverage     The baseline never reached the function or never evaluated the clause after calling its check.
  order untested  The tests passed after swapping two first branches. This verdict has no effect on the exit code.
  claimed         The tests passed and the arm has an @equivalentMutation claim to review.
  stale claim     The tests failed despite the claim. Remove the annotation.
  invalid         The changed model failed validation and was skipped.
  timeout         The test command exceeded its time limit.
  error           The runner could not complete or confirm the test run.

Exit codes
  0  No survivors, uncovered mutations, stale claims, timeouts or runner errors, with at least one valid mutation.
     Also when --changed finds no mutations, or every candidate belongs to an unused generated check.
  1  A survivor, uncovered mutation or stale claim, even if a mutation timed out.
  2  Errors in the original model.
  3  Usage, setup, baseline or runner failure, all mutations invalid, or a timeout with no exit-1 verdict.
  130  Interrupted with Ctrl+C.

In practice
  Point mutate.tests at in-memory model tests. Use I/O tests only for changes visible through I/O alone.
  Use --only while editing, --changed with a PR merge base, and --only Context after test changes and before releases.
  Start with no coverage, then surprising survivors on important rules. Check the rule itself too.
  Assert business outcomes at boundaries and vary one condition at a time.
  Give @equivalentMutation a checkable reason, or explain equivalence in the PR where it cannot be annotated.
  Some changes are never tried. Use survivors to find gaps. See dt guide mutate-practice.

Example
  dt mutate --only Review.canProceed
  dt mutate --changed "$(git merge-base origin/main HEAD)"
  dt mutate --only Review.canProceed --timeout 10 -- bun test review.test.ts

See dt guide mutate for details.`,
        )
        .action(async (command: string[], opts: { only?: string; changed?: string; timeout?: number; jobs?: number }) => {
            operationalErrorCode = 3;
            io.err('dt mutate is experimental.');
            const separator = argv.indexOf('--');
            if (
                (command.length > 0 && (separator < 0 || !isDeepStrictEqual(command, argv.slice(separator + 1)))) ||
                (opts.only === undefined && opts.changed === undefined) ||
                (opts.only !== undefined && !/^[^.\s]+(?:\.[^.\s]+){0,2}$/.test(opts.only))
            ) {
                throw new CliError(
                    'Usage: dt mutate [--only <target>] [--changed <ref>] [--timeout <seconds>] [--jobs <n>] [-- <test command…>] (requires --only or --changed)',
                    3,
                );
            }
            if (command.length && opts.jobs !== undefined) {
                throw new CliError('--jobs applies only to configured test files because an explicit command after -- runs sequentially.', 3);
            }
            const cfg = await config();
            const sources = await loadCheckSources(cfg, deps);
            exitCode = await mutate(cfg, sources, opts, command, deps, io);
        });

    program
        .command('fmt')
        .description('Format .dt and .dtes files in place: one canonical layout, keeping every comment.')
        .argument('[files...]', 'files to format, relative to the current directory (default: the sources of the workspace)')
        .option('--base <ref>', 'compare the workspace against a Git revision for stale rename cleanup')
        .option('--remove-stale-renames', 'remove stale comparison clauses (requires --base)')
        .option('--check', 'write nothing; list the files that are not formatted and exit 1 if there are any')
        .addHelpText(
            'after',
            `
Rewrites each file in the layout described in \`dt guide fmt\`: 2-space indentation, one member per line,
a command's clauses on lines of their own unless it is short, and \`[0..1]\` written as \`?\`. Only whitespace and
these spellings change during ordinary formatting. Explicit cleanup with --base <ref> --remove-stale-renames
also removes comparison clauses found to be stale against that ref, retaining persistent event clauses.
.dtes files get their own layout: 2-space indentation, one element, clause or timeline step per line, an element
without clauses on one line.
A file with syntax errors is reported like \`dt check\` does and left untouched (exit 1).
Prints the files it changed (with --check, those it would change), then a summary. Exits 0 when every file is
formatted (or, without --check, was formatted), 1 on syntax errors, with --check on a file to change, or when no
.dt or .dtes file is found, 2 on an invalid config.

Examples:
  dt fmt
  dt fmt --check
  dt fmt --base HEAD --remove-stale-renames
  dt fmt sales/order.dt
  dt fmt stormings/checkout.dtes
  dt -r domain fmt`,
        )
        .action(async (files: string[], opts: { check?: boolean; base?: string; removeStaleRenames?: boolean }) => {
            if (opts.removeStaleRenames && opts.base === undefined) throw new CliError('--remove-stale-renames requires --base.');
            if (opts.base !== undefined && !opts.removeStaleRenames) throw new CliError('--base requires --remove-stale-renames for dt fmt.');
            const cfg = !files.length || opts.removeStaleRenames ? await config() : undefined;
            let entries: { path: string; file: string }[];
            if (files.length) entries = files.map((f) => ({ path: f, file: path.resolve(f) }));
            else {
                if (!cfg) throw new CliError('Workspace configuration is unavailable.');
                entries = (await deps.findDomainFiles(cfg.root, cfg.sources, cfg.respectGitignore)).map((f) => ({ path: f, file: path.join(cfg.root, f) }));
                if (!entries.length) throw new CliError(noSourcesMessage(cfg));
            }
            const snapshot = new Map<string, string>();
            const stale = new Map<string, NonNullable<ReturnType<typeof compareRenames>>['stale']>();
            if (cfg && opts.base !== undefined) {
                const revision = await resolveModelRevision(cfg, opts.base);
                const [before, current] = await Promise.all([readRevisionSources(cfg, revision), loadCheckSources(cfg, deps)]);
                for (const source of current) snapshot.set(path.join(cfg.root, source.path), source.text);
                const [baseModel, candidateModel] = await Promise.all([
                    analyzeDomain(before.filter(isModelSource)),
                    analyzeDomain(current.filter(isModelSource)),
                ]);
                if (!baseModel.syntaxOk) throw new CliError(`The model at '${opts.base}' has syntax errors and cannot be compared.`);
                if (!candidateModel.syntaxOk) {
                    for (const diagnostic of candidateModel.diagnostics.filter(({ code }) => code === 'SYNTAX'))
                        for (const line of formatDiagnostic(diagnostic).split('\n')) io.err(line);
                    throw new CliError('Stale rename cleanup requires the workspace .dt model to parse.');
                }
                const comparison = compareRenames(baseModel, candidateModel, opts.base)!;
                for (const edit of comparison.stale) {
                    const file = path.join(cfg.root, edit.at.file);
                    const edits = stale.get(file) ?? [];
                    edits.push(edit);
                    stale.set(file, edits);
                }
            }
            const sources = await Promise.all(entries.map(async (e) => ({ path: e.path, text: snapshot.get(e.file) ?? (await readFile(e.file, 'utf8')) })));
            const syntax = (await analyze(sources)).diagnostics.filter((d) => d.code === 'SYNTAX');
            for (const d of syntax) for (const line of formatDiagnostic(d).split('\n')) io.err(line);
            const broken = new Set(syntax.map((d) => d.file));
            let changed = 0;
            for (const [i, source] of sources.entries()) {
                if (broken.has(source.path)) continue;
                let text = source.text;
                const edits = stale.get(entries[i].file) ?? [];
                for (const { offset, end, text: replacement } of edits.sort((a, b) => b.offset - a.offset))
                    text = text.slice(0, offset) + replacement + text.slice(end);
                const formatted = isStormingFile(source.path) ? formatStorming(text) : formatDomain(text);
                if (formatted === source.text) continue;
                changed++;
                io.out(source.path);
                if (!opts.check) await writeFile(entries[i].file, formatted);
            }
            const skipped = broken.size ? `, ${broken.size} not formatted because of syntax errors` : '';
            const summary = opts.check
                ? `${sources.length} file(s) checked: ${changed} not formatted${skipped}.${changed ? ' Run `dt fmt` to format them.' : ''}`
                : `${sources.length} file(s): ${changed} formatted${skipped}.`;
            (broken.size || (opts.check && changed) ? io.err : io.out)(summary);
            exitCode = broken.size || (opts.check && changed) ? 1 : 0;
        });

    const migrating = program.command('migrate').description('Rewrite source files written for an earlier version of a DSL to the current one.');
    migrating
        .command('dtes')
        .description(
            'Rewrite .dtes files of earlier versions in place: `actor X` → `by X`, `target X` → `handledBy X` in a command (v0.1); the `reads` of a command a policy issues into that policy (0.8).',
        )
        .argument('[files...]', 'files to migrate, relative to the current directory (default: the .dtes sources of the workspace)')
        .option('--dry-run', 'write nothing; list what would be rewritten and what is left')
        .addHelpText(
            'after',
            `
ADR 0032 made the relations of a command Event Storming's grammar: who issues it is \`by\` (was \`actor\`), who
handles it is \`handledBy\` (was \`target\`, now an aggregate or an external system). This rewrites those two keywords
in commands. Since §9, \`reads\` is on the row of whoever decides: the \`reads\` of a command a policy issues (without
\`by\`) moves into that policy, after its \`on\`, with its comments. Nothing else changes, comments and layout
included, and a second run changes nothing. It lists, without rewriting them, \`actor\` and \`target\` in other kinds
of elements; the \`reads\` of a command several policies issue (which of them looks at it is a decision); a policy
that issues several commands (to split by hand, S031); and files that do not parse (an ID that is now a keyword:
\`by\`, \`handledBy\`, \`from\`). Then it lists the errors \`dt check\` reports on the migrated files: those are
decisions (a command without \`handledBy\`, an unused aggregate, …), to make or to mark with a hotspot, never to guess.
Exits 0 when everything was rewritten (errors may remain), 1 when something is left or no .dtes file is found, 2 on an
invalid config.

Examples:
  dt migrate dtes
  dt migrate dtes --dry-run
  dt migrate dtes stormings/checkout.dtes
  dt -r domain migrate dtes`,
        )
        .action(async (files: string[], opts: { dryRun?: boolean }) => {
            const cfg = await config();
            const all = (await deps.findDomainFiles(cfg.root, cfg.sources, cfg.respectGitignore)).map((f) => ({ path: f, file: path.join(cfg.root, f) }));
            const entries = files.length
                ? files.map((f) => ({ path: path.relative(cfg.root, path.resolve(f)), file: path.resolve(f) }))
                : all.filter((e) => isStormingFile(e.path));
            if (!entries.length) throw new CliError(noSourcesMessage(cfg));
            const chosen = new Set(entries.map((e) => e.file));
            let rewritten = 0;
            let moved = 0;
            let left = 0;
            let changed = 0;
            const migrated = new Map<string, string>();
            for (const e of entries) {
                const m = migrateStorming(await readFile(e.file, 'utf8'));
                for (const r of m.rewrites)
                    io.out(`${e.path}:${r.line}:${r.column} - ${r.from} ${r.targets.join(', ')} → ${r.to} ${r.targets.join(', ')} (command ${r.element})`);
                for (const r of m.moves) io.out(`${e.path}:${r.line}:${r.column} - reads ${r.targets.join(', ')}: command ${r.command} → policy ${r.policy}`);
                for (const l of m.left) io.err(`${e.path}:${l.line}:${l.column} - not rewritten: ${l.message}`);
                rewritten += m.rewrites.length;
                moved += m.moves.length;
                left += m.left.length;
                if (!m.rewrites.length && !m.moves.length) continue;
                changed++;
                migrated.set(e.file, m.text);
                if (!opts.dryRun) await writeFile(e.file, m.text);
            }
            io.out(
                `${entries.length} file(s): ${rewritten} keyword(s) ${opts.dryRun ? 'to rewrite' : 'rewritten'} and ${moved} \`reads\` ${opts.dryRun ? 'to move' : 'moved'} in ${changed} file(s), ${left} left.`,
            );
            // what the current rules say of the migrated files, read with the rest of the workspace
            const sources = await Promise.all(
                [...new Set([...all.map((e) => e.file), ...chosen])].map(async (file) => ({
                    path: path.relative(cfg.root, file),
                    text: migrated.get(file) ?? (await readFile(file, 'utf8')),
                })),
            );
            const remaining = (await analyze(sources)).diagnostics.filter(
                (d) => d.severity === 'error' && isStormingFile(d.file) && chosen.has(path.join(cfg.root, d.file)),
            );
            if (remaining.length) {
                const byCode = new Map<string, number>();
                for (const d of remaining) byCode.set(d.code, (byCode.get(d.code) ?? 0) + 1);
                io.err(
                    `${remaining.length} error(s) remain for \`dt check\` to show (${[...byCode].map(([c, n]) => `${c} ×${n}`).join(', ')}): decide them, or mark what is not decided with a hotspot \`on\` the element (\`dt guide dtes-quick\`).`,
                );
            }
            exitCode = left ? 1 : 0;
        });

    migrating
        .command('domain')
        .description(
            'Rewrite .dt files to the current DomainTrail language in place, keeping what they mean: the TS-like syntax, and each versioned step once.',
        )
        .argument('[files...]', 'files to migrate, relative to the current directory (default: the .dt sources of the workspace)')
        .option('--dry-run', 'write nothing; list what would be rewritten')
        .addHelpText(
            'after',
            `
The expression syntax of DomainTrail is moving to a TS-like one (docs/plans/formal-verification/language-revision.md).
This rewrites the constructs that have a new spelling with the same meaning, and nothing else: comments and layout
stay, parentheses are added only where the meaning needs them (\`p implies q\` becomes \`!(p) || q\`), and a second
run changes nothing. It also completes \`changes\` with the fields an outcome makes exist.

Steps that change what a model means are versioned: the workspace records its language version (\`"language"\` in
domaintrail.jsonc; none: 0, the oldest, and \`dt init\` writes the current one). A run does the steps newer than it,
once, and records the version reached (not with --dry-run or files given, nor while a file does not parse):
  1  owned entities compare by all their fields (ADR 0042): each comparison of owned entities is rewritten to the
     \`id\` it compared, \`a == b\` → \`a.id == b.id\`, \`xs.unique()\` → \`xs.unique(x => x.id)\`, and
     \`xs.includes(e)\` → \`xs.some(x => x.id == e.id)\`. Later runs leave \`a == b\` as written.
A file that does not parse is listed and left as it is; so is a comparison it cannot rewrite, to rewrite by hand.
Exits 0 when every file was migrated, 1 when a file does not parse, a comparison is left to rewrite by hand or no .dt
file is found, 2 on an invalid config.

Examples:
  dt migrate domain
  dt migrate domain --dry-run
  dt migrate domain sales/order.dt`,
        )
        .action(async (files: string[], opts: { dryRun?: boolean }) => {
            const cfg = await config();
            const all = (await deps.findDomainFiles(cfg.root, cfg.sources, cfg.respectGitignore)).map((f) => ({ path: f, file: path.join(cfg.root, f) }));
            const entries = files.length
                ? files.map((f) => ({ path: path.relative(cfg.root, path.resolve(f)), file: path.resolve(f) }))
                : all.filter((e) => !isStormingFile(e.path));
            if (!entries.length) throw new CliError(noSourcesMessage(cfg));
            let rewritten = 0;
            let unparsed = 0;
            let left = 0;
            /** The texts as read, and as migrated so far, by absolute path: written once, at the end. */
            const original = new Map<string, string>();
            const migrated = new Map<string, string>();
            const dtFiles = [...new Set([...all.filter((e) => !isStormingFile(e.path)).map((e) => e.file), ...entries.map((e) => e.file)])];
            for (const file of dtFiles) original.set(file, await readFile(file, 'utf8'));
            const textOf = (file: string): string => migrated.get(file) ?? original.get(file)!;
            for (const e of entries) {
                const m = migrateDomain(textOf(e.file));
                if (!m.parsed) {
                    unparsed++;
                    io.err(`${e.path} - not migrated: it does not parse (\`dt check\` shows why)`);
                    continue;
                }
                for (const r of m.rewrites) io.out(`${e.path}:${r.line} - ${r.from} → ${r.to}`);
                rewritten += m.rewrites.length;
                migrated.set(e.file, m.text);
            }
            const sources = (): { path: string; text: string }[] => dtFiles.map((file) => ({ path: path.relative(cfg.root, file), text: textOf(file) }));
            const chosen = new Set(entries.map((e) => e.path));
            // design D: every outcome lists the non-optional fields it makes exist, read with the rest of the workspace
            let listed = 0;
            for (const done of completeChanges(await analyzeDomain(sources()))) {
                if (!chosen.has(done.path)) continue;
                for (const a of done.added) io.out(`${done.path}:${a.line} - outcome ${a.outcome}: changes ${a.changes}`);
                listed += done.added.length;
                migrated.set(path.join(cfg.root, done.path), done.text);
            }
            // the versioned steps (DOMAIN_LANGUAGE), each once: those newer than the version the workspace records
            const from = cfg.language ?? 0;
            let analyzed = true;
            if (from < 1) {
                // 1, ADR 0042: owned entities compare by all their fields; the comparisons written for `id` say so
                const analysis = await analyzeDomain(sources());
                analyzed = analysis.syntaxOk;
                for (const done of migrateEntityComparisons(analysis)) {
                    if (!chosen.has(done.path)) continue;
                    for (const r of done.rewrites) io.out(`${done.path}:${r.line} - ${r.from} → ${r.to}`);
                    for (const r of done.skipped)
                        io.err(
                            `${done.path}:${r.line} - not rewritten: ${r.from} over owned entities now compares them by all their fields; write ${r.to} by hand where the id was meant`,
                        );
                    rewritten += done.rewrites.length;
                    left += done.skipped.length;
                    migrated.set(path.join(cfg.root, done.path), done.text);
                }
            }
            const changed = [...migrated].filter(([file, text]) => text !== original.get(file));
            if (!opts.dryRun) for (const [file, text] of changed) await writeFile(file, text);
            io.out(
                `${entries.length} file(s): ${rewritten} construct(s) ${opts.dryRun ? 'to rewrite' : 'rewritten'}, ${listed} outcome(s) ${opts.dryRun ? 'to complete' : 'completed'} in 'changes', in ${changed.length} file(s), ${unparsed} not parsed.`,
            );
            if (listed) io.out("A bare 'changes f' leaves the field's value open: write 'changes f = …' where the model decides it.");
            if (from < DOMAIN_LANGUAGE) {
                // recorded for the whole workspace only, once every file was read: a later run skips the steps done
                const configFile = cfg.file ?? path.join(cfg.root, 'domaintrail.jsonc');
                const name = path.relative(cfg.root, configFile);
                if (files.length || unparsed || !analyzed)
                    io.err(
                        `Language version not recorded (${from}, current ${DOMAIN_LANGUAGE}): ${files.length ? 'run `dt migrate domain` without files to migrate the whole workspace' : 'fix the files that do not parse and run `dt migrate domain` again'}.`,
                    );
                else if (opts.dryRun) io.out(`Language version ${from} → ${DOMAIN_LANGUAGE}, to record in ${name}.`);
                else {
                    const text = cfg.file ? await readFile(cfg.file, 'utf8') : '{}\n';
                    await writeFile(configFile, withLanguage(text, DOMAIN_LANGUAGE));
                    io.out(`Language version ${from} → ${DOMAIN_LANGUAGE}, recorded in ${name}: a later run does not repeat these steps.`);
                }
            }
            exitCode = unparsed || left ? 1 : 0;
        });

    const exporting = program.command('export').description('Export the model: its sources as one ZIP archive, or a diagram as an SVG file.');
    exporting
        .command('sources')
        .description('Write the .dt and .dtes files and the config file as one ZIP archive, folders kept.')
        .option('-o, --out <file>', 'the archive to write, `-` for stdout (default: <workspace>-sources.zip in the current directory)')
        .addHelpText(
            'after',
            `
Archives the files \`dt check\` analyzes (only .dt and .dtes files) and the config file (domaintrail.jsonc / .json),
below one folder named after the workspace (the root's directory): \`shop/sales/order.dt\`. Never the local override
(domaintrail.local.jsonc), .domaintrail or .git, generated output, symlinks, or, in a git repository, files git ignores.
Unzip it anywhere and run \`dt check\` in the folder: no git needed. An existing file is replaced.
Exits 0 when written, 1 when the workspace has no .dt or .dtes file, 2 on an invalid config.

Examples:
  dt export sources                     writes shop-sources.zip
  dt export sources -o /tmp/model.zip
  dt export sources -o - > model.zip
  dt -r domain export sources`,
        )
        .action(async (opts: { out?: string }) => {
            const cfg = await config();
            const archive = await deps.exportSources(workspaceOf(cfg));
            if (!archive.sources) throw new CliError(noSourcesMessage(cfg));
            const summary = (where: string): string => `${archive.files.length} file(s) written to ${where}`;
            if (opts.out === '-') {
                if (!io.bytes) throw new CliError('Cannot write the archive to stdout here.');
                await io.bytes(archive.zip);
                io.err(summary('stdout'));
                return;
            }
            const file = path.resolve(opts.out ?? `${archive.name}-sources.zip`);
            await writeFile(file, archive.zip);
            const rel = path.relative(process.cwd(), file);
            io.out(summary(rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file));
        });

    exporting
        .command('svg')
        .description('Draw a diagram of the Live View as an SVG file, as its 書き出し → SVG saves it, without a browser.')
        .option('--storming <id>', 'an Event Storming: the storming to draw (its ID)')
        .option('--timeline <id>', 'with --storming: one main flow, in the layout of every flow (default: every flow)')
        .option('--level <level>', 'with --storming: big-picture (default) or design; with --model: detail (default), overview or aggregates')
        .addOption(
            new Option('--exceptions <exceptions>', "with --storming: include its exceptions' layer (default) or exclude it").choices([
                'include',
                'exclude',
                // their earlier names
                'show',
                'hide',
            ]),
        )
        .addOption(
            new Option('--resolved-hotspots <resolvedHotspots>', 'with --storming: draw its resolved hotspots (default) or not, in any view').choices([
                'show',
                'hide',
            ]),
        )
        .option('--model', 'the domain model: its Structure View or Context Map')
        .addOption(new Option('--view <view>', 'with --model: the Structure View (default) or the Context Map').choices(['structure', 'map']))
        .option('--context <names...>', 'with --model: the bounded contexts to focus the Structure View on, their dependencies as stubs')
        .option('--all', 'with --model --view map: also the shared and external contexts')
        .option('--heading', 'the line saying what the diagram is above it (workspace › world › view · conditions)')
        .option('--legend', "the view's legend under the diagram")
        .addOption(new Option('--theme <theme>', 'the colours').choices(['light', 'dark']).default('light'))
        .addOption(new Option('--lang <lang>', 'the language of the badges, the heading and the legend').choices(['ja', 'en']).default('ja'))
        .addOption(new Option('--names <names>', 'names shown as their labels, their names, or both').choices(['label', 'name', 'both']).default('label'))
        .requiredOption('-o, --out <file>', 'the SVG file to write, `-` for stdout')
        .addHelpText(
            'after',
            `
Draws the diagram the Live View shows with the same choices, as the portable SVG its 書き出し → SVG saves (plain shapes
and text, no external resources): the same input always gives the same bytes, with no time and no random IDs in it.
Every view is laid out from scratch (never from the layouts the Live View saved), and nothing is marked as changed;
the diagnostics' marks are drawn as on the screen. The text is laid out with a table of the Live View's fonts (Hiragino
Sans and SF Mono, as Chrome on macOS measures them), and the SVG names the page's font stacks without embedding a font.
The light theme is on white, as the Live View exports it; the dark one on the dark canvas's background.
An unknown storming, main flow or context is named with the choices. An existing file is replaced.
Exits 0 when written, 1 when the workspace has no such diagram (or no .dt or .dtes file), 2 on options that do not go
together or an invalid config.

Examples:
  dt export svg --storming OrderToCash -o order-to-cash.svg
  dt export svg --storming OrderToCash --timeline PaymentRetry --level design --legend -o retry.svg
  dt export svg --storming OrderToCash --exceptions exclude --theme dark --lang en --heading -o dark.svg
  dt export svg --storming OrderToCash --level design --resolved-hotspots hide -o open-questions.svg
  dt export svg --model --view map --all --heading -o map.svg
  dt export svg --model --context Sales Billing --level aggregates -o - > sales.svg`,
        )
        .action(async (opts: SvgCommandOptions) => {
            const svg = await drawSvg(opts);
            const bytes = new TextEncoder().encode(svg);
            if (opts.out === '-') {
                if (io.bytes) await io.bytes(bytes);
                else io.out(svg);
                return;
            }
            const file = path.resolve(opts.out);
            await writeFile(file, bytes);
            const rel = path.relative(process.cwd(), file);
            io.out(`written to ${rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : file}`);
        });

    /** The diagram `options` name, drawn from the workspace (the options checked before it is read). */
    const drawSvg = async (options: SvgExportOptions): Promise<string> => {
        try {
            checkSvgOptions(options);
            const cfg = await config();
            const workspace = workspaceOf(cfg);
            if ((await deps.findDomainFiles(cfg.root, cfg.sources, cfg.respectGitignore)).length === 0) throw new CliError(noSourcesMessage(cfg));
            const views = await deps.diagramViews(workspace);
            try {
                return await exportSvg(views, path.basename(cfg.root), options);
            } finally {
                views.dispose();
            }
        } catch (e) {
            if (e instanceof SvgExportError) throw new CliError(e.message, e.exitCode);
            throw e;
        }
    };

    const serveOptions = (command: Command, section: 'open' | 'collab', hostHelp: string): Command =>
        command
            .option('-p, --port <port>', `port to listen on (default: ${section}.port, else 4321)`, parsePort)
            .option('--host <host>', hostHelp)
            .option('--base <ref>', 'compare the model with this git revision (e.g. main, HEAD~3) instead of the previous save')
            .addOption(new Option('--agent <agent>', 'the agent to start in this process (an error if it cannot start)').choices(['claude', 'codex']))
            .option('--no-agent', 'do not start the agent in this process (start one later with `dt agent`)')
            .option('--yes', 'approve changed security-relevant settings without asking (for scripts; they are printed)');

    const open = serveOptions(
        program
            .command('open')
            .description('Open the Live View with the chat for you alone, the AI included (runs until Ctrl+C).')
            .addHelpText(
                'after',
                `
Serves the Live View and a chat for one person on loopback. It prints a one-time link: opened within 60 minutes, it
signs that browser in as you, the facilitator (a cookie; no join form); nothing else is let in (\`dt open link\` prints
another link while it runs). Every message you send goes to the AI, which answers questions and applies change requests. It re-checks on
every save and pushes updates to the browser. The chat, the runs and the revisions are kept across restarts, outside
the workspace (~/.local/state/domaintrail/<workspace>/; \`dt session prune\` removes those of workspaces that are
gone). Claude Code starts in this process when \`claude\` is usable; \`--agent codex\` selects the installed Codex CLI.
If the default Claude Code is unavailable, the server starts without an agent and says why (\`dt agent\` connects one
later). Refused while the workspace has an open collab session
(\`dt collab\` resumes it). With --host on a non-loopback address, the Live View is served read-only: no chat, no agent.
Use \`dt check\` for a one-shot result (e.g. from scripts or AI agents).

Examples:
  dt open
  dt open --port 8080
  dt open --agent codex        use the installed Codex CLI for runs and answers
  dt open --base main           mark what changed since main (the base can be switched in the page)
  dt open --no-agent            the chat without the AI in this process (dt agent elsewhere)
  dt open link                  another sign-in link, for another browser or after the first expired
  dt -r examples/shop open`,
            ),
        'open',
        'host to bind (default: open.host, else 127.0.0.1; a non-loopback address serves the Live View read-only)',
    ).action(async (opts: ServeOptions) => {
        const cfg = await config();
        const approval = await approve(cfg, opts.yes);
        const { UnknownRevisionError } = await import('@domaintrail/visualization');
        const port = opts.port ?? cfg.open.port;
        const host = opts.host ?? cfg.open.host;
        const base = (e: unknown): never => {
            if (e instanceof UnknownRevisionError) throw new CliError(`${e.message}: pass a branch, tag or commit to --base.`);
            if (errorCode(e) === 'EADDRINUSE') throw new CliError(`Port ${port} on ${host} is already in use; pick another with --port.`);
            throw e;
        };
        if (!isLoopback(host)) {
            // what remains of `dt view`: the Live View alone, read-only, for others to look at
            if (opts.agent) throw new CliError(`No agent with a read-only Live View: ${host} is not a loopback address.`);
            const server = await deps.startViewServer({ ...workspaceOf(cfg), port, host, base: opts.base, log: io.out }).catch(base);
            await printConfig(cfg, []);
            io.out(`Live View (read-only: ${host} is not a loopback address; the chat and the agent are on loopback only): ${server.url}`);
            await new Promise<void>(() => {}); // run until interrupted
            return;
        }
        const server = await deps
            .startSessionServer({
                ...workspaceOf(cfg),
                base: opts.base,
                mode: 'Solo',
                session: openSettings(cfg, port, host),
                knowledge: { config: cfg, approval },
                log: io.out,
            })
            .catch((e: unknown) => {
                if (e instanceof SessionError) throw new CliError(e.message);
                return base(e);
            });
        await printConfig(cfg);
        // the printed link is the only step: opened once, it signs this browser in (a cookie) as the one person
        io.out(`Live View: ${server.facilitatorLink ?? server.url}`);
        io.out(`  (a link for you only: opened once within 60 minutes, it signs that browser in; then ${server.url}; \`dt open link\` prints another)`);
        io.out(`Session: ${server.session} (${server.opened}, solo)`);
        await serveWithAgent(cfg, opts, server, approval);
    });

    const collab = serveOptions(
        program
            .command('collab')
            .option('--tunnel', 'serve the session on the internet through a Cloudflare quick tunnel (cloudflared, no account): identity link')
            .description('Start the collaboration session: the Live View, the chat and the AI for several people (runs until Ctrl+C or the session closes).')
            .addHelpText(
                'after',
                `
Serves the Live View and the workspace's collaboration session: participants sign in (identity mode
collab.identity: dev, a name picked in the browser on loopback; access, Cloudflare Access), send messages about
elements of the model, and address the AI with @AI; the facilitator decides what changes. One session per workspace:
an open session is resumed, and a \`dt open\` session is continued with you as its facilitator. Prints a one-time
facilitator link: open it in your browser to become the facilitator (\`dt collab link\` prints another). With
--tunnel, \`cloudflared\` gives the session a temporary public https://….trycloudflare.com address and the identity
mode is link: people join through the invite link printed (and the page's 招待), and you let each one in from the
page (docs/session-link.md); cloudflared stops with the session. The agent
(Claude Code) starts in this process when \`claude\` is usable; otherwise the server starts without it and says why.
The agent API listens on 127.0.0.1 only; its credential is in memory, never on disk (\`dt collab agent-link\` pairs
another agent).

Examples:
  dt collab
  dt collab --port 8080
  dt collab --no-agent          the agent on another machine or terminal (dt agent)
  dt collab --tunnel            on the internet: an invite link and your approval of each person
  dt collab link                another facilitator link
  dt -r examples/shop collab`,
            ),
        'collab',
        'host to bind (default: collab.host, else 127.0.0.1; the dev identity mode allows loopback only)',
    ).action(async (opts: ServeOptions & { tunnel?: boolean }) => {
        const cfg = await config();
        if (opts.tunnel && cfg.collab.identity === 'access')
            throw new CliError(
                '--tunnel starts a quick tunnel for the link identity mode; with identity "access", run your own named tunnel (docs/session-access.md).',
            );
        const approval = await approve(cfg, opts.yes, { tunnel: opts.tunnel ?? false });
        const { UnknownRevisionError } = await import('@domaintrail/visualization');
        let settings = sessionSettings(cfg, cfg.collab, opts);
        let tunnel: StartedTunnel | undefined;
        if (opts.tunnel) {
            if (!isLoopback(settings.host))
                throw new CliError(`--tunnel serves loopback only (cloudflared connects there); ${settings.host} is not a loopback address.`);
            settings = { ...settings, identity: 'link' };
        }
        // the tunnel starts once the server holds the port: nothing else can take it in between
        const startTunnel = async (port: number): Promise<string> => {
            tunnel = await deps.startTunnel({ port, log: io.out });
            io.out(`Tunnel: ${tunnel.url} (a Cloudflare quick tunnel: public, temporary, gone when the session ends)`);
            return tunnel.url;
        };
        const server = await deps
            .startSessionServer({
                ...workspaceOf(cfg),
                base: opts.base,
                mode: 'Collab',
                session: settings,
                knowledge: { config: cfg, approval },
                ...(opts.tunnel && { quickTunnel: true, publicUrlAfterListen: startTunnel }),
                log: io.out,
            })
            .catch(async (e: unknown) => {
                await tunnel?.stop();
                if (e instanceof TunnelError) throw new CliError(e.message);
                if (e instanceof SessionError) throw new CliError(e.message);
                if (e instanceof UnknownRevisionError) throw new CliError(`${e.message}: pass a branch, tag or commit to --base.`);
                if (errorCode(e) === 'EADDRINUSE')
                    throw new CliError(`Port ${settings.port} on ${settings.host} (or the agent port) is already in use; pick another with --port.`);
                throw e;
            });
        // cloudflared ending by itself ends nothing else: the session goes on, on this machine
        void tunnel?.exited.then(() => io.out('Tunnel: cloudflared stopped.'));
        await printConfig(cfg);
        const opened = server.opened === 'collaborated' ? 'continued from dt open' : server.opened;
        io.out(`Session: ${server.session} (${opened}, identity ${settings.identity})`);
        io.out(`Live View: ${server.publicUrl ? `${server.publicUrl}/ (on this machine: ${server.url})` : server.url}`);
        if (server.facilitatorLink) io.out(`Facilitator link (single use, expires in 10 minutes): ${server.facilitatorLink}`);
        if (server.issueInvite) {
            // `link`: the invite to share; each person who opens it asks to join, and you let them in from the page
            const invite = await server.issueInvite();
            io.out(`Invite link (anyone with it can ask to join; expires in 60 minutes; the page's 招待 makes another): ${invite.link}`);
        }
        io.out(`Agent API: ${server.agentUrl} (another agent pairs with a code: dt collab agent-link)`);
        try {
            await serveWithAgent(cfg, opts, server, approval);
        } finally {
            await tunnel?.stop();
        }
    });
    collab
        .command('link')
        .description('Print another one-time facilitator link for the collaboration session running on the workspace.')
        .addHelpText(
            'after',
            `
The link makes whoever opens it while signed in the facilitator (the previous facilitator loses the role). It works
once, for 10 minutes.

Examples:
  dt collab link
  dt -r examples/shop collab link`,
        )
        .action(async () => {
            const cfg = await config();
            const { link } = await deps.issueFacilitatorLink(cfg.root).catch((e: unknown) => {
                if (e instanceof SessionError) throw new CliError(e.message);
                throw e;
            });
            io.out(`Facilitator link (single use, expires in 10 minutes): ${link}`);
        });

    collab
        .command('invite')
        .description('Print a new invite link for the link-mode collaboration session running on the workspace (the previous one stops working).')
        .option('--stop', 'stop the invite link instead: nobody can ask to join with it any more')
        .addHelpText(
            'after',
            `
In the link identity mode (\`dt collab --tunnel\`, or collab.identity "link"), people join through an invite link:
whoever opens it gives a name and waits until the facilitator lets them in (or not) from the page. The link works for
60 minutes, any number of times; a new one stops the previous one, and the requests made through it expire.

Examples:
  dt collab invite
  dt collab invite --stop`,
        )
        .action(async (opts: { stop?: boolean }) => {
            const cfg = await config();
            const invite = await deps.issueInvite(cfg.root, opts.stop ?? false).catch((e: unknown) => {
                if (e instanceof SessionError) throw new CliError(e.message);
                throw e;
            });
            if ('stopped' in invite) io.out(invite.stopped ? 'Invite link stopped.' : 'No invite link was live.');
            else io.out(`Invite link (anyone with it can ask to join; expires in 60 minutes): ${invite.link}`);
        });

    open.command('link')
        .description('Print another one-time sign-in link for the `dt open` server running on the workspace.')
        .addHelpText(
            'after',
            `
The link signs the browser that opens it in as you, as the link \`dt open\` printed does: it works once, for 60
minutes, and every link dies with the server. For another browser, or when the first link expired, without restarting
\`dt open\`. A \`dt collab\` server is refused: \`dt collab link\` prints its facilitator link.

Examples:
  dt open link
  dt -r examples/shop open link`,
        )
        .action(async () => {
            const cfg = await config();
            const { link } = await deps.issueOpenLink(cfg.root).catch((e: unknown) => {
                if (e instanceof SessionError) throw new CliError(e.message);
                throw e;
            });
            io.out(`Sign-in link (single use, expires in 60 minutes): ${link}`);
        });

    // a one-time code for a standalone `dt agent` (the credential itself is never written to disk)
    for (const [parent, name] of [
        [open, 'open'],
        [collab, 'collab'],
    ] as const) {
        parent
            .command('agent-link')
            .description(
                `Print a one-time code that pairs a standalone \`dt agent\` with the ${name === 'open' ? '`dt open`' : 'collaboration'} server running on the workspace.`,
            )
            .addHelpText(
                'after',
                `
\`dt agent --code <code>\` exchanges the code for the agent API's credential, which it keeps in memory: the credential
is never written to disk. The code works once, for 10 minutes, and dies with the server.

Examples:
  dt ${name} agent-link
  dt agent --code <code>`,
            )
            .action(async () => {
                const cfg = await config();
                const { code, agentUrl } = await deps.issueAgentLink(cfg.root).catch((e: unknown) => {
                    if (e instanceof SessionError) throw new CliError(e.message);
                    throw e;
                });
                io.out(`Agent code (single use, expires in 10 minutes): ${code}`);
                io.out(`Agent API: ${agentUrl}`);
                io.out(`Run: dt agent --code ${code}`);
            });
    }

    program
        .command('agent')
        .description('Run the AI on the session running on the workspace: its answers and its runs (runs until Ctrl+C or the session closes).')
        .addOption(new Option('--agent <agent>', 'the agent').choices(['claude', 'codex']).default('claude'))
        .addOption(new Option('--role <role>', 'take on one role only: answer (read-only answers) or run (the runs); default: both').choices([...AGENT_ROLES]))
        .option('--once', 'handle one run (waiting for one if none is queued), then exit')
        .requiredOption('--code <code>', 'the one-time pairing code of `dt collab agent-link` (or `dt open agent-link`)')
        .option('--url <url>', "the agent API's address (default: the running server's, from server.json in the workspace's state directory)")
        .option('--yes', 'approve changed security-relevant settings without asking (for scripts; they are printed)')
        .addHelpText(
            'after',
            `
Connects to the session server running on the workspace (\`dt open\` or \`dt collab\`, e.g. started with --no-agent)
through its agent API: the code printed by \`dt collab agent-link\` is exchanged once for the agent API's credential,
kept in memory (never on disk). The runner takes the runs one at a
time: the chosen CLI (\`claude\` or \`codex\` on the PATH) edits the .dt and .dtes files
(its \`dt\` is agent.run.dt, else this very CLI), then \`dt fmt\` and \`dt check\` run and the server records the result
as a revision. A run that changes any other file fails. The answerer answers the questions addressed to the AI in a
read-only sandbox. Ctrl+C stops the agent and fails its run as interrupted. Another \`dt agent\` beside the one in
process is allowed.

Examples:
  dt collab agent-link          prints the code
  dt agent --code <code>
  dt agent --code <code> --agent codex
  dt agent --code <code> --role run   the runs only (the answers from another dt agent --role answer)
  dt agent --code <code> --once
  dt -r examples/shop agent --code <code>`,
        )
        .action(async (opts: { agent: 'claude' | 'codex'; role?: AgentRole; once?: boolean; code: string; url?: string; yes?: boolean }) => {
            const cfg = await config();
            const approval = await approve(cfg, opts.yes);
            await printConfig(cfg, opts.role ? [opts.role] : AGENT_ROLES);
            const connect = { code: opts.code, ...(opts.url !== undefined && { url: opts.url }) };
            const agent = await deps
                .startAgent({
                    ...agentOptions(cfg, opts.agent, approval),
                    connect,
                    roles: opts.role ? [opts.role] : AGENT_ROLES,
                    once: opts.once ?? false,
                    log: io.out,
                })
                .catch((e: unknown) => {
                    if (e instanceof SessionError) throw new CliError(e.message);
                    throw e;
                });
            io.out(`Agent on session ${agent.session} with ${opts.agent} (${rolesText(agent.roles)})${opts.once ? ' (one run)' : ''}; waiting.`);
            const end = await agent.done;
            if (end === 'lost') throw new CliError('The session server is gone or refused the agent credential.');
            io.out(end === 'closed' ? 'Session closed.' : end === 'once' ? 'Done.' : 'Stopped.');
        });

    // the commands removed by ADR 0030: an error naming the replacement, no alias
    removed(program, 'view', "'dt view' was removed; use 'dt open' (or 'dt open --host <address>' for a read-only Live View)");
    // `dt session` keeps `prune` (the state dt keeps outside the workspaces); its other commands were removed
    const session = program
        .command('session')
        .description("Manage what dt keeps of the workspaces' sessions outside them: `dt session prune`.")
        .helpOption(false)
        .allowUnknownOption()
        .allowExcessArguments()
        .argument('[args...]')
        .action(() => {
            throw new CliError("'dt session' takes 'prune'; the session itself is 'dt collab' (start), 'dt collab link' or 'dt agent'", 2);
        });
    session
        .command('prune')
        .description('List the state of workspaces that are gone (or unused for a while); remove it with --yes.')
        .option('--older-than <days>', 'also the state of existing workspaces not used for this many days', parseDays)
        .option('--yes', 'remove them (without it, only lists them)')
        .addHelpText(
            'after',
            `
dt keeps each workspace's session (the chat, the runs, the revisions), the running server's address and the record of
\`dt generate ts\` outside the workspace, in $XDG_STATE_HOME/domaintrail/<workspace>/ (by default
~/.local/state/domaintrail/, on macOS too; %LOCALAPPDATA%\\domaintrail\\state on Windows; $DOMAINTRAIL_STATE_DIR
instead when set), and the layouts in $XDG_CACHE_HOME/domaintrail/<workspace>/ (~/.cache/domaintrail/). Nothing is
ever removed by itself: this lists the directories of workspaces that no longer exist (deleted, or moved) and, with
--older-than, of those not used for that many days; --yes removes them. The state of a running server is kept.

Examples:
  dt session prune                    lists what --yes would remove
  dt session prune --yes
  dt session prune --older-than 90`,
        )
        .action(async (opts: { olderThan?: number; yes?: boolean }) => {
            if (!deps.pruneState) throw new CliError('dt session prune is not available here.');
            const remove = opts.yes ?? false;
            const found = await deps.pruneState({ ...(opts.olderThan !== undefined && { olderThanDays: opts.olderThan }), remove });
            if (!found.length) {
                io.out(
                    `Nothing to prune: every workspace dt keeps a session for exists${opts.olderThan !== undefined ? ` and was used within ${opts.olderThan} days` : ''}.`,
                );
                return;
            }
            const why = (p: (typeof found)[number]): string =>
                p.reason === 'unfinished'
                    ? 'a move of .domaintrail/ that stopped half way'
                    : `${p.workspace}: ${p.reason === 'gone' ? 'no longer exists' : `last used ${p.lastUsed.toISOString().slice(0, 10)}`}`;
            io.out(remove ? 'Removed:' : 'Would remove (dry run):');
            for (const p of found) io.out(`  ${shownHome(p.dir)}  (${p.kind}; ${why(p)})`);
            if (!remove)
                io.out(
                    `Run \`dt session prune${opts.olderThan !== undefined ? ` --older-than ${opts.olderThan}` : ''} --yes\` to remove ${found.length === 1 ? 'it' : `these ${found.length}`}.`,
                );
        });
    removed(session, 'start', "'dt session start' was removed; use 'dt collab'");
    removed(session, 'link', "'dt session link' was removed; use 'dt collab link'");
    removed(session, 'subscribe', "'dt session subscribe' was removed; use 'dt agent'");

    program
        .command('lsp')
        .description('Start the language server over stdio, for editors and AI agents (runs until the client exits).')
        .option('--base <ref>', 'publish rename comparison diagnostics and offer stale-clause cleanup')
        .option('--stdio', 'talk over stdin/stdout (the default and only transport; accepted for clients that pass it)')
        .addHelpText(
            'after',
            `
Speaks the Language Server Protocol on stdin/stdout for .dt and .dtes files: the diagnostics of \`dt check\` (same rules, codes
and messages, over the whole workspace and the unsaved text of open files), go to definition, find references, hover,
outline, rename of declarations, completion and formatting (as \`dt fmt\`). The workspace is the config found from
--root or --config, else from the client's workspace folder, else from the current directory; when none is found
there, the nearest config of the first .dt file opened below it. Started by an LSP client, not by hand.

Supported renames record a comparison clause. With --base <ref>, the server also publishes comparison diagnostics
against that Git revision and offers a quick fix for stale clauses. See \`dt guide rename-tracking\`.

Examples:
  dt lsp
  dt lsp --base HEAD
  dt -r domain lsp`,
        )
        .action(async (opts: { base?: string }) => {
            const root = program.getOptionValueSource('root') === 'default' ? undefined : path.resolve(program.opts().root);
            if (root !== undefined || program.opts().config) await config(); // fail early on a bad --root or --config
            await deps.startLanguageServer({ root, configPath: program.opts().config, base: opts.base });
            await new Promise<void>(() => {}); // the server exits the process when the client says so
        });

    program
        .command('mcp')
        .description("Start the MCP server over stdio: the project's knowledge, read-only, for Claude Code (runs until the client exits).")
        .option('--without-retired', 'never give a retired item, nor offer include_retired (what the agent starts)')
        .addHelpText(
            'after',
            `
Speaks the Model Context Protocol on stdin/stdout, with three read-only tools over the knowledge store of the
workspace (\`knowledge\` in the config; ADR 0031): knowledge_for_element (a sticky 'Storming.LocalId', or a .dt element
'dt:Context.Aggregate.command' through the stickies that \`ref\` it), knowledge_search and knowledge_get. A retired
item (廃止) is left out unless a tool's include_retired asks for it; with --without-retired (the agent's answerer and
runner) it is never given, and the option is not offered. Started by an
MCP client, not by hand; nothing but the protocol is written to stdout. With the \`cloudflare\` store, the
workspace's security-relevant settings must have been approved (by \`dt open\`, \`dt collab\` or \`dt agent\` in a
terminal): until then the tools answer that they are not. See \`dt guide mcp\`.

Examples:
  claude mcp add domaintrail -- dt mcp
  dt -r domain mcp`,
        )
        .action(async (opts: { withoutRetired?: boolean }) => {
            const cfg = await config();
            // no one to ask (stdin is the protocol's): the settings approved before, by `dt open`, `dt collab` or `dt agent`
            const approval = await checkApproved(cfg, deps.trust);
            await deps.startMcpServer({ config: cfg, approval, log: io.err, ...(opts.withoutRetired && { withoutRetired: true }) });
        });

    program
        .command('publish')
        .description("Publish the stormings to the knowledge store's Worker for its read-only page (run by CI when main changes).")
        .option('--storming <ids...>', 'only these stormings (their IDs; default: all)')
        .option('--out <dir>', 'write the published form of each storming as <ID>.json into this directory instead, sending nothing')
        .option('--prune', 'then remove from the Worker the published stormings the workspace no longer has')
        .addHelpText(
            'after',
            `
Lays out every storming as the Live View does (its Big Picture and its Design Level, from scratch), dates it by the
last commit that changed its file, and sends it to the Worker of \`knowledge.store: "cloudflare"\` (PUT
/v1/projects/<project>/published/<storming>), whose read-only page draws it with the knowledge (ADR 0031). The
published form holds the stickies, their labels, links and places, and the commit and date: no chat, no person. A
drawing published before is replaced; the same drawing again changes nothing. --prune then removes the published
stormings that the workspace no longer has (removed or renamed); the knowledge about their stickies stays.

It sends the writing service token of the environment (DOMAINTRAIL_KNOWLEDGE_CLIENT_ID and _SECRET) to
knowledge.url, so the workspace's settings must be approved: as \`dt open\` approves them (asked here in a terminal),
or, in CI, by pinning the destination outside the repository with ${PUBLISH_URL_ENV} and ${PUBLISH_PROJECT_ENV}:
publishing then goes ahead only when the config names exactly that Worker and project. With the \`files\` store
there is nothing to publish to; --out writes the forms to look at. See \`dt guide publish\`.
Exits 0 when published (or written), 1 when nothing could be, 2 on an invalid config.

Examples:
  dt publish
  dt publish --storming OrderToCash
  dt publish --prune
  dt publish --out published/`,
        )
        .action(async (opts: { storming?: string[]; out?: string; prune?: boolean }) => {
            const cfg = await config();
            const sending = opts.out === undefined && cfg.knowledge.store === 'cloudflare';
            const approval = sending ? await publishApproval(cfg) : undefined;
            const report = await deps
                .publishStormings({
                    config: cfg,
                    approval,
                    ...(opts.storming && { stormings: opts.storming }),
                    ...(opts.out !== undefined && { out: opts.out }),
                    ...(opts.prune && { prune: true }),
                    log: io.err,
                })
                .catch((e: unknown) => {
                    if (e instanceof PublishError) throw new CliError(e.message, e.exitCode);
                    throw e;
                });
            for (const p of report.published) {
                const drawn = p.commit ? `commit ${p.commit.slice(0, 12)}` : 'not committed';
                if (p.file !== undefined) {
                    const rel = path.relative(process.cwd(), p.file);
                    io.out(`${p.storming}: written to ${rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : p.file} (${drawn})`);
                } else io.out(`${p.storming}: ${p.changed ? 'published' : 'unchanged'} (${drawn}, drawing ${p.version})`);
            }
            for (const storming of report.removed ?? []) io.out(`${storming}: removed (no longer in the workspace)`);
        });

    /**
     * The proof that `cfg`'s knowledge settings may be used to send the service token, for `dt publish`: the destination
     * pinned by the environment (CI), else the settings approved before, else asked in a terminal (`approve`).
     */
    const publishApproval = async (cfg: ResolvedConfig): Promise<SettingsApproval> => {
        let pinned: SettingsApproval | undefined;
        try {
            pinned = pinnedApproval(cfg, deps.env ?? process.env);
        } catch (e) {
            if (e instanceof NotApproved) throw new CliError(e.message);
            throw e;
        }
        if (pinned) return pinned;
        const before = await checkApproved(cfg, deps.trust);
        if (before) return before;
        if (!deps.confirm)
            throw new CliError(
                `Not published: this workspace's settings (knowledge.url among them) are not approved. Run \`dt publish\` (or \`dt open\`) in a terminal once to approve them, or, in CI, pin the destination with ${PUBLISH_URL_ENV} and ${PUBLISH_PROJECT_ENV}.`,
            );
        return approve(cfg, false);
    };

    program
        .command('ask')
        .description('Prepare the requester sheet for open decisions.')
        .exitOverride(usageErrorWithExitThree)
        .addOption(baseOption())
        .addOption(langOption())
        .option('--asked [file]', 'annotate previously recorded questions (default: workspace state, asked/<base>.json)')
        .option('--revisit', 'put deferred decisions back in the requester prompts')
        .option('--record [file]', 'append this sheet when sending it to the requester (default: workspace state, asked/<base>.json)')
        .option('--json', 'print the requester sheet as JSON')
        .addHelpText(
            'after',
            '\nOutputs Markdown for the requester or a PR description. See `dt guide decisions`.\nThe default ledger uses the first 12 hex digits of the resolved base commit, or no-base without --base.\nExit codes: 0 when the sheet was produced, 2 for model or storming errors, 3 for configuration, I/O or usage errors.',
        )
        .action(async (opts: DecisionOptions & { json?: boolean; asked?: string | true; record?: string | true }) => {
            operationalErrorCode = 3;
            const cfg = await config();
            const sources = await loadCheckSources(cfg, deps);
            if (sources.length === 0 && opts.base === undefined) throw new CliError(noSourcesMessage(cfg), 3);
            const analysis = await analyze(sources, cfg);
            const { model } = analysis;
            if (!analysis.ok || !model) throw new CliError('The model or storming has errors; run `dt check` and fix them first.', 2);
            const base = opts.base === undefined ? undefined : await resolveModelRevision(cfg, opts.base);
            const ledger = <T>(operation: Promise<T>) =>
                operation.catch((error: unknown) => {
                    throw new CliError(error instanceof Error ? error.message : String(error), 3);
                });
            const scope = opts.asked === undefined && opts.record === undefined ? undefined : await ledger(ledgerScope(cfg, base?.hash));
            const defaultFile = (record: boolean) =>
                defaultQuestionLedger(base?.hash, record, (shouldOpen) => deps.openWorkspaceState(cfg.root, (line) => io.err(line), shouldOpen));
            const defaultReadFile = opts.asked === true ? await ledger(defaultFile(false)) : undefined;
            const askedFile = typeof opts.asked === 'string' ? opts.asked : defaultReadFile;
            let asked: Awaited<ReturnType<typeof readQuestionLedger>> | undefined;
            if (askedFile !== undefined && scope) {
                const read = readQuestionLedger(askedFile, scope, (warning) => io.err(`Warning: ${warning}`), defaultReadFile !== undefined);
                asked = await ledger(defaultReadFile === undefined ? read : useDefaultQuestionLedger(defaultReadFile, read, true));
            }
            const requester = requesterEvaluation(asked?.identities, asked?.previews, asked?.wholeQuestions, asked?.wordings);
            const result = await decisionReport(
                cfg,
                analysis,
                model,
                { ...opts, ask: true },
                base && (await questionBaseline(cfg, base, program.opts().root, program.opts().config)),
                requester,
            );
            const sheet = questionSheet(model, result, requester, opts.lang);
            if (opts.record !== undefined && scope) {
                const file = opts.record === true ? (defaultReadFile ?? (await ledger(defaultFile(true)))) : opts.record;
                const write = recordQuestionLedger(file, scope, sheet.rows, asked, opts.record === true);
                const seq = await ledger(opts.record === true ? useDefaultQuestionLedger(file, write) : write);
                io.err(`Recorded sheet ${seq} in ${shownHome(path.resolve(file))}`);
            }
            if (opts.json) io.out(JSON.stringify(sheet, null, 2));
            else for (const line of sheetText(sheet, model, requester, opts)) io.out(line);
        });

    program
        .command('show')
        .description('Print a resolved model lookup, a context overview, or the whole model as JSON.')
        .argument('[name]', 'element, command, state, function, context or decision topic ID')
        .exitOverride(usageErrorWithExitThree)
        .addOption(baseOption())
        .addOption(langOption())
        .option('--json', 'alias for --format json')
        .option('--full', 'show the full command contract, function details or decision topic evidence in text')
        .option('--all', 'show the whole resolved model (beta, requires JSON)')
        .option('--rev <ref>', 'read model sources at a Git revision without creating a worktree')
        .addOption(formatOption())
        .addHelpText(
            'after',
            `
A command lookup summarizes requirements, outcomes, emitted events, errors and TypeScript exports.
Use --full for payloads, carried and dropped fields, and generated declarations.
Function lookups show direct and indirect model uses. Use --full to list every use.
Other model element lookups show resolved fields, labels, states, contracts, \`file:line\` locations and usages.
A name may leave out leading parts (\`Order\`, \`Order.confirm\`) when it names one thing only. Ambiguous names list candidates. With --format json, prints one JSON document ({"show": "element", ...}, or
{"error": "...", "candidates": [...]}). Works on models with semantic errors as far as they resolve (a note on stderr
gives their count; see \`dt check\`). Exits 0 when the name was found, whatever the diagnostics, 1 when it was not found
or is ambiguous, 2 on an invalid config.

Use --all with --format json and no name for details of all elements in every context. The beta
JSON shape may change between minor versions. schemaVersion is ${WHOLE_MODEL_SCHEMA_VERSION} and changes with each
incompatible shape change. domaintrailVersion records which release produced the document.
Use --rev <ref> with a model lookup or --all to read committed sources using the current workspace
configuration. --rev cannot be combined with --base or used for decision topic lookups.
With --rev, named lookups explain why TypeScript details are omitted (tsOmittedReason in JSON).

For a generatable model, a named lookup lists TypeScript exports as \`kind Name :line\` under each module's
cwd-relative path. A context lists its functions, its context-owned exports and the counts of other exports.
The aggregate summary leaves out per-command helper types (Unavailable, FromAnyState and NotForKind) that
\`dt show <Aggregate>.<command> --full\` lists alongside implementation declarations.
The up-to-date check compares with the configured output paths (or the defaults). Output written only to a
custom \`generate ts --out\` path is reported as out of date.
JSON adds ts.upToDate, ts.modules (kind, path, exportCount and, for a context, otherExportCount),
ts.exports (kind, name, path, line, element) and, for command contracts, ts.declarations (name, text).
Line numbers start at 1 and refer to the output from the current model, even when regeneration is needed.
If errors prevent the TypeScript lookup, JSON includes tsOmittedReason in place of ts.
When rules.dependencies is enabled, a command includes dependency and coordination summaries.
Use --base <ref> to see added, removed or changed entries, and --full for their details.
A decision topic ID contains ~. It shows admission and outcome by order, open questions and remaining
obligations. Use --full for findings and rule evidence. JSON always includes the full details.
Use --base <ref> to include changes for that topic, or --lang ja for Japanese decision wording.
An unknown or hidden topic exits 1. Invalid model syntax exits 2 for a topic lookup.

Examples:
  dt show
  dt show Sales.Order
  dt show Sales.isBulk
  dt show Order.confirm --full
  dt show Order.confirm --format json
  dt show --all --format json
  dt show --all --rev main --format json
  dt -r domain show Sales`,
        )
        .action(async (name: string | undefined, opts: DecisionOptions & { format: Format; json?: boolean; full?: boolean; all?: boolean; rev?: string }) => {
            const json = opts.json || opts.format === 'json';
            if (opts.all && !json) throw new CliError('--all requires --format json (or --json).', 3);
            if (opts.all && name !== undefined) throw new CliError('--all cannot be combined with a name.', 3);
            if (opts.rev !== undefined && opts.base !== undefined) throw new CliError('--rev cannot be combined with --base.', 3);
            if (name?.includes('~')) {
                if (opts.rev !== undefined) throw new CliError('--rev is only supported for model lookups.', 3);
                operationalErrorCode = 3;
                const cfg = await config();
                const sources = await loadCheckSources(cfg, deps);
                if (opts.base === undefined && !sources.some(isModelSource))
                    throw new CliError(`No .dt files found under ${cfg.root} (sources: ${cfg.sources.join(', ')}).`, 3);
                const analysis = await analyze(sources, cfg);
                const { model } = analysis;
                if (!model) throw new CliError('The model has syntax errors; run `dt check` and fix them first.', 2);
                const errors = analysis.diagnostics.filter(({ severity }) => severity === 'error').length;
                const base = opts.base === undefined ? undefined : await resolveModelRevision(cfg, opts.base);
                const result = await decisionReport(
                    cfg,
                    analysis,
                    model,
                    { ...opts, topic: name },
                    base && (await questionBaseline(cfg, base, program.opts().root, program.opts().config)),
                );
                if (!result.totals.topics && !result.gone?.length) {
                    const hidden = result.omittedTopics?.ids.includes(name);
                    const error = hidden
                        ? `Decision topic '${name}' is hidden by the rule level (off).`
                        : `Unknown decision topic '${name}'. See \`dt check\` for topic IDs.`;
                    if (json) io.out(JSON.stringify({ error }, null, 2));
                    else io.err(error);
                    exitCode = 1;
                    return;
                }
                if (errors) io.err(`note: the model has ${errors} error(s) (see \`dt check\`); shown as far as it resolves.`);
                if (json) io.out(JSON.stringify(result, null, 2));
                else {
                    const lines = opts.full
                        ? topicText(model, result, opts)
                        : compactTopicText(model, result, opts.lang, analysis.stormings.commandIssuance.actors);
                    for (const line of lines) io.out(line);
                    if (result.undecided?.length) {
                        io.out(opts.lang === 'ja' ? '保留宣言' : 'Undecided declarations');
                        for (const {
                            id,
                            undecided: { said, on },
                        } of result.undecided)
                            io.out(`  ${id} · ${JSON.stringify(said)} · ${on}`);
                    }
                    if (!opts.full)
                        io.out(opts.lang === 'ja' ? '詳細を表示するには --full を追加してください。' : 'Add --full for findings and rule evidence.');
                }
                return;
            }
            const reviewing = opts.base !== undefined;
            if (reviewing || opts.rev !== undefined || opts.lang !== undefined) operationalErrorCode = 3;
            if (name === undefined && (reviewing || opts.lang !== undefined))
                throw new CliError('--base and --lang require a command or decision topic ID.', 3);
            const cfg = await config();
            const base = opts.base === undefined ? undefined : await resolveModelRevision(cfg, opts.base);
            const baseline = base && (await questionBaseline(cfg, base, program.opts().root, program.opts().config));
            const { analysis: a, model, errors } = await analyzeModel(cfg, reviewing, opts.rev);
            if (opts.all) {
                io.out(showAllJson(model, errors));
                return;
            }
            const found = name === undefined ? undefined : lookup(model, name);
            const previous = baseline && name !== undefined && found && 'unknown' in found ? lookup(baseline.model, name) : undefined;
            const removed = previous && 'found' in previous && previous.found.kind === 'command' ? previous.found : undefined;
            if (found && !('found' in found) && !removed) {
                const candidates = 'ambiguous' in found ? found.ambiguous : found.suggestions;
                const message =
                    'ambiguous' in found
                        ? `'${name}' is ambiguous: ${candidates.join(', ')}. Use the full name.`
                        : `Unknown name '${name}'${found.hint ? `; ${found.hint}` : '.'}`;
                if (json) io.out(JSON.stringify({ error: message, ...(candidates.length && { candidates }) }, null, 2));
                else io.err(message);
                exitCode = 1;
                return;
            }
            const target = found && 'found' in found ? found.found : undefined;
            const command = (target?.kind === 'command' ? target : removed)?.command.id;
            if ((reviewing || opts.lang !== undefined) && !command) throw new CliError('--base and --lang require a command or decision topic ID.', 3);
            const catalog = dependencyCatalog({ ...a, model }, !!command && cfg.rules.dependencies);
            const dependencies = command && cfg.rules.dependencies && target ? { command, entries: catalog.get(command) ?? [] } : undefined;
            const dependencyChanges =
                baseline && command ? compareDependencies(dependencyCatalog(baseline, baseline.rules.dependencies), catalog, new Set([command])) : undefined;
            const lang = opts.lang ?? 'en';
            const bindingHint =
                target?.kind === 'element' && target.el.kind === 'policy'
                    ? a.policyBindingHints.find((hint) => hint.elementId === target.el.id)?.hint
                    : undefined;
            const uses =
                target?.kind === 'function' && a.sourceModel ? functionUses(a.sourceModel, a.expressionFacts, `${target.context}.${target.fn.name}`) : [];
            let ts;
            let tsOmittedReason: string | undefined;
            if (target) {
                if (opts.rev !== undefined) tsOmittedReason = 'not shown with --rev (working-tree generated files may differ from the revision)';
                else if (errors) tsOmittedReason = 'not shown while the model has errors (dt check)';
                else if (targetCapabilityDiagnostics(model, 'ts').some((d) => d.severity === 'error'))
                    tsOmittedReason = 'not shown while the TypeScript target has errors (dt generate ts)';
                else {
                    const { dirs, tests } = tsOutputs(cfg, model);
                    const files = generateTypeScript(model, dirs, tests, policyModes(cfg, contextNames(model)), cfg.tsModules, {
                        ir: semanticIROf(a),
                        source: a.sourceModel,
                    });
                    ts = await showTypeScript(cfg.root, target, files);
                }
            }
            if (json) {
                io.out(
                    JSON.stringify(
                        {
                            ...showJson(removed && baseline ? baseline.model : model, target ?? removed, uses),
                            ...(removed && { removed: true }),
                            ...(dependencies && {
                                dependencies: dependencies.entries.map(({ entry }) => entry),
                                dependencyNotes: dependencies.entries.map((dependency) => dependencyNotes(dependencies.command, dependency, lang)),
                            }),
                            ...(dependencyChanges && { base: opts.base, dependencyChanges }),
                            ...(bindingHint && { bindingHint }),
                            ...(ts && { ts }),
                            ...(tsOmittedReason && { tsOmittedReason }),
                            ...(errors && { modelErrors: errors }),
                        },
                        null,
                        2,
                    ),
                );
                return;
            }
            if (removed) io.out(`${removed.agg.id}.${removed.command.name} · removed since ${opts.base}`);
            else for (const line of showText(model, target, bindingHint, opts.full, uses)) io.out(line);
            if (dependencies) for (const line of dependenciesText(dependencies.command, dependencies.entries, lang, opts.full)) io.out(line);
            if (dependencyChanges) {
                io.out(`Dependency changes against ${opts.base}`);
                for (const change of dependencyChanges) io.out(`  ${dependencyChangeText(change, lang, !opts.full)}`);
                if (!dependencyChanges.length) {
                    io.out(cfg.rules.dependencies || baseline?.rules.dependencies ? '  none' : '  rules.dependencies is off on both sides');
                }
            }
            if (ts && target) for (const line of showTypeScriptText(ts, target, rootArgument(cfg.root), opts.full)) io.out(line);
            if (tsOmittedReason) io.out(`ts: ${tsOmittedReason}`);
            if (command && !opts.full && (!removed || dependencyChanges?.length)) {
                io.out(lang === 'ja' ? '詳細を表示するには --full を追加してください。' : 'Add --full for payloads, declarations and dependency detail.');
            }
            if (errors) io.err(`note: the model has ${errors} error(s) (see \`dt check\`); shown as far as it resolves.`);
        });

    program
        .command('guide')
        .description('Print the change loop and topic names, one topic or rule, or the full guide (Markdown).')
        .argument('[topic]', 'a topic (workflow, dsl, requires, decide, …) or a rule code (M010)')
        .option('--all', 'print the whole guide')
        .addHelpText(
            'after',
            `
Without a topic, prints a short introduction, the change loop from dt init, and grouped topic names.
With a topic, prints that section of the guide (a ## section with its ### sections). With a rule code, prints the
rule and the topics that explain it. An unknown topic is an error with suggestions (exit 1).
Use dt guide quick for the syntax cheat sheet or --all for the full guide from docs/guide.md.

Examples:
  dt guide
  dt guide quick
  dt guide requires
  dt guide M010
  dt guide --all > domaintrail-guide.md`,
        )
        .action((topic: string | undefined, opts: { all?: boolean }) => {
            // a build for the Phase 2 AI trial serves its arm's guide (docs/plans/formal-verification/trial/guides)
            const trialGuide = process.env['DOMAINTRAIL_TRIAL_GUIDE'];
            const text = trialGuide ? readFileSync(trialGuide, 'utf8') : guide;
            if (opts.all) {
                if (topic) throw new CliError('Give a topic or --all, not both.');
                io.out(text.trimEnd());
                return;
            }
            const parsed = parseGuide(text);
            if (!topic) return io.out(guideOverview(parsed));
            const found = guideTopic(parsed, topic);
            if ('error' in found) throw new CliError(found.error);
            io.out(found.text);
        });

    /** The agent's settings for `dt agent` or the agent in process. */
    const agentOptions = (
        cfg: ResolvedConfig,
        agent: 'claude' | 'codex',
        approval: SettingsApproval | undefined,
    ): Omit<AgentOptions, 'roles' | 'once' | 'log' | 'connect'> => {
        const configPath = program.opts<{ config?: string }>().config;
        return {
            root: cfg.root,
            sources: cfg.sources,
            respectGitignore: cfg.respectGitignore,
            configPath: configPath === undefined ? undefined : path.resolve(configPath),
            agent,
            ...(cfg.agent.run.dt && { dt: cfg.agent.run.dt }),
            run: cfg.agent.run,
            answer: cfg.agent.answer,
            triage: cfg.agent.triage,
            extract: cfg.agent.extract,
            read: cfg.agent.read,
            practice: practiceOf(parseGuide(guide)),
            knowledge: { config: cfg, approval },
        };
    };

    /**
     * Starts the agent in this process (both roles, over loopback HTTP as `dt agent` would) unless `--no-agent`; when
     * Claude Code is not usable, says why in one line and goes on without it (an error with `--agent claude`). Then
     * serves until the session closes.
     */
    const serveWithAgent = async (cfg: ResolvedConfig, opts: ServeOptions, server: StartedSession, approval: SettingsApproval): Promise<void> => {
        let agent: StartedAgent | undefined;
        try {
            if (opts.agent === false) io.out('AI: not started (--no-agent); start it with `dt agent`');
            else {
                const chosen = opts.agent ?? 'claude';
                const usable = await deps.checkAgent(chosen);
                if (!usable.ok) {
                    if (opts.agent) throw new CliError(`AI: cannot start: ${usable.reason}`);
                    io.out(`AI: not started (${usable.reason}); start it later with \`dt agent\``);
                } else {
                    agent = await deps
                        .startAgent({
                            ...agentOptions(cfg, chosen, approval),
                            // the credential in memory: never on disk
                            connect: { credential: { url: server.agentUrl, token: server.agentToken, session: server.session } },
                            roles: AGENT_ROLES,
                            once: false,
                            log: (line) => io.out(`AI: ${line}`),
                        })
                        .catch((e: unknown) => {
                            if (!(e instanceof SessionError)) throw e;
                            if (opts.agent) throw new CliError(`AI: cannot start: ${e.message}`);
                            io.out(`AI: not started (${e.message}); start it later with \`dt agent\``);
                            return undefined;
                        });
                    if (agent) io.out(`AI: started in this process (${chosen} ${usable.version}; ${rolesText(agent.roles)})`);
                }
            }
        } catch (e) {
            await server.stop();
            throw e;
        }
        void agent?.done.then((end) => {
            if (end === 'lost') io.out('AI: stopped (the session server refused it); start it again with `dt agent`');
        });
        await server.closed;
        await agent?.stop();
        await server.stop();
        io.out('Session closed.');
    };

    /**
     * The startup lines of a server or an agent: the config files (`Config: domaintrail.jsonc + domaintrail.local.jsonc`),
     * a warning when git would commit the local override (with the line for `.gitignore`), and, when the AI reads
     * anything outside the workspace, what each role of `roles` reads there (one line each).
     */
    const printConfig = async (cfg: ResolvedConfig, roles: readonly AgentRole[] = AGENT_ROLES): Promise<void> => {
        const shown = (file: string): string => path.relative(process.cwd(), file) || file;
        const files = [cfg.file, cfg.localFile].filter((f): f is string => f !== undefined);
        if (files.length) io.out(`Config: ${files.map(shown).join(' + ')}`);
        if (cfg.localFile) {
            const state = await deps.localConfigState?.(cfg.localFile).catch(() => undefined);
            const name = path.basename(cfg.localFile);
            const ignoreFile = shown(path.join(path.dirname(cfg.localFile), '.gitignore'));
            if (state === 'tracked')
                io.err(
                    `Warning: ${shown(cfg.localFile)} is tracked by git, and it is your own: \`git rm --cached ${name}\`, then add this line to ${ignoreFile}: ${name}`,
                );
            else if (state === 'unignored')
                io.err(`Warning: ${shown(cfg.localFile)} is not ignored by git, and it is your own: add this line to ${ignoreFile}: ${name}`);
        }
        for (const line of readScopeLines(cfg, roles)) io.out(line);
    };

    /**
     * Starts only with approved security-relevant settings (`approveSettings`); refused: a one-line error. Returns the
     * proof of the approval, which opening the `cloudflare` knowledge store needs (`openKnowledgeStore`).
     */
    const approve = async (cfg: ResolvedConfig, yes: boolean | undefined, flags: StartFlags = {}): Promise<SettingsApproval> =>
        approveSettings(
            cfg,
            { ...(deps.trust && { trust: deps.trust }), ...(deps.confirm && { confirm: (q: string) => deps.confirm!(q) }), out: io.out },
            yes ?? false,
            flags,
        ).catch((e: unknown) => {
            if (e instanceof NotApproved) throw new CliError(e.message);
            throw e;
        });

    const config = async () => {
        const start = path.resolve(program.opts().root);
        const info = await stat(start).catch(() => undefined);
        if (!info) throw new CliError(`Root directory not found: ${program.opts().root}`, operationalErrorCode);
        if (!info.isDirectory()) throw new CliError(`Root is not a directory: ${program.opts().root}`, operationalErrorCode);
        return deps.loadConfig({ start, configPath: program.opts().config });
    };

    const analyzeModel = async (cfg: ResolvedConfig, allowEmpty: boolean, ref?: string) => {
        const sources = (
            ref === undefined
                ? await deps.loadWorkspace(cfg.root, cfg.sources, cfg.respectGitignore)
                : await readRevisionSources(cfg, await resolveModelRevision(cfg, ref, '--rev'))
        ).filter(isModelSource);
        if (!allowEmpty && sources.length === 0)
            throw new CliError(
                `No .dt files found under ${cfg.root}${ref === undefined ? '' : ` at '${ref}'`} (sources: ${cfg.sources.join(', ')}).`,
                operationalErrorCode,
            );
        const analysis = await analyze(sources, cfg);
        if (!analysis.model && ref !== undefined) throw new CliError(`The model at '${ref}' has syntax errors and cannot be shown.`, 2);
        if (!analysis.model) throw new CliError('The model has syntax errors; run `dt check` and fix them first.', operationalErrorCode === 3 ? 2 : 1);
        return { analysis, model: analysis.model, errors: analysis.diagnostics.filter((d) => d.severity === 'error').length };
    };

    const decisionReport = async (
        cfg: ResolvedConfig,
        analysis: Analysis & { undecidedRuleChanges?: readonly UndecidedRuleChange[] },
        model: DomainModel,
        opts: DecisionOptions,
        baseline: Awaited<ReturnType<typeof questionBaseline>> | undefined,
        requester?: ReturnType<typeof requesterEvaluation>,
    ) => {
        if (analysis.syntaxOk) checkRuleContexts(cfg, contextNames(model));
        const result = decisions({ ...analysis, model }, opts, baseline, cfg.rules, requester);
        if (baseline && !isDeepStrictEqual(baseline.rules, cfg.rules)) {
            io.err(`note: rules configuration at '${opts.base}' differs from the working tree.`);
        }
        if (result.omittedTopics) {
            const { count } = result.omittedTopics;
            io.err(`note: omitted ${count} ${count === 1 ? 'topic' : 'topics'} at rule level off.`);
        }
        return result;
    };

    registerKnowledgeCommand(program, { config, deps, io, setExitCode: (code) => (exitCode = code) });

    try {
        await program.parseAsync([...argv], { from: 'user' });
    } catch (e) {
        if (e instanceof ConfigError) fail(e.message, operationalErrorCode ?? 2);
        else if (e instanceof QuestionBaselineError) fail(e.message, e.exitCode);
        else if (e instanceof CliError) fail(e.message, e.exitCode);
        else if (e instanceof StateError) fail(e.message, 1);
        // File system and network failures (unreadable directories, permissions…) are reported, not thrown.
        else if (errorCode(e)) fail(e instanceof Error ? e.message : String(e), operationalErrorCode ?? 1);
        else {
            const code = typeof e === 'object' && e !== null && 'exitCode' in e ? e.exitCode : undefined;
            if (typeof code === 'number') return code;
            throw e;
        }
    }
    if (report) io.out(JSON.stringify(report, null, 2));
    return exitCode;
}

/** The options of `dt export svg`, as commander gives them (the choices and defaults checked by it). */
type SvgCommandOptions = SvgExportOptions & { out: string };

/** The options of `dt open` and `dt collab`. */
interface ServeOptions {
    port?: number;
    host?: string;
    base?: string;
    /** `false` with `--no-agent`, an agent given explicitly, else undefined (Claude started when usable). */
    agent?: 'claude' | 'codex' | false;
    /** `--yes`: approve changed security-relevant settings without asking. */
    yes?: boolean;
}

/**
 * What the session server of `dt open` reads of `cfg`: its port and host, the dev identity, and nothing of
 * `collab.access` (`dt open` answers loopback only, never a tunnel's hosts).
 */
function openSettings(cfg: ResolvedConfig, port: number, host: string): SessionSettings {
    const { run } = cfg.agent;
    return {
        port,
        host,
        identity: 'dev',
        maxParticipants: 1,
        quickReactions: cfg.collab.quickReactions,
        agent: { port: cfg.agent.port, allowedTools: run.allowedTools, maxPreviousRunDiff: run.maxPreviousRunDiff, extractTimeout: cfg.agent.extract.timeout },
        classifier: cfg.classifier,
        templates: cfg.templates,
        knowledge: cfg.knowledge,
    };
}

/** What the session server reads of `cfg`, its port and host from `server` with `--port` and `--host` applied. */
function sessionSettings(cfg: ResolvedConfig, server: { port: number; host: string }, opts: { port?: number; host?: string }): SessionSettings {
    const { run } = cfg.agent;
    return {
        ...cfg.collab,
        port: opts.port ?? server.port,
        host: opts.host ?? server.host,
        agent: { port: cfg.agent.port, allowedTools: run.allowedTools, maxPreviousRunDiff: run.maxPreviousRunDiff, extractTimeout: cfg.agent.extract.timeout },
        classifier: cfg.classifier,
        templates: cfg.templates,
        knowledge: cfg.knowledge,
    };
}

/**
 * What each of `roles` reads outside the workspace (`agent.read.paths` and its own), one line each, when any role
 * reads anything there: none, nothing to say.
 */
export function readScopeLines(cfg: ResolvedConfig, roles: readonly AgentRole[], home: string = homedir()): string[] {
    const { read } = cfg.agent;
    if (!roles.some((r) => read[r].length)) return [];
    const shown = (p: string): string => {
        const rel = path.relative(home, p);
        return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `~/${toPosix(rel)}` : p;
    };
    return roles.map((role) => {
        const who = role === 'answer' ? 'AI answers read' : 'AI runs read (never write)';
        return read[role].length ? `${who} outside the workspace: ${read[role].map(shown).join(', ')}` : `${who} the workspace only`;
    });
}

/** The roles an agent took on, as the CLI prints them. */
const rolesText = (roles: readonly AgentRole[]): string => `role${roles.length > 1 ? 's' : ''} ${roles.join(', ')}`;

/** Whether `host` is a loopback address (or name): `dt open` serves the chat there only. */
function isLoopback(host: string): boolean {
    const h = host.toLowerCase().replace(/^\[|\]$/g, '');
    return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
}

/**
 * A command removed without an alias (ADR 0030): hidden from the help, it fails with `message` (exit 2), whatever it
 * is given. The removed subcommands are added to the command it returns.
 */
function removed(parent: Command, name: string, message: string): Command {
    return parent
        .command(name, { hidden: true })
        .helpOption(false)
        .allowUnknownOption()
        .allowExcessArguments()
        .argument('[args...]')
        .action(() => {
            throw new CliError(message, 2);
        });
}

/** The workspace as the servers and the export see it: the root, the sources and the config file. */
function workspaceOf(cfg: ResolvedConfig): SourcesExportOptions {
    return { root: cfg.root, sources: cfg.sources, respectGitignore: cfg.respectGitignore, ...(cfg.file !== undefined && { configFile: cfg.file }) };
}

function noSourcesMessage(cfg: ResolvedConfig): string {
    return `No .dt or .dtes files found under ${cfg.root} (sources: ${cfg.sources.join(', ')}).`;
}

function parseDays(value: string): number {
    if (!/^\d+$/.test(value)) throw new InvalidArgumentError('Expected a whole number of days.');
    return Number(value);
}

/** `p` with the home directory written `~`. */
function shownHome(p: string, home: string = homedir()): string {
    const rel = path.relative(home, p);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? `~/${toPosix(rel)}` : p;
}

/** Config files at most two directories below a root where config lookup found nothing. */
function configCandidateMessage(cfg: ResolvedConfig, command: 'check' | 'generate ts'): string | undefined {
    if (cfg.file || cfg.localFile) return undefined;
    const { root } = cfg;
    const names = new Set(['domaintrail.jsonc', 'domaintrail.json']);
    const ignored = new Set(['node_modules', '.git', 'generated']);
    const found = new Set<string>();
    const visit = (dir: string, depth: number): void => {
        let entries;
        try {
            entries = readdirSync(dir, { withFileTypes: true });
        } catch {
            return;
        }
        if (depth > 0 && entries.some((entry) => entry.isFile() && names.has(entry.name))) found.add(toPosix(path.relative(process.cwd(), dir)) || '.');
        if (depth === 2) return;
        for (const entry of entries) {
            if (entry.isDirectory() && !ignored.has(entry.name)) visit(path.join(dir, entry.name), depth + 1);
        }
    };
    visit(root, 0);
    if (!found.size) return undefined;
    const commands = [...found].sort().map((dir) => `\`dt -r ${shellArgument(dir)} ${command}\``);
    return `Config not found; try ${commands.join(' or ')}, or create domaintrail.jsonc here to use the defaults at this root.`;
}

function shellArgument(argument: string): string {
    const relative = argument.startsWith('-') ? `./${argument}` : argument;
    return /^[\w./-]+$/.test(relative) ? relative : "'" + relative.replaceAll("'", "'\\''") + "'";
}

const rootArgument = (root: string): string => shellArgument(toPosix(path.relative(process.cwd(), root)) || '.');

/** A context module's public names, from its generated source. */
function exportedNames(source: string): Set<string> {
    const names = new Set<string>();
    for (const match of source.matchAll(/^\s*export\s+(?:declare\s+)?(?:abstract\s+)?(?:class|const|enum|function|interface|let|type|var)\s+([\w$]+)/gm))
        names.add(match[1]!);
    for (const match of source.matchAll(/^\s*export\s*\{([^}]+)\}/gm)) {
        for (const item of match[1]!.split(',')) {
            const parts = item.trim().split(/\s+as\s+/);
            if (parts.at(-1)) names.add(parts.at(-1)!);
        }
    }
    return names;
}

interface ExportChange {
    context: string;
    added: string[];
    removed: string[];
}

function exportChanges(previous: readonly GeneratedFile[], current: readonly GeneratedFile[]): ExportChange[] {
    const byContext = (files: readonly GeneratedFile[]) =>
        new Map([...generatedContextModules(files)].map(([context, file]) => [context, exportedNames(file.content)]));
    const before = byContext(previous);
    const after = byContext(current);
    const contexts = [...new Set([...after.keys(), ...before.keys()])].sort();
    const changes: ExportChange[] = [];
    for (const context of contexts) {
        const oldNames = before.get(context) ?? new Set<string>();
        const newNames = after.get(context) ?? new Set<string>();
        const added = [...newNames].filter((name) => !oldNames.has(name)).sort();
        const removed = [...oldNames].filter((name) => !newNames.has(name)).sort();
        if (added.length || removed.length) changes.push({ context, added, removed });
    }
    return changes;
}

function formatExportChange({ context, added, removed }: ExportChange): string {
    const shownAdded = added.slice(0, 20);
    const shownRemoved = removed.slice(0, 20 - shownAdded.length);
    const detail = [...(shownAdded.length ? [`+ ${shownAdded.join(', ')}`] : []), ...(shownRemoved.length ? [`− ${shownRemoved.join(', ')}`] : [])];
    const moreAdded = added.length - shownAdded.length;
    const moreRemoved = removed.length - shownRemoved.length;
    const omitted = [...(moreAdded ? [`${moreAdded} more added`] : []), ...(moreRemoved ? [`${moreRemoved} more removed`] : [])];
    if (omitted.length) detail.push(`… ${omitted.join(', ')}`);
    return `Exports (${context}): ${detail.join('; ')}.`;
}

function parsePort(value: string): number {
    const port = Number(value);
    if (!/^\d+$/.test(value) || port > 65535) throw new InvalidArgumentError('Expected a port number from 0 to 65535.');
    return port;
}

/** The Node.js error code (`ENOENT`, `EACCES`, `EADDRINUSE`…) of a system error. */
function errorCode(e: unknown): string | undefined {
    const code = typeof e === 'object' && e !== null && 'code' in e ? e.code : undefined;
    return typeof code === 'string' && /^E[A-Z]+$/.test(code) ? code : undefined;
}

const toPosix = (p: string): string => p.split(path.sep).join('/');
