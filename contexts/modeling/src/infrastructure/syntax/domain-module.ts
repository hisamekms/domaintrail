import {
    AstUtils,
    type AstNodeLocator,
    type LangiumDocuments,
    DefaultScopeComputation,
    DefaultScopeProvider,
    DefaultTokenBuilder,
    type GrammarAST,
    EmptyFileSystem,
    createDefaultCoreModule,
    createDefaultSharedCoreModule,
    inject,
    type AstNode,
    type AstNodeDescription,
    type LangiumCoreServices,
    type LangiumDocument,
    type LangiumSharedCoreServices,
    type ReferenceInfo,
    type Scope,
} from 'langium';
import {
    Aggregate,
    Command,
    Context,
    State,
    isAggregate,
    isAllowClause,
    isCommandCase,
    isContext,
    isEmit,
    isEventRoleField,
    isField,
    isLifecycleRequirement,
    isPolicy,
    isOwnsField,
    isPolicyBinding,
    isUndecidedCommand,
    isUndecidedRuleTarget,
    isRuleDecl,
    isRuleParticipant,
    isRuleStateAtom,
    isRuleChangeAtom,
    isKind,
    isState,
    isReferenceField,
    type Model,
} from './generated/ast.js';
import { DomainGeneratedModule, DomainGeneratedSharedModule } from './generated/module.js';
import { commandsOf, commonFields, statesOf } from './model-index.js';
import { DomainParserErrorMessageProvider, nameKeywords } from './parser-messages.js';

/** Export prefix for elements of shared contexts, which are visible by simple name everywhere. */
export const SHARED_PREFIX = '$shared.';

/**
 * Exports every context element under its fully qualified name (`Context.Name`).
 * A context may be split across several files; all of them contribute to the same namespace.
 * Elements of shared contexts are additionally exported as `$shared.Name`.
 */
export class DomainScopeComputation extends DefaultScopeComputation {
    override async collectExportedSymbols(document: LangiumDocument): Promise<AstNodeDescription[]> {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the grammar's entry rule is Model
        const model = document.parseResult.value as Model;
        const exports: AstNodeDescription[] = [];
        for (const ctx of model.contexts ?? []) {
            if (!ctx.name) continue;
            for (const el of [...ctx.elements, ...ctx.functions]) {
                if (el.name) {
                    exports.push(this.descriptions.createDescription(el, `${ctx.name}.${el.name}`, document));
                    if (ctx.shared) exports.push(this.descriptions.createDescription(el, `${SHARED_PREFIX}${el.name}`, document));
                }
            }
        }
        return exports;
    }
}

/**
 * Inside a context, elements of the same context (from any file) are visible by simple name, then elements
 * of shared contexts. Elements of other contexts must be referenced by their fully qualified name.
 * State references are resolved within the owning aggregate (Langium's default local scoping).
 */
export class DomainScopeProvider extends DefaultScopeProvider {
    private readonly documents: LangiumDocuments;
    private readonly locator: AstNodeLocator;

    constructor(services: LangiumCoreServices) {
        super(services);
        this.documents = services.shared.workspace.LangiumDocuments;
        this.locator = services.workspace.AstNodeLocator;
    }

    override getScope(context: ReferenceInfo): Scope {
        const node = context.container;
        const order = isUndecidedCommand(node);
        if (order || (isUndecidedRuleTarget(node) && context.property !== 'function')) {
            const owner = AstUtils.getContainerOfType(node, isContext);
            const state = context.property === 'state';
            const local: AstNodeDescription[] = [];
            const qualified: AstNodeDescription[] = [];
            for (const description of this.indexManager.allElements(Aggregate.$type)) {
                if (description.name.startsWith(SHARED_PREFIX)) continue;
                const root = this.documents.getDocument(description.documentUri)?.parseResult.value;
                const aggregate = root && this.locator.getAstNode(root, description.path);
                if (!isAggregate(aggregate)) continue;
                for (const member of state ? statesOf(aggregate) : commandsOf(aggregate)) {
                    const names = [member.name];
                    if (!order && isKind(member.$container)) names.push(`${member.$container.name}.${member.name}`);
                    for (const name of names) {
                        qualified.push(this.descriptions.createDescription(member, `${description.name}.${name}`));
                        if (aggregate.$container.name === owner?.name) local.push(this.descriptions.createDescription(member, `${aggregate.name}.${name}`));
                    }
                }
            }
            return this.createScope(local, this.createScope(qualified));
        }
        if (isRuleParticipant(node) && context.property === 'join') {
            const aggregate = node.aggregate?.ref;
            return this.createScopeForNodes(aggregate ? commonFields(aggregate).filter(isReferenceField) : []);
        }
        if (isAllowClause(node)) {
            if (context.property === 'participant') return this.createScopeForNodes(node.$container.participants);
            const aggregate = node.participant?.ref?.aggregate?.ref;
            return this.createScopeForNodes(aggregate ? commandsOf(aggregate) : []);
        }
        if (isLifecycleRequirement(node) && context.property === 'commands') {
            return this.createScopeForNodes(commandsOf(node.$container.$container));
        }
        if (isRuleStateAtom(node) || isRuleChangeAtom(node)) {
            if (context.property === 'subject') return this.createScopeForNodes(AstUtils.getContainerOfType(node, isRuleDecl)?.participants ?? []);
            const aggregate = node.subject?.ref?.aggregate?.ref;
            if (!aggregate) return this.createScopeForNodes([]);
            if (isRuleStateAtom(node)) return this.createScopeForNodes(aggregate.members.filter((m) => isState(m) || isKind(m)));
            return this.createScopeForNodes(AstUtils.streamAllContents(aggregate).filter((m) => isField(m) || isReferenceField(m) || isOwnsField(m)));
        }
        if (isPolicyBinding(node)) {
            if (context.property === 'eventField') {
                return this.createScopeForNodes(node.$container.event?.ref?.members.filter(isEventRoleField) ?? []);
            }
            if (context.property === 'targetField') {
                const aggregate = node.$container.aggregate?.ref;
                return this.createScopeForNodes(aggregate ? commonFields(aggregate).filter((f) => isReferenceField(f) || (isField(f) && f.name === 'id')) : []);
            }
        }
        if (isEventRoleField(node) && context.property === 'emitterReference') {
            const event = node.$container;
            const target = node.target?.ref;
            const emitters = this.indexManager.allElements(Aggregate.$type).flatMap((description) => {
                if (description.name.startsWith(SHARED_PREFIX)) return [];
                const root = this.documents.getDocument(description.documentUri)?.parseResult.value;
                const aggregate = root && this.locator.getAstNode(root, description.path);
                if (!isAggregate(aggregate)) return [];
                return AstUtils.streamAllContents(aggregate).some((child) => isEmit(child) && child.event?.ref === event) ? [aggregate] : [];
            });
            return this.createScopeForNodes(
                emitters.flatMap((aggregate) =>
                    commonFields(aggregate).filter(
                        (f) =>
                            isReferenceField(f) &&
                            f.target?.ref === target &&
                            (!f.multiplicity || f.multiplicity.optional || (!f.multiplicity.unbounded && (f.multiplicity.upper ?? 1) <= 1)),
                    ),
                ),
            );
        }
        const referenceType = this.reflection.getReferenceType(context);
        if (referenceType === State.$type) {
            return super.getScope(context);
        }
        if (referenceType === Command.$type) {
            const agg = isPolicy(node) ? node.aggregate?.ref : isCommandCase(node) ? AstUtils.getContainerOfType(node, isAggregate) : undefined;
            const commands = agg ? commandsOf(agg) : []; // M030 reports an `on` case for a kind's command
            return this.createScopeForNodes(commands);
        }
        const all = this.indexManager.allElements(referenceType).toArray();
        const qualified = this.createScope(all.filter((d) => !d.name.startsWith(SHARED_PREFIX)));
        const shared = this.createScope(
            all.filter((d) => d.name.startsWith(SHARED_PREFIX)).map((d) => ({ ...d, name: d.name.slice(SHARED_PREFIX.length) })),
            qualified,
        );
        const ctx = AstUtils.getContainerOfType(context.container, isContext);
        if (!ctx?.name) return shared;
        const prefix = `${ctx.name}.`;
        const local = all
            .filter((d) => d.name.startsWith(prefix) && !d.name.slice(prefix.length).includes('.'))
            .map((d) => ({ ...d, name: d.name.slice(prefix.length) }));
        return this.createScope(local, shared);
    }
}

/** A field named `unique` can immediately follow a reference without a modifier. */
class DomainTokenBuilder extends DefaultTokenBuilder {
    protected override buildKeywordPattern(keyword: GrammarAST.Keyword, caseInsensitive: boolean) {
        if (keyword.value === 'unique') {
            return this.regexPatternFunction(/unique\b(?!(?:\s|\/\*(?:[^*]|\*(?!\/))*\*\/|\/\/[^\r\n]*(?:\r\n?|\n|$))*:)/);
        }
        return super.buildKeywordPattern(keyword, caseInsensitive);
    }
}

export type DomainServices = LangiumCoreServices;

export const DomainModule = {
    parser: {
        TokenBuilder: () => new DomainTokenBuilder(),
        ParserErrorMessageProvider: (services: LangiumCoreServices) => new DomainParserErrorMessageProvider(nameKeywords(services.Grammar)),
    },
    references: {
        ScopeComputation: (services: LangiumCoreServices) => new DomainScopeComputation(services),
        ScopeProvider: (services: LangiumCoreServices) => new DomainScopeProvider(services),
    },
};

export function createDomainServices(): { shared: LangiumSharedCoreServices; Domain: DomainServices } {
    const shared = inject(createDefaultSharedCoreModule(EmptyFileSystem), DomainGeneratedSharedModule);
    const Domain = inject(createDefaultCoreModule({ shared }), DomainGeneratedModule, DomainModule);
    shared.ServiceRegistry.register(Domain);
    return { shared, Domain };
}

export function qualifiedName(node: AstNode & { name?: string }): string {
    const ctx = AstUtils.getContainerOfType(node, isContext) as Context | undefined;
    return ctx && node !== ctx ? `${ctx.name}.${node.name}` : (node.name ?? '');
}
