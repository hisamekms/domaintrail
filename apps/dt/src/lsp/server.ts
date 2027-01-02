import { existsSync, readdirSync } from 'node:fs';
import * as path from 'node:path';
import { format } from 'node:util';
import {
    AbstractAstReflection,
    AstUtils,
    CstUtils,
    DefaultWorkspaceManager,
    DocumentState,
    URI,
    inject,
    isMultiReference,
    GrammarUtils,
    type AstNode,
    type CstNode,
    type FileSystemNode,
    type LangiumDocument,
    type LangiumSharedCoreServices,
} from 'langium';
import {
    AstNodeHoverProvider,
    DefaultDefinitionProvider,
    DefaultDocumentSymbolProvider,
    DefaultNodeKindProvider,
    DefaultReferencesProvider,
    DefaultRenameProvider,
    addCodeActionHandler,
    addCompletionHandler,
    addConfigurationChangeHandler,
    addDocumentHighlightHandler,
    addDocumentSymbolHandler,
    addDocumentUpdateHandler,
    addExecuteCommandHandler,
    addFileOperationHandler,
    addFindReferencesHandler,
    addFoldingRangeHandler,
    addFormattingHandler,
    addGoToDeclarationHandler,
    addGotoDefinitionHandler,
    addHoverHandler,
    addRenameHandler,
    addWorkspaceSymbolHandler,
    createDefaultModule,
    createDefaultSharedModule,
    type Formatter,
    type GoToLink,
    type LangiumServices,
    type LangiumSharedServices,
} from 'langium/lsp';
import { NodeFileSystem } from 'langium/node';
import {
    CodeActionKind,
    CompletionItemKind,
    DiagnosticSeverity,
    LocationLink,
    MessageType,
    ShowMessageNotification,
    SymbolKind,
    createConnection,
    type CodeAction,
    type CodeActionParams,
    type Connection,
    type Diagnostic as LspDiagnostic,
    type DefinitionParams,
    type DocumentSymbol,
    type InitializeParams,
    type Position,
    type Range,
    type ReferenceParams,
    type RenameParams,
    type TextEdit,
    type TextDocumentPositionParams,
    type WorkspaceEdit,
    type WorkspaceFolder,
} from 'vscode-languageserver/node';
import {
    analyzeDomain,
    ast,
    compareRenames,
    docComment,
    domainSyntaxError,
    DomainGeneratedModule,
    DomainModule,
    elementIdOf,
    expressionDeclarationKey,
    expressionReferences,
    formatDomain,
    isRenameDeclaration,
    LabelResolver,
    ModelIndex,
    renameExpressionReferences,
} from '@domaintrail/modeling';
import { docComment as stormingDocComment, EventStormingGeneratedModule, EventStormingModule, formatStorming, stormingAst } from '@domaintrail/storming';
import { analyze, DEFAULT_SOURCES, type Analysis } from '@domaintrail/analysis';
import { type Diagnostic, type SourceFile } from '@domaintrail/kernel';
import { CONFIG_FILES, ConfigError, defaultConfig, LOCAL_CONFIG_FILES, type ResolvedConfig } from '../config/config.js';

export interface LanguageServerOptions {
    /** Explicit `--root`: where to look for the config, instead of the client's workspace folder. */
    root?: string;
    /** Explicit `--config` file. */
    configPath?: string;
    /** Compare against this Git revision when publishing comparison diagnostics and offering cleanup. */
    base?: string;
}

/**
 * What the language server reads from the workspace, defined here on its side (ADR 0025): `cliDeps`
 * (`main.ts`) wires the adapters of `@domaintrail/workspace` in.
 */
export interface LanguageServerFiles {
    /** Resolves the configuration from `start` upwards, or from the explicit `configPath`; rejects with `ConfigError`. */
    loadConfig(opts: { start: string; configPath?: string }): Promise<ResolvedConfig>;
    /** Which files below `root` are sources, as `dt check` decides. */
    sourceScope(root: string, sources?: readonly string[], respectGitignore?: boolean): SourceScope;
    /** The sources below `root` (paths relative to it, sorted), as `dt check` finds them. */
    findDomainFiles(root: string, sources: readonly string[], respectGitignore: boolean): Promise<string[]>;
    /** The workspace .dt sources at a Git revision. */
    readBase(config: ResolvedConfig, ref: string): Promise<SourceFile[]>;
}

/** Whether `file` exists under exactly its name (a case variant on a case-insensitive file system is not it). */
function existsExactly(file: string): boolean {
    try {
        return existsSync(file) && readdirSync(path.dirname(file)).includes(path.basename(file));
    } catch {
        return false;
    }
}

/** Which files below a root are the workspace's sources. */
export interface SourceScope {
    /** Whether the directory `dir` (absolute, below the root) is walked. */
    includesDirectory(dir: string): boolean;
    /** Path of `file` (absolute) relative to the root, when it is one of the sources. */
    sourcePath(file: string): string | undefined;
}

/**
 * The workspace as `dt check` sees it: the config found from `--root`, else from the client's first workspace folder,
 * else from the current directory; its `sources` (and `.gitignore`, unless `respectGitignore` is false) decide which
 * files are loaded and checked. When no config file is found there, the first `.dt` document opened below that
 * directory whose own directory or a parent (up to it) has a config file makes that config the workspace instead (see
 * `NearestConfig`). There is one workspace per session.
 */
export class DomainWorkspace {
    config: ResolvedConfig = { ...defaultConfig(process.cwd()), tsOut: '', open: { port: 0, host: '' } };
    /** Where the config was searched from: the nearest config of a document is only searched up to it. */
    start = process.cwd();
    /** Whether the search found no config file, so that the nearest config of an opened document may replace it. */
    adoptable = false;
    private scope: SourceScope;

    constructor(
        private readonly options: LanguageServerOptions,
        private readonly deps: LanguageServerFiles,
    ) {
        this.scope = deps.sourceScope(this.config.root);
    }

    async resolve(folder: string | undefined, warn: (message: string) => void): Promise<void> {
        this.start = path.resolve(this.options.root ?? folder ?? process.cwd());
        try {
            this.config = await this.deps.loadConfig({ start: this.start, configPath: this.options.configPath });
            this.adoptable = !this.config.file && !this.config.localFile;
        } catch (e) {
            if (!(e instanceof ConfigError)) throw e;
            warn(`${e.message} (using the default sources ${DEFAULT_SOURCES.join(', ')} under ${this.start})`);
            this.config = { ...this.config, root: this.start };
        }
        this.scope = this.deps.sourceScope(this.config.root, this.config.sources, this.config.respectGitignore);
    }

    /**
     * Makes the config file `file` the workspace's (with its local override; a local override alone: read from its
     * directory). Returns false, after warning, when it is invalid.
     */
    async adopt(file: string, warn: (message: string) => void): Promise<boolean> {
        try {
            const local = (LOCAL_CONFIG_FILES as readonly string[]).includes(path.basename(file));
            this.config = await this.deps.loadConfig(local ? { start: path.dirname(file) } : { start: this.start, configPath: file });
        } catch (e) {
            if (!(e instanceof ConfigError)) throw e;
            warn(e.message);
            return false;
        }
        this.adoptable = false;
        this.scope = this.deps.sourceScope(this.config.root, this.config.sources, this.config.respectGitignore);
        return true;
    }

    /**
     * The config file nearest to `file`: in its directory or a parent, up to where the config was searched from (a
     * local override alone in a directory counts as its config file).
     */
    nearestConfig(file: string): string | undefined {
        const rel = path.relative(this.start, file);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
        for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
            for (const name of [...CONFIG_FILES, ...LOCAL_CONFIG_FILES]) {
                const candidate = path.join(dir, name);
                if (existsExactly(candidate)) return candidate;
            }
            if (dir === this.start || dir === path.dirname(dir)) return undefined;
        }
    }

    /** Path of a file relative to the root, when it is one of the workspace's sources. */
    sourcePath(uri: URI): string | undefined {
        return uri.scheme === 'file' ? this.scope.sourcePath(uri.fsPath) : undefined;
    }

    /** Directories walked when loading the workspace: those `dt check` walks. */
    includesDirectory(uri: URI): boolean {
        return this.scope.includesDirectory(uri.fsPath);
    }

    /** The sources of the workspace, as `dt check` finds them. */
    async files(): Promise<URI[]> {
        const { root, sources, respectGitignore } = this.config;
        return (await this.deps.findDomainFiles(root, sources, respectGitignore)).map((f) => URI.file(path.join(root, f)));
    }
}

/** Loads the files of the config's `sources` below its root, instead of every `.dt` file in the workspace folders. */
class DomainWorkspaceManager extends DefaultWorkspaceManager {
    private rootUri: string | undefined;

    constructor(
        services: LangiumSharedCoreServices,
        private readonly workspace: DomainWorkspace,
        private readonly warn: (message: string) => void,
    ) {
        super(services);
    }

    override initialize(params: InitializeParams): void {
        super.initialize(params);
        this.rootUri = params.workspaceFolders?.[0]?.uri ?? params.rootUri ?? undefined;
    }

    protected override async performStartup(_folders: WorkspaceFolder[]): Promise<LangiumDocument[]> {
        const folder = this.rootUri ? URI.parse(this.rootUri) : undefined;
        await this.workspace.resolve(folder?.scheme === 'file' ? folder.fsPath : undefined, this.warn);
        return super.performStartup([{ name: 'root', uri: URI.file(this.workspace.config.root).toString() }]);
    }

    override shouldIncludeEntry(entry: FileSystemNode): boolean {
        if (entry.isDirectory) return this.workspace.includesDirectory(entry.uri);
        return entry.isFile && this.serviceRegistry.hasServices(entry.uri) && this.workspace.sourcePath(entry.uri) !== undefined;
    }
}

/**
 * The nearest-config rule: when the workspace has no config file and a `.dt` document is opened below the directory
 * the config was searched from, the config file nearest to the document (see `DomainWorkspace.nearestConfig`) becomes
 * the workspace's: its sources are loaded instead, and the diagnostics of the files no longer in the workspace are
 * cleared. A document under another config file than the workspace's afterwards gets no diagnostics, and a warning
 * says so once per config file.
 */
class NearestConfig {
    private queue: Promise<void> = Promise.resolve();
    private readonly warned = new Set<string>();

    constructor(
        private readonly shared: LangiumSharedServices,
        private readonly workspace: DomainWorkspace,
        private readonly diagnostics: DiagnosticsPublisher,
        private readonly warn: (message: string) => void,
    ) {}

    opened(uri: URI): void {
        this.queue = this.queue.then(() => this.check(uri)).catch((e) => console.error(e));
    }

    private async check(uri: URI): Promise<void> {
        await this.shared.workspace.WorkspaceManager.ready;
        if (uri.scheme !== 'file' || !this.shared.ServiceRegistry.hasServices(uri)) return;
        const file = this.workspace.nearestConfig(uri.fsPath);
        if (!file || file === (this.workspace.config.file ?? this.workspace.config.localFile)) return;
        if (this.workspace.adoptable) {
            if (await this.workspace.adopt(file, this.warn)) await this.reload();
            return;
        }
        if (this.warned.has(file)) return;
        this.warned.add(file);
        const active = this.workspace.config.file ?? this.workspace.config.localFile ?? `${this.workspace.config.root} (no config file)`;
        this.warn(
            `${uri.fsPath} belongs to ${file}, not to the workspace of this session (${active}): its diagnostics are not computed. ` +
                `Open ${path.dirname(file)} as its own project to check it.`,
        );
    }

    /** Loads the workspace's sources, and unloads the other documents except open ones. */
    private async reload(): Promise<void> {
        const { LangiumDocuments, DocumentBuilder, TextDocuments, WorkspaceLock } = this.shared.workspace;
        const wanted = await this.workspace.files();
        const keep = new Set([...wanted.map((u) => u.toString()), ...TextDocuments.all().map((d) => d.uri)]);
        const deleted = LangiumDocuments.all
            .filter((d) => !keep.has(d.uri.toString()))
            .map((d) => d.uri)
            .toArray();
        const added = wanted.filter((u) => !LangiumDocuments.hasDocument(u));
        await WorkspaceLock.write((token) => DocumentBuilder.update(added, deleted, token));
        this.diagnostics.schedule();
    }
}

async function analyzeWorkspace(shared: LangiumSharedServices, workspace: DomainWorkspace) {
    const uriOf = new Map<string, string>();
    const sources = [];
    for (const doc of shared.workspace.LangiumDocuments.all) {
        const rel = workspace.sourcePath(doc.uri);
        if (rel === undefined || uriOf.has(rel)) continue;
        uriOf.set(rel, doc.uri.toString());
        sources.push({ path: rel, text: doc.textDocument.getText() });
    }
    // in the order `dt check` reads them (by code point), so that rules that keep the first of several agree (M025)
    sources.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const analysis = await analyze(sources, undefined, { warnOnStuckValues: workspace.config.rules.M070 !== 'off' });
    return { uriOf, analysis };
}

type CompareWorkspace = (analysis: Analysis) => Promise<ReturnType<typeof compareRenames>>;

/**
 * Publishes the diagnostics of `dt check`, computed by `analyze` over the workspace's sources (with the unsaved text of
 * open documents) after every build. Langium's own validation results are never sent.
 */
class DiagnosticsPublisher {
    private published = new Set<string>();
    private pending = false;
    private running: Promise<void> | undefined;

    constructor(
        private readonly shared: LangiumSharedServices,
        private readonly workspace: DomainWorkspace,
        private readonly connection: Connection,
        private readonly compare: CompareWorkspace,
    ) {}

    schedule(): void {
        this.pending = true;
        if (this.running) return;
        this.running = this.loop().finally(() => (this.running = undefined));
    }

    private async loop(): Promise<void> {
        while (this.pending) {
            this.pending = false;
            await this.publish();
        }
    }

    private async publish(): Promise<void> {
        const { uriOf, analysis } = await analyzeWorkspace(this.shared, this.workspace);
        const comparison = await this.compare(analysis);
        // every source gets a (possibly empty) list, so that a client sees each file checked
        const byUri = new Map<string, LspDiagnostic[]>([...uriOf.values()].map((uri) => [uri, []]));
        for (const d of [...analysis.diagnostics, ...analysis.policyBindingHints, ...(comparison?.diagnostics ?? [])]) {
            const uri = uriOf.get(d.file) ?? URI.file(path.resolve(this.workspace.config.root, d.file)).toString();
            byUri.set(uri, [
                ...(byUri.get(uri) ?? []),
                toLspDiagnostic(d, (file) => uriOf.get(file) ?? URI.file(path.resolve(this.workspace.config.root, file)).toString()),
            ]);
        }
        for (const uri of new Set([...this.published, ...byUri.keys()])) {
            await this.connection.sendDiagnostics({ uri, diagnostics: byUri.get(uri) ?? [] });
        }
        this.published = new Set(byUri.keys());
    }
}

/**
 * The hint is appended to the message as a second line, as `dt check` prints it: clients show the message (and agents
 * read it), while `relatedInformation` needs a location and is shown less prominently or not at all. `data` also carries
 * it on its own.
 */
export function toLspDiagnostic(d: Diagnostic, uriForFile?: (file: string) => string): LspDiagnostic {
    return {
        range: {
            start: { line: d.start.line - 1, character: d.start.column - 1 },
            end: { line: d.end.line - 1, character: d.end.column - 1 },
        },
        severity:
            d.severity === 'error'
                ? DiagnosticSeverity.Error
                : d.severity === 'warning'
                  ? DiagnosticSeverity.Warning
                  : d.code === 'M040'
                    ? DiagnosticSeverity.Hint
                    : DiagnosticSeverity.Information,
        code: d.code,
        source: 'dt',
        ...(d.related &&
            uriForFile && {
                relatedInformation: [
                    {
                        location: {
                            uri: uriForFile(d.related.file),
                            range: {
                                start: { line: d.related.start.line - 1, character: d.related.start.column - 1 },
                                end: { line: d.related.end.line - 1, character: d.related.end.column - 1 },
                            },
                        },
                        message: d.related.message,
                    },
                ],
            }),
        message: d.hint ? `${d.message}\nhint: ${d.hint}` : d.message,
        data: { ...(d.elementId ? { elementId: d.elementId } : {}), ...(d.hint ? { hint: d.hint } : {}) },
    };
}

/** What a declaration is called in hovers. */
function kindOf(node: AstNode): string | undefined {
    if (ast.isContext(node)) return node.shared ? 'shared context' : 'context';
    if (ast.isIdType(node)) return 'id';
    if (ast.isPrimitiveDecl(node)) return 'primitive';
    if (ast.isVerifiedDecl(node)) return 'verified';
    if (ast.isEnumDecl(node)) return 'enum';
    if (ast.isEnumValue(node)) return 'enum value';
    if (ast.isValueObject(node)) return 'value';
    if (ast.isFieldSet(node)) return 'field set';
    if (ast.isUnionDecl(node)) return 'union';
    if (ast.isVariant(node)) return 'variant';
    if (ast.isEntity(node)) return 'entity';
    if (ast.isAggregate(node)) return 'aggregate';
    if (ast.isState(node)) return 'state';
    if (ast.isCommand(node)) return `${node.reaction ? 'reaction ' : ''}${node.factory ? 'create ' : ''}command`;
    if (ast.isEventDecl(node)) return node.persistent ? 'persistent event' : 'event';
    if (ast.isErrorDecl(node)) return 'error';
    if (ast.isPolicy(node)) return 'policy';
    if (ast.isRuleDecl(node)) return 'rule';
    if (ast.isRuleParticipant(node)) return 'participant';
    if (ast.isField(node)) return 'field';
    if (ast.isOwnsField(node)) return 'owns';
    if (ast.isEventRoleField(node)) return 'event role';
    if (ast.isReferenceField(node)) return 'references';
    if (ast.isParameter(node)) return 'parameter';
    if (ast.isInvariant(node)) return 'invariant';
    if (ast.isRequirement(node)) return 'requirement';
    if (ast.isTermEntry(node)) return 'term';
    return undefined;
}

const cstText = (node: AstNode | undefined): string => node?.$cstNode?.text ?? '';

/**
 * Hover: kind, name (with type for fields), label, `///` description, the expression of an invariant or requirement,
 * what a verified type verifies (`of`, `for`, `errors`), the `changes` and `emits` entries of a command (the events with
 * their multiplicity and `when`) and the policies that run it, the reaction of a policy, and the policies that react to
 * an event.
 */
class DomainHoverProvider extends AstNodeHoverProvider {
    constructor(private readonly services: LangiumServices) {
        super(services);
    }

    protected override getAstNodeHoverContent(node: AstNode): string | undefined {
        const kind = kindOf(node);
        const name = 'name' in node && typeof node.name === 'string' ? node.name : undefined;
        if (!kind || !name) return undefined;
        const documents = this.services.shared.workspace.LangiumDocuments.all
            .map((d) => d.parseResult.value)
            .filter(ast.isModel)
            .toArray();
        const labels = new LabelResolver(new ModelIndex(documents));
        let title = `${kind} \`${name}\``;
        let label = 'label' in node && typeof node.label === 'string' ? node.label : undefined;
        let doc = docComment(node);
        if (ast.isContext(node)) {
            label = labels.contextLabel(name);
            doc = labels.contextDoc(name);
        } else if (ast.isField(node) || ast.isOwnsField(node) || ast.isReferenceField(node) || ast.isEventRoleField(node) || ast.isParameter(node)) {
            const target = ast.isReferenceField(node) || ast.isEventRoleField(node) ? ` -> ${node.target?.$refText}` : '';
            const unique = ast.isReferenceField(node) && node.unique ? ' unique' : '';
            const emitter =
                ast.isEventRoleField(node) && node.fromEmitter ? ` from emitter${node.emitterReference ? `.${node.emitterReference.$refText}` : ''}` : '';
            title = `${kind} \`${name}: ${cstText(node.type)}${cstText(node.multiplicity)}${target}${unique}${emitter}\``;
            label = labels.fieldLabel(node)?.label;
            doc = labels.fieldDoc(node);
        }
        const owner = ast.isContext(node)
            ? undefined
            : elementIdOf(ast.isState(node) || ast.isCommand(node) || ast.isContext(node.$container) ? node : node.$container);
        const lines = [`**${title}**${label ? ` ${label}` : ''}${owner ? ` — \`${owner}\`` : ''}`];
        if (doc) lines.push(doc);
        if (ast.isInvariant(node) && node.expr) lines.push(`\`\`\`dt\n{ ${cstText(node.expr)} }\n\`\`\``);
        if (ast.isCommand(node) && node.changes.length) lines.push(`\`\`\`dt\nchanges ${node.changes.map((c) => c.field).join(', ')}\n\`\`\``);
        if (ast.isCommand(node) && node.emits.length) lines.push(`\`\`\`dt\nemits ${node.emits.map(cstText).join(', ')}\n\`\`\``);
        if (ast.isVerifiedDecl(node)) {
            const errors = node.errors.length ? ` errors ${node.errors.map((e) => e.$refText).join(', ')}` : '';
            lines.push(
                `\`\`\`dt\nof ${cstText(node.base)}${node.context ? ` for ${cstText(node.context)}${node.contextOptional ? '?' : ''}` : ''}${errors}\n\`\`\``,
            );
        }
        if (ast.isRequirement(node)) lines.push(`\`\`\`dt\n${node.expr ? `{ ${cstText(node.expr)} } ` : ''}else ${node.error?.$refText ?? ''}\n\`\`\``);
        if (ast.isRuleDecl(node)) lines.push(`\`\`\`dt\nfor ${node.participants.map(cstText).join(', ')}\n${node.clauses.map(cstText).join('\n')}\n\`\`\``);
        if (ast.isPolicy(node)) {
            lines.push(
                `\`\`\`dt\nwhen ${node.event.$refText} -> ${node.aggregate.$refText}.${node.command.$refText}${node.binding ? ` ${cstText(node.binding)}` : ''}\n\`\`\``,
            );
            lines.push('After the event, the command is run — eventually, by any mechanism.');
        }
        const policies = ast.isCommand(node) || ast.isEventDecl(node) ? this.policiesOf(node) : [];
        if (ast.isCommand(node) && node.reaction && policies.length) {
            lines.push(
                `${node.label || node.name} runs only as the reaction of ${policies.map((p) => `\`${p.$container.name}.${p.name}\``).join(', ')}; nobody starts it directly.`,
            );
        } else if (policies.length) {
            const what = ast.isCommand(node) ? 'Run by' : 'Reacted to by';
            lines.push(
                `${what} ${policies.map((p) => `policy \`${p.$container.name}.${p.name}\`${ast.isCommand(node) ? ` (when ${p.event.$refText})` : ` (-> ${p.aggregate.$refText}.${p.command.$refText})`}`).join(', ')}`,
            );
        }
        return lines.join('\n\n');
    }

    /** The policies that run a command or react to an event, in any file. */
    private policiesOf(node: ast.Command | ast.EventDecl): ast.Policy[] {
        const all = this.services.shared.workspace.LangiumDocuments.all
            .map((d) => d.parseResult.value)
            .filter(ast.isModel)
            .flatMap((m) => m.contexts.flatMap((c) => c.elements.filter(ast.isPolicy)))
            .toArray();
        return all.filter((p) => (ast.isCommand(node) ? p.command.ref === node : p.event.ref === node));
    }
}

/** Declarations shown in the outline (names inside expressions and terms are not declarations). */
const isOutlined = (node: AstNode): boolean => !ast.isNameRef(node) && !ast.isLambdaParam(node) && !ast.isTermEntry(node) && kindOf(node) !== undefined;

class DomainDocumentSymbolProvider extends DefaultDocumentSymbolProvider {
    protected override getSymbol(document: LangiumDocument, node: AstNode): DocumentSymbol[] {
        if (!ast.isModel(node) && !isOutlined(node)) return [];
        return super.getSymbol(document, node);
    }
}

class DomainNodeKindProvider extends DefaultNodeKindProvider {
    override getSymbolKind(node: AstNode): SymbolKind {
        if (ast.isContext(node)) return SymbolKind.Namespace;
        if (ast.isAggregate(node) || ast.isEntity(node)) return SymbolKind.Class;
        if (ast.isValueObject(node) || ast.isFieldSet(node) || ast.isVariant(node) || ast.isErrorDecl(node)) return SymbolKind.Struct;
        if (ast.isIdType(node) || ast.isPrimitiveDecl(node) || ast.isVerifiedDecl(node) || ast.isUnionDecl(node)) return SymbolKind.TypeParameter;
        if (ast.isEnumDecl(node)) return SymbolKind.Enum;
        if (ast.isEnumValue(node) || ast.isState(node)) return SymbolKind.EnumMember;
        if (ast.isEventDecl(node) || stormingAst.isEsEvent(node)) return SymbolKind.Event;
        if (ast.isPolicy(node) || stormingAst.isEsPolicy(node)) return SymbolKind.Interface;
        if (ast.isCommand(node) || stormingAst.isEsCommand(node)) return SymbolKind.Method;
        if (stormingAst.isEsStorming(node) || stormingAst.isEsStage(node)) return SymbolKind.Namespace;
        if (stormingAst.isEsAggregate(node)) return SymbolKind.Class;
        if (stormingAst.isEsTimeline(node) || stormingAst.isEsGroup(node)) return SymbolKind.Array;
        if (stormingAst.isEsActor(node) || stormingAst.isEsExternal(node) || stormingAst.isEsReadModel(node)) return SymbolKind.Object;
        if (stormingAst.isEsHotspot(node)) return SymbolKind.Key;
        if (ast.isParameter(node) || ast.isRuleParticipant(node)) return SymbolKind.Variable;
        if (ast.isInvariant(node) || ast.isRequirement(node) || ast.isRuleDecl(node)) return SymbolKind.Boolean;
        return SymbolKind.Field;
    }

    override getCompletionItemKind(node: AstNode): CompletionItemKind {
        if (ast.isAggregate(node) || ast.isEntity(node)) return CompletionItemKind.Class;
        if (ast.isValueObject(node) || ast.isFieldSet(node) || ast.isErrorDecl(node)) return CompletionItemKind.Struct;
        if (ast.isEnumDecl(node)) return CompletionItemKind.Enum;
        if (ast.isState(node)) return CompletionItemKind.EnumMember;
        if (ast.isEventDecl(node) || stormingAst.isEsEvent(node)) return CompletionItemKind.Event;
        if (stormingAst.isEsDeclaration(node)) return CompletionItemKind.Reference;
        return CompletionItemKind.TypeParameter;
    }
}

const IDENTIFIER = /^[_a-zA-Z][\w_]*$/;

const sameStart = (a: Range, b: Range) => a.start.line === b.start.line && a.start.character === b.start.character;

function declarationPath(node: AstNode): string[] {
    const path: string[] = [];
    for (let current: AstNode | undefined = node; current && isRenameDeclaration(current); current = current.$container) path.unshift(current.name);
    return path;
}

interface RenameReference {
    source: LangiumDocument;
    range: Range;
    target: AstNode;
}

/** Include path qualifiers and references resolved by the expression checker or the storming link. */
async function declarationReferences(documents: LangiumDocument[]): Promise<RenameReference[]> {
    const models = documents.map((doc) => doc.parseResult.value).filter(ast.isModel);
    const index = new ModelIndex(models);
    const references: RenameReference[] = [];
    const byUri = new Map(documents.map((doc) => [doc.uri.toString(), doc]));
    const declared = new Map<string, AstNode>();
    const segmentsOf = (node: CstNode) =>
        CstUtils.flattenCst(node)
            .filter((leaf) => !leaf.hidden && leaf.text !== '.')
            .toArray();
    for (const source of documents) {
        for (const node of AstUtils.streamAllContents(source.parseResult.value)) {
            if (isRenameDeclaration(node) || ast.isEnumValue(node)) declared.set(expressionDeclarationKey(node), node);
            if (stormingAst.isEsRefClause(node)) {
                const path = GrammarUtils.findNodeForProperty(node.$cstNode, 'path');
                if (!path) continue;
                const segments = segmentsOf(path);
                const [contextName, elementName, commandName] = segments.map((leaf) => leaf.text);
                const context = index.fragments.find((f) => f.name === contextName);
                const element = index.lookup(`${contextName}.${elementName}`);
                if (!context || !element) continue;
                const command = ast.isAggregate(element)
                    ? element.members
                          .flatMap((member) => (ast.isKind(member) ? member.members.filter(ast.isCommand) : ast.isCommand(member) ? [member] : []))
                          .find((c) => c.name === commandName)
                    : undefined;
                const owner = node.$container;
                const valid =
                    segments.length === 3
                        ? stormingAst.isEsCommand(owner) && command
                        : segments.length === 2 &&
                          ((stormingAst.isEsAggregate(owner) && ast.isAggregate(element)) || (stormingAst.isEsEvent(owner) && ast.isEventDecl(element)));
                if (!valid) continue;
                references.push({ source, range: segments[0].range, target: context }, { source, range: segments[1].range, target: element });
                if (command) references.push({ source, range: segments[2].range, target: command });
            }
            for (const { reference } of AstUtils.streamReferences(node)) {
                if (isMultiReference(reference) || !reference.ref || !reference.$refNode) continue;
                const segments = segmentsOf(reference.$refNode);
                let owner = reference.ref.$container;
                for (const segment of segments.slice(0, -1).reverse()) {
                    while (owner && (!isRenameDeclaration(owner) || owner.name !== segment.text)) owner = owner.$container;
                    if (!owner) break;
                    references.push({ source, range: segment.range, target: owner });
                    owner = owner.$container;
                }
            }
        }
    }

    const analysis = await analyzeDomain(
        documents.filter((doc) => ast.isModel(doc.parseResult.value)).map((doc) => ({ path: doc.uri.toString(), text: doc.textDocument.getText() })),
    );
    for (const ref of renameExpressionReferences(analysis.expressionFacts.values())) {
        const source = byUri.get(ref.at.file);
        const target = ref.target
            ? declared.get(JSON.stringify([ref.target.file, ref.target.start.line, ref.target.start.column, ref.target.end.line, ref.target.end.column]))
            : index.fragments.find((f) => f.name === ref.context);
        if (!source || !target) continue;
        const range = {
            start: { line: ref.at.start.line - 1, character: ref.at.start.column - 1 },
            end: { line: ref.at.end.line - 1, character: ref.at.end.column - 1 },
        };
        references.push({ source, range, target });
    }
    return references;
}

class DomainDefinitionProvider extends DefaultDefinitionProvider {
    constructor(private readonly services: LangiumServices) {
        super(services);
    }

    protected override async collectLocationLinks(leaf: CstNode, params: DefinitionParams) {
        if (!ast.isMatchCase(leaf.astNode) && !ast.isMemberAccess(leaf.astNode)) return super.collectLocationLinks(leaf, params);
        const references = await declarationReferences(this.services.shared.workspace.LangiumDocuments.all.toArray());
        const document = AstUtils.getDocument(leaf.astNode);
        const links = references.flatMap(({ source, range, target }) => {
            if (source !== document || !sameStart(range, leaf.range) || !ast.isEnumValue(target)) return [];
            const name = GrammarUtils.findNodeForProperty(target.$cstNode, 'name');
            return name ? [LocationLink.create(AstUtils.getDocument(target).textDocument.uri, target.$cstNode!.range, name.range, range)] : [];
        });
        return links.length ? links : super.collectLocationLinks(leaf, params);
    }
}

class DomainReferencesProvider extends DefaultReferencesProvider {
    constructor(private readonly services: LangiumServices) {
        super(services);
    }

    override async findReferences(document: LangiumDocument, params: ReferenceParams) {
        const node = CstUtils.findDeclarationNodeAtOffset(
            document.parseResult.value.$cstNode,
            document.textDocument.offsetAt(params.position),
            this.grammarConfig.nameRegexp,
        );
        if (!node || (!ast.isEnumValue(node.astNode) && !ast.isMatchCase(node.astNode) && !ast.isMemberAccess(node.astNode)))
            return super.findReferences(document, params);
        const references = await declarationReferences(this.services.shared.workspace.LangiumDocuments.all.toArray());
        const nameNode = ast.isEnumValue(node.astNode) && GrammarUtils.findNodeForProperty(node.astNode.$cstNode, 'name');
        const target =
            nameNode && sameStart(nameNode.range, node.range)
                ? node.astNode
                : references.find(({ source, range, target }) => ast.isEnumValue(target) && source === document && sameStart(range, node.range))?.target;
        if (!target) return super.findReferences(document, params);
        const uses = references.flatMap(({ source, range, target: declaration }) => (target === declaration ? [{ uri: source.textDocument.uri, range }] : []));
        const name = GrammarUtils.findNodeForProperty(target.$cstNode, 'name');
        if (params.context.includeDeclaration && name) uses.push({ uri: AstUtils.getDocument(target).textDocument.uri, range: name.range });
        return uses;
    }
}

/**
 * Renames linked declarations, including common aggregate references and event roles used in correlation.
 * A qualified reference (`Sales.Order`) keeps its context.
 */
class DomainRenameProvider extends DefaultRenameProvider {
    constructor(private readonly services: LangiumServices) {
        super(services);
    }

    override async rename(document: LangiumDocument, params: RenameParams): Promise<WorkspaceEdit | undefined> {
        if (!IDENTIFIER.test(params.newName)) return undefined;
        const rename = await this.renameSites(document, params.position);
        if (!rename) return undefined;
        const tracking = rename.targets.filter(isRenameDeclaration);
        if (tracking.some((target) => target.name === params.newName)) return undefined;
        const clauseOwner = tracking.some((target) => target.rename) ? undefined : (tracking.find((target) => target === rename.invoked) ?? tracking[0]);
        const ownerDocument = clauseOwner && AstUtils.getDocument(clauseOwner);
        const ownerName = clauseOwner && GrammarUtils.findNodeForProperty(clauseOwner.$cstNode, 'name');
        if (rename.targets.some(ast.isReferenceField) && ['application', 'id'].includes(params.newName)) return undefined;
        const changes: Record<string, TextEdit[]> = {};
        const seen = new Set<string>();
        for (const { source, range } of rename.sites) {
            const uri = source.uri.toString();
            const key = `${uri}:${range.start.line}:${range.start.character}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const insertClause = ownerDocument === source && ownerName && sameStart(ownerName.range, range);
            const newText = insertClause ? `${params.newName} renamed from ${clauseOwner!.name}` : params.newName;
            (changes[uri] ??= []).push({ range, newText });
        }
        for (const target of tracking) {
            for (const node of AstUtils.streamAllContents(target).filter(isRenameDeclaration)) {
                const clause = node.rename;
                if (!clause) continue;
                const parent = declarationPath(node).slice(0, -1);
                const previous = clause.kind === 'moved' ? clause.source : [...parent, clause.source].join('.');
                const renamedParent = parent.with(declarationPath(target).length - 1, params.newName).join('.');
                const lastDot = previous.lastIndexOf('.');
                const sameParent = previous.slice(0, lastDot) === renamedParent;
                if (sameParent === (clause.kind === 'renamed')) continue;
                const sourceNode = GrammarUtils.findNodeForProperty(clause.$cstNode, 'source')!;
                const keyword = GrammarUtils.findNodeForProperty(clause.$cstNode, 'kind')!;
                const edits = (changes[AstUtils.getDocument(node).uri.toString()] ??= []);
                edits.push({ range: keyword.range, newText: sameParent ? 'renamed' : 'moved' });
                if (sameParent) {
                    for (const token of CstUtils.flattenCst(sourceNode).filter((leaf) => !leaf.hidden && leaf.end < sourceNode.end))
                        edits.push({ range: token.range, newText: '' });
                } else {
                    edits.push({ range: { start: sourceNode.range.start, end: sourceNode.range.start }, newText: previous.slice(0, lastDot + 1) });
                }
            }
        }
        return { changes };
    }

    override async prepareRename(document: LangiumDocument, params: TextDocumentPositionParams): Promise<Range | undefined> {
        return (await this.renameSites(document, params.position))?.range;
    }

    private async renameSites(document: LangiumDocument, position: Position) {
        const leaf = this.leafAt(document, position);
        if (!leaf) return undefined;
        const documents = this.services.shared.workspace.LangiumDocuments;
        const fieldOf = (node: AstNode): node is ast.ReferenceField | ast.EventRoleField | ast.RuleParticipant =>
            ast.isRuleParticipant(node) || ast.isEventRoleField(node) || (ast.isReferenceField(node) && ast.isAggregate(node.$container));
        if (ast.isRenameClause(leaf.astNode)) return undefined;
        let targets = new Set(this.targets(document, position));
        let supplemental: Awaited<ReturnType<typeof declarationReferences>> | undefined;
        if (!targets.size || AstUtils.streamReferences(leaf.astNode).some(({ reference }) => reference.$refNode?.text.includes('.'))) {
            supplemental = await declarationReferences(documents.all.toArray());
            const reference = supplemental.find(({ source, range }) => source === document && sameStart(range, leaf.range));
            if (reference) targets = new Set([reference.target]);
        }
        const invoked = [...targets].find((target) => target === leaf.astNode);
        let expressionUses: ReturnType<typeof expressionReferences> | undefined;
        const domainDocuments = documents.all.filter((doc) => ast.isModel(doc.parseResult.value)).toArray();
        const syntaxOk = domainDocuments.every((doc) => domainSyntaxError(doc.parseResult) === undefined);
        const fieldUses = (names: ReadonlySet<string>) => expressionReferences(domainDocuments, names);
        if (
            !targets.size &&
            (ast.isNameRef(leaf.astNode) || ast.isMemberAccess(leaf.astNode) || ast.isMatchCase(leaf.astNode) || ast.isWhenCase(leaf.astNode))
        ) {
            if (!syntaxOk) return undefined;
            expressionUses = fieldUses(new Set([leaf.text]));
            const use = expressionUses.find((use) => use.document === document && use.token.offset === leaf.offset);
            if (use?.declarations?.size === 1) {
                const key = [...use.declarations][0];
                targets = new Set(
                    documents.all
                        .flatMap((doc) => AstUtils.streamAllContents(doc.parseResult.value))
                        .filter((node) => fieldOf(node) && expressionDeclarationKey(node) === key),
                );
            }
        }
        if (!targets.size) return undefined;
        const ref = AstUtils.streamReferences(leaf.astNode)
            .map((r) => r.reference.$refNode)
            .find((n) => !!n && n.offset <= leaf.offset && leaf.end <= n.end);
        const isQualifier = supplemental?.some(({ source, range }) => source === document && sameStart(range, leaf.range));
        const range = isQualifier ? leaf.range : lastSegment(document, (ref ?? leaf).range);
        const sites: { source: LangiumDocument; range: Range }[] = [];
        if ([...targets].some(ast.isContext)) {
            const names = new Set([...targets].filter(ast.isContext).map(({ name }) => name));
            for (const doc of domainDocuments)
                for (const context of ast.isModel(doc.parseResult.value) ? doc.parseResult.value.contexts : [])
                    if (names.has(context.name)) targets.add(context);
        }
        for (const target of targets) {
            for (const reference of this.references.findReferences(target, { includeDeclaration: true })) {
                const source = documents.getDocument(reference.sourceUri);
                if (!source) return undefined;
                const referenceLeaf = this.leafAt(source, reference.segment.range.start);
                // An emitter reference can denote the same named field on several emitting aggregates.
                if (referenceLeaf && ast.isEventRoleField(referenceLeaf.astNode)) {
                    for (const sibling of this.targets(source, reference.segment.range.start)) targets.add(sibling);
                }
                sites.push({ source, range: lastSegment(source, reference.segment.range) });
            }
        }
        if ([...targets].some((target) => isRenameDeclaration(target) || ast.isEnumValue(target))) {
            for (const { source, range, target } of supplemental ?? (await declarationReferences(documents.all.toArray()))) {
                if (targets.has(target) || (ast.isContext(target) && [...targets].some((t) => ast.isContext(t) && t.name === target.name)))
                    sites.push({ source, range });
            }
            for (const target of targets) {
                const name = GrammarUtils.findNodeForProperty(target.$cstNode, 'name');
                if (name) sites.push({ source: AstUtils.getDocument(target), range: name.range });
            }
        }
        const fields = [...targets].filter(fieldOf);
        if (fields.length) {
            const names = new Set(fields.map((field) => field.name));
            if (!syntaxOk) return undefined;
            for (const doc of domainDocuments) {
                for (const node of AstUtils.streamAllContents(doc.parseResult.value)) {
                    if (ast.isPolicyBinding(node) && [node.targetField, node.eventField].some((r) => r && names.has(r.$refText) && !r.ref)) return undefined;
                    if (ast.isEventRoleField(node) && node.emitterReference && names.has(node.emitterReference.$refText) && !node.emitterReference.items.length)
                        return undefined;
                }
            }
            const keys = new Set(fields.map(expressionDeclarationKey));
            for (const use of expressionUses ?? fieldUses(names)) {
                if (!use.declarations || use.declarations.has(undefined)) return undefined;
                const matches = [...use.declarations].filter((key) => key !== undefined && keys.has(key));
                if (matches.length && matches.length !== use.declarations.size) {
                    return undefined;
                }
                if (matches.length) sites.push({ source: use.document, range: use.token.range });
            }
            for (const field of fields.filter(ast.isReferenceField)) {
                for (const change of AstUtils.streamAllContents(field.$container).filter(ast.isChange)) {
                    if (change.field?.split('.')[0] !== field.name) continue;
                    const node = GrammarUtils.findNodeForProperty(change.$cstNode, 'field');
                    const name = node && CstUtils.flattenCst(node).find((token) => !token.hidden);
                    if (!name) return undefined;
                    sites.push({ source: AstUtils.getDocument(field), range: name.range });
                }
            }
        }
        const ordered = [...targets].sort(
            (a, b) =>
                AstUtils.getDocument(a).uri.toString().localeCompare(AstUtils.getDocument(b).uri.toString()) ||
                (a.$cstNode?.offset ?? 0) - (b.$cstNode?.offset ?? 0),
        );
        return { range, sites, targets: ordered, invoked };
    }

    private leafAt(document: LangiumDocument, position: Position) {
        const root = document.parseResult.value.$cstNode;
        return CstUtils.findDeclarationNodeAtOffset(root, document.textDocument.offsetAt(position), this.grammarConfig.nameRegexp);
    }

    private targets(document: LangiumDocument, position: Position): AstNode[] {
        const leaf = this.leafAt(document, position);
        return leaf
            ? this.references
                  .findDeclarations(leaf)
                  .filter(
                      (target) =>
                          isRenameDeclaration(target) ||
                          ast.isEnumValue(target) ||
                          ast.isRuleParticipant(target) ||
                          ast.isEventRoleField(target) ||
                          (ast.isReferenceField(target) && ast.isAggregate(target.$container)),
                  )
            : [];
    }
}

/**
 * Document formatting: the whole file as `dt fmt` writes it, as one edit; nothing for a file with syntax errors. A range
 * is formatted as the whole file, since the layout of a line depends on its block; there is no on-type formatting.
 */
class DomainFormatter implements Formatter {
    constructor(private readonly format: (text: string) => string) {}

    formatDocument(document: LangiumDocument): TextEdit[] {
        if (domainSyntaxError(document.parseResult) !== undefined) return [];
        const text = document.textDocument.getText();
        const formatted = this.format(text);
        if (formatted === text) return [];
        return [{ range: { start: { line: 0, character: 0 }, end: document.textDocument.positionAt(text.length) }, newText: formatted }];
    }

    formatDocumentRange(document: LangiumDocument): TextEdit[] {
        return this.formatDocument(document);
    }

    formatDocumentOnType(): TextEdit[] {
        return [];
    }

    get formatOnTypeOptions(): undefined {
        return undefined;
    }
}

/** What a `.dtes` declaration is called in hovers. */
function stormingKindOf(node: AstNode): string | undefined {
    if (stormingAst.isEsStorming(node)) return 'storming';
    if (stormingAst.isEsEvent(node)) return 'event';
    if (stormingAst.isEsActor(node)) return 'actor';
    if (stormingAst.isEsExternal(node)) return 'external';
    if (stormingAst.isEsCommand(node)) return 'command';
    if (stormingAst.isEsPolicy(node)) return 'policy';
    if (stormingAst.isEsAggregate(node)) return 'aggregate';
    if (stormingAst.isEsReadModel(node)) return 'read model';
    if (stormingAst.isEsHotspot(node)) return 'hotspot';
    if (stormingAst.isEsTimeline(node)) return node.exception ? 'exception' : 'timeline';
    if (stormingAst.isEsGroup(node)) return 'group';
    if (stormingAst.isEsStage(node)) return 'stage';
    return undefined;
}

/** Hover in a `.dtes` file: kind, ID, label, `///` description, the storming, and the `.dt` `ref` as written. */
class StormingHoverProvider extends AstNodeHoverProvider {
    protected override getAstNodeHoverContent(node: AstNode): string | undefined {
        const kind = stormingKindOf(node);
        if (!kind || !(stormingAst.isEsDeclaration(node) || stormingAst.isEsStorming(node))) return undefined;
        const storming = stormingAst.isEsStorming(node) ? undefined : AstUtils.getContainerOfType(node, stormingAst.isEsStorming);
        const lines = [`**${kind} \`${node.name}\`**${node.label ? ` ${node.label}` : ''}${storming ? ` — storming \`${storming.name}\`` : ''}`];
        const doc = stormingDocComment(node);
        if (doc) lines.push(doc);
        const refs = stormingAst.isEsNode(node) ? node.clauses.filter(stormingAst.isEsRefClause) : [];
        if (refs.length) lines.push(`\`\`\`dtes\n${refs.map((r) => `ref ${r.path}`).join('\n')}\n\`\`\``);
        return lines.join('\n\n');
    }
}

/**
 * Go to definition in a `.dtes` file: local references through Langium's linking, and each segment of a `.dt` `ref`
 * (`Sales.Order.place`) to what it names in the `.dt` files: the context, the element, the command of the aggregate.
 */
class StormingDefinitionProvider extends DefaultDefinitionProvider {
    constructor(private readonly services: LangiumServices) {
        super(services);
    }

    protected override findLinks(source: CstNode): GoToLink[] {
        const clause = source.astNode;
        if (!stormingAst.isEsRefClause(clause)) return super.findLinks(source);
        const path = clause.$cstNode && GrammarUtils.findNodeForProperty(clause.$cstNode, 'path');
        const names = path
            ? CstUtils.flattenCst(path)
                  .filter((n) => !n.hidden && n.text !== '.')
                  .toArray()
            : [];
        const segment = names.findIndex((n) => n.offset === source.offset);
        if (segment < 0) return [];
        const models = this.services.shared.workspace.LangiumDocuments.all
            .map((d) => d.parseResult.value)
            .filter(ast.isModel)
            .toArray();
        const index = new ModelIndex(models);
        const [ctx, element, command] = names.map((n) => n.text);
        let target: AstNode | undefined;
        if (segment === 0) target = index.fragments.find((c) => c.name === ctx);
        else {
            const el = index.lookup(`${ctx}.${element}`);
            target = segment === 1 ? el : el && ast.isAggregate(el) ? el.members.filter(ast.isCommand).find((c) => c.name === command) : undefined;
        }
        const targetName = target?.$cstNode && GrammarUtils.findNodeForProperty(target.$cstNode, 'name');
        const targetDocument = target && AstUtils.getDocument(target);
        return targetName && targetDocument ? [{ source, target: targetName, targetDocument }] : [];
    }
}

/** The range of the last identifier in `range` (the name in `Context.Name`). */
function lastSegment(document: LangiumDocument, range: Range): Range {
    const text = document.textDocument.getText(range);
    const m = /[_a-zA-Z][\w_]*$/.exec(text);
    if (!m || m.index === 0) return range;
    const start = document.textDocument.positionAt(document.textDocument.offsetAt(range.start) + m.index);
    return { start, end: range.end };
}

/**
 * The AST of both languages for the services they share (the index, the linker, the documents): Modeling's and
 * Storming's grammars are two Langium projects (ADR 0027: one per context), each with its own generated reflection, and
 * Storming's types all start with `Es`, so they never collide.
 */
class DomainTrailAstReflection extends AbstractAstReflection {
    override readonly types = { ...new ast.DomainAstReflection().types, ...new stormingAst.EventStormingAstReflection().types };
}

export function createDomainLspServices(connection: Connection, options: LanguageServerOptions, files: LanguageServerFiles) {
    const workspace = new DomainWorkspace(options, files);
    const warn = (message: string) => void connection.sendNotification(ShowMessageNotification.type, { type: MessageType.Warning, message });
    const shared = inject(
        createDefaultSharedModule({ connection, ...NodeFileSystem }),
        { AstReflection: () => new DomainTrailAstReflection() },
        {
            workspace: { WorkspaceManager: (s: LangiumSharedServices) => new DomainWorkspaceManager(s, workspace, warn) },
            lsp: { NodeKindProvider: () => new DomainNodeKindProvider() },
        },
    );
    let lastComparisonError: string | undefined;
    const compare: CompareWorkspace = async (analysis) => {
        if (options.base === undefined || !analysis.syntaxOk) return undefined;
        try {
            const base = await analyzeDomain(await files.readBase(workspace.config, options.base));
            if (!base.syntaxOk) throw new Error(`The model at '${options.base}' has syntax errors and cannot be compared.`);
            lastComparisonError = undefined;
            return compareRenames(base, analysis, options.base);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (message !== lastComparisonError) warn(message);
            lastComparisonError = message;
            return undefined;
        }
    };
    const getCodeActions = async (document: LangiumDocument, params: CodeActionParams): Promise<CodeAction[]> => {
        const file = workspace.sourcePath(document.uri);
        const requested = params.context.diagnostics.filter((d) => d.code === 'M059');
        if (file === undefined || !requested.length) return [];
        const { analysis } = await analyzeWorkspace(shared, workspace);
        const comparison = await compare(analysis);
        return (comparison?.stale ?? []).flatMap(({ at, offset, end, text }) => {
            if (at.file !== file) return [];
            const range = { start: document.textDocument.positionAt(offset), end: document.textDocument.positionAt(end) };
            const diagnostic = requested.find((d) => d.range.end.line === range.end.line && d.range.end.character === range.end.character);
            return diagnostic
                ? [
                      {
                          title: 'Remove stale comparison clause',
                          kind: CodeActionKind.QuickFix,
                          diagnostics: [diagnostic],
                          edit: { changes: { [document.uri.toString()]: [{ range, newText: text }] } },
                      },
                  ]
                : [];
        });
    };
    const Domain = inject(createDefaultModule({ shared }), DomainGeneratedModule, DomainModule, {
        lsp: {
            HoverProvider: (s: LangiumServices) => new DomainHoverProvider(s),
            DocumentSymbolProvider: (s: LangiumServices) => new DomainDocumentSymbolProvider(s),
            RenameProvider: (s: LangiumServices) => new DomainRenameProvider(s),
            DefinitionProvider: (s: LangiumServices) => new DomainDefinitionProvider(s),
            ReferencesProvider: (s: LangiumServices) => new DomainReferencesProvider(s),
            ...(options.base !== undefined && { CodeActionProvider: () => ({ getCodeActions }) }),
            Formatter: () => new DomainFormatter(formatDomain),
        },
    });
    shared.ServiceRegistry.register(Domain);
    const EventStorming = inject(createDefaultModule({ shared }), EventStormingGeneratedModule, EventStormingModule, {
        lsp: {
            HoverProvider: (s: LangiumServices) => new StormingHoverProvider(s),
            DefinitionProvider: (s: LangiumServices) => new StormingDefinitionProvider(s),
            RenameProvider: (s: LangiumServices) => new DomainRenameProvider(s),
            Formatter: () => new DomainFormatter(formatStorming),
        },
    });
    shared.ServiceRegistry.register(EventStorming);
    return { shared, Domain, EventStorming, workspace, warn, compare };
}

/**
 * Starts the language server on `connection` (stdio by default). Like Langium's `startLanguageServer`, but with the
 * diagnostics of `dt check` instead of Langium's validation, and without the features the language does not provide.
 */
export function startLanguageServer(
    options: LanguageServerOptions,
    files: LanguageServerFiles,
    connection: Connection = createConnection(process.stdin, process.stdout),
) {
    // stdout carries the protocol: anything logged goes to the client instead.
    console.log = console.info = (...args: unknown[]) => connection.console.log(format(...args));
    const { shared, workspace, warn, compare } = createDomainLspServices(connection, options, files);
    const diagnostics = new DiagnosticsPublisher(shared, workspace, connection, compare);
    shared.workspace.DocumentBuilder.onBuildPhase(DocumentState.IndexedReferences, () => diagnostics.schedule());
    const nearest = new NearestConfig(shared, workspace, diagnostics, warn);
    shared.workspace.TextDocuments.onDidOpen((e) => nearest.opened(URI.parse(e.document.uri)));

    addDocumentUpdateHandler(connection, shared);
    addFileOperationHandler(connection, shared);
    addCompletionHandler(connection, shared);
    addFindReferencesHandler(connection, shared);
    addDocumentSymbolHandler(connection, shared);
    addGotoDefinitionHandler(connection, shared);
    addGoToDeclarationHandler(connection, shared);
    addDocumentHighlightHandler(connection, shared);
    addFoldingRangeHandler(connection, shared);
    addFormattingHandler(connection, shared);
    addRenameHandler(connection, shared);
    addCodeActionHandler(connection, shared, DocumentState.IndexedReferences);
    addHoverHandler(connection, shared);
    addWorkspaceSymbolHandler(connection, shared);
    addExecuteCommandHandler(connection, shared);
    addConfigurationChangeHandler(connection, shared);
    connection.onInitialize((params) => shared.lsp.LanguageServer.initialize(params));
    connection.onInitialized((params) => shared.lsp.LanguageServer.initialized(params));
    shared.workspace.TextDocuments.listen(connection);
    connection.listen();
    return { shared, workspace, connection };
}
