// Parsing and linking the `.dt` sources of a workspace with Langium (the grammar, the scoping): the documents, the index
// over their ASTs, and the diagnostics of the syntax and of the links, with what to write instead of a name that does
// not resolve. Modeling's analysis (application/analyze.ts) builds the models on it and runs the rules on the model as
// written.
import { LEGACY_SPELLINGS, legacyTokens } from './migrate.js';
import { methodForm, nullComparison } from './methods.js';
import { matchSpellingOf, matchSyntaxError, trialArm } from './trial-arm.js';
import { checkFirstBranches } from './first.js';
import { AstUtils, URI, isCompositeCstNode, type AstNode, type LangiumDocument } from 'langium';
import { didYouMean, suggestFrom, type Candidate, type Diagnostic, type SourceFile } from '@domaintrail/kernel';
import type { ModelingRuleId } from '../../domain/rule-ids.js';
import { RuleSink } from '../../domain/diagnostics.js';
import { equivalentMutationPlacement } from '../../domain/rules/expressions.js';
import {
    isAggregate,
    isAllowClause,
    isChange,
    isConditionalExpr,
    isContext,
    isEntity,
    isEnumDecl,
    isEquivalentMutation,
    isErrorDecl,
    isEventDecl,
    isEventRoleField,
    isFieldSet,
    isFirstBranch,
    isFirstExpr,
    isFunctionDecl,
    isIdType,
    isMatchExpr,
    isMatchCase,
    isMemberAccess,
    isNameRef,
    isNullLiteral,
    isPolicy,
    isRuleParticipant,
    isUndecidedDecl,
    isUndecidedAbout,
    isUndecidedCommand,
    isUndecidedRuleTarget,
    isRuleStateAtom,
    isRuleChangeAtom,
    isPrimitiveDecl,
    isReferenceField,
    isUnionDecl,
    isValueObject,
    isVerifiedDecl,
    isWhenCase,
    isWithCase,
    type ContextElement,
    type Model,
    type NullLiteral,
    type Policy,
    type UndecidedDecl,
} from './generated/ast.js';
import { undecidedDiagnostics, undecidedTargetHint } from './undecided.js';
import { createDomainServices } from './domain-module.js';
import { nameKeywords } from './parser-messages.js';
import { siteOf, type FileResolver } from './site.js';
import { elementIdOf } from './element-id.js';
import { ModelIndex, commandsOf, statesOf } from './model-index.js';

/** A parsed `.dt` document. */
export type DomainDocument = LangiumDocument<Model>;

/** The `.dt` sources of a workspace, parsed and linked. */
export interface ParsedDomain {
    /** The documents, in the order of the sources. */
    documents: DomainDocument[];
    index: ModelIndex;
    /** The diagnostics of the syntax (SYNTAX) and of the links (M001, M006, M007, M016, M023, M038), in the order found. */
    diagnostics: Diagnostic[];
    /** True when every `.dt` file parsed without syntax errors. */
    syntaxOk: boolean;
    /** The path handed in for a document's URI. */
    resolveFile: FileResolver;
}

/** Maps the property of an unresolved cross-reference to the rule that covers it. */
const LINK_RULES: Record<string, ModelingRuleId> = {
    from: 'M006',
    to: 'M006',
    event: 'M007', // `emits Event`
    errors: 'M007',
    error: 'M007', // `requires … else Error`
    fieldSets: 'M016',
};

/** Parses and links a set of `.dt` sources as one workspace, with Langium's built-in validation only. */
export async function parseDomain(sources: readonly SourceFile[]): Promise<ParsedDomain> {
    const { shared, Domain } = createDomainServices();
    const names = nameKeywords(Domain.Grammar);
    const factory = shared.workspace.LangiumDocumentFactory;
    const fileOf = new Map<string, string>();

    const documents = sources.map((s, i) => {
        // The index gives each document a distinct URI. Reports use the caller's path from fileOf.
        const uri = URI.from({ scheme: 'memory', path: `/${i}/${s.path}` });
        fileOf.set(uri.toString(), s.path);
        const doc = factory.fromString<Model>(s.text, uri);
        shared.workspace.LangiumDocuments.addDocument(doc);
        return doc;
    });

    await shared.workspace.DocumentBuilder.build(documents, { validation: { categories: ['built-in'] } });

    const resolveFile = (uri: string): string => fileOf.get(uri) ?? uri;
    const index = new ModelIndex(documents.map((d) => d.parseResult.value));
    const diagnostics: Diagnostic[] = [];
    let syntaxOk = true;
    for (const doc of documents) {
        const cutoff = recoveryStart(doc, names);
        let previous: string | undefined;
        for (const d of doc.diagnostics ?? []) {
            // Langium's diagnostic data (typed `any` by the LSP types)
            const data: { code?: string; property?: string; refText?: string } | undefined = d.data;
            const isLink = data?.code === 'linking-error';
            if (!isLink) {
                syntaxOk = false;
                // one syntax error per place, and none of those the parser's recovery makes after a keyword it could
                // not read either as a keyword or as a name
                const at = `${d.range.start.line}:${d.range.start.character}`;
                const recovered =
                    cutoff && (d.range.start.line > cutoff.line || (d.range.start.line === cutoff.line && d.range.start.character > cutoff.character));
                if (at === previous || recovered) continue;
                previous = at;
            }
            const property = data?.property ?? '';
            // Local correlation links support editor navigation. The model rules report on them with M039/M040.
            if (isLink && ['targetField', 'eventField', 'emitterReference'].includes(property)) continue;
            const node = isLink ? nodeAt(doc, d.range.start.line, d.range.start.character) : undefined;
            if (isLink && (isRuleParticipant(node) || isRuleStateAtom(node) || isRuleChangeAtom(node) || isAllowClause(node))) continue;
            if (isLink && property === 'target' && isEventRoleField(node)) continue;
            const ruleTarget =
                isUndecidedRuleTarget(node) && (property === 'command' || property === 'state' || property === 'function') ? property : undefined;
            const undecidedLink = ruleTarget ?? (isUndecidedCommand(node) ? 'command' : isUndecidedAbout(node) && property === 'step' ? 'step' : undefined);
            const policy = node && AstUtils.getContainerOfType(node, isPolicy);
            const link = policy ? policyLink(index, policy, property, data?.refText ?? '') : undefined;
            if (link === null) continue;
            const hint = ruleTarget ? undecidedTargetHint(ruleTarget) : link ? link.hint : node && linkHint(index, node, property, data?.refText ?? '');
            diagnostics.push({
                file: resolveFile(doc.uri.toString()),
                start: { line: d.range.start.line + 1, column: d.range.start.character + 1 },
                end: { line: d.range.end.line + 1, column: d.range.end.character + 1 },
                severity: d.severity === 2 ? 'warning' : 'error',
                code: link
                    ? 'M023'
                    : isLink
                      ? undecidedLink
                          ? 'M050'
                          : property === 'target' && isReferenceField(node) && node.unique
                            ? 'M038'
                            : (LINK_RULES[property] ?? 'M001')
                      : 'SYNTAX',
                message: link
                    ? link.message
                    : isLink
                      ? undecidedLink
                          ? `Unknown ${undecidedLink} '${data?.refText ?? ''}' in undecided declaration.`
                          : linkMessage(property, data?.refText ?? '')
                      : typeof d.message === 'string'
                        ? d.message
                        : d.message.value,
                ...(hint ? { hint } : {}),
                elementId: node && elementIdOf(node),
            });
        }
    }
    // the old expression spellings parse only for `dt migrate domain`: each one is an error (Phase 2 language revision)
    for (const doc of documents)
        for (const token of legacyTokens(doc.parseResult.value))
            diagnostics.push({
                file: resolveFile(doc.uri.toString()),
                start: { line: token.range.start.line + 1, column: token.range.start.character + 1 },
                end: { line: token.range.end.line + 1, column: token.range.end.character + 1 },
                severity: 'error',
                code: 'SYNTAX',
                message: `'${token.text}' is no longer DomainTrail syntax: write ${LEGACY_SPELLINGS[token.text]}.`,
                hint: '`dt migrate domain` rewrites every file',
                elementId: elementIdOf(token.astNode),
            });
    const rules = new RuleSink(diagnostics);
    const undecidedLabels = new Map<string, UndecidedDecl>();
    for (const doc of documents)
        for (const node of AstUtils.streamAst(doc.parseResult.value)) {
            if (isUndecidedDecl(node)) diagnostics.push(...undecidedDiagnostics(node, resolveFile, index, undecidedLabels));
            if (isEquivalentMutation(node) && node.$cstNode) {
                const at = siteOf(node, resolveFile);
                if (isFirstBranch(node.$container)) rules.error('M009', "@equivalentMutation is not allowed on a branch of 'first'.", at);
                else {
                    if (node.reason !== undefined && !node.reason.trim()) rules.error('M009', '@equivalentMutation needs a non-blank reason.', at);
                    if (node.$container.alternatives.length) rules.error('M009', '@equivalentMutation covers one value. Split the arm into separate arms.', at);
                    if (!AstUtils.getContainerOfType(node, isFunctionDecl)) rules.error('M009', equivalentMutationPlacement, at);
                }
            }
            if (
                isFirstExpr(node) &&
                !doc.parseResult.parserErrors.length &&
                !doc.parseResult.lexerErrors.length &&
                !checkFirstBranches(node, rules, resolveFile)
            )
                syntaxOk = false;
            if (isConditionalExpr(node) && isConditionalExpr(node.ifFalse) && !(isConditionalExpr(node.$container) && node.$containerProperty === 'ifFalse')) {
                rules.warning(
                    'M009',
                    "This '? :' chain tries conditions in order. Consider using 'first'.",
                    siteOf(node, resolveFile),
                    "write 'first { condition => result, nextCondition => nextResult, else => fallback }'",
                );
            }
            if (isNullLiteral(node) && node.$cstNode && !nullComparison(node.$container) && !isBranchResult(node) && !isChange(node.$container)) {
                const r = node.$cstNode.range;
                diagnostics.push({
                    file: resolveFile(doc.uri.toString()),
                    start: { line: r.start.line + 1, column: r.start.character + 1 },
                    end: { line: r.end.line + 1, column: r.end.character + 1 },
                    severity: 'error',
                    code: 'M009',
                    message:
                        "'null' may be a whole branch result of '? :', 'first' or 'match', the whole value in 'changes x = null' for an optional field, or compared with an optional value using '==' or '!='.",
                    elementId: elementIdOf(node),
                });
                continue;
            }
            if (isMatchExpr(node) && node.$cstNode) {
                const at = (n: AstNode) => {
                    const r = n.$cstNode!.range;
                    return { start: { line: r.start.line + 1, column: r.start.character + 1 }, end: { line: r.end.line + 1, column: r.end.character + 1 } };
                };
                const report = (n: AstNode, code: 'SYNTAX' | 'M009', message: string) =>
                    diagnostics.push({ file: resolveFile(doc.uri.toString()), ...at(n), severity: 'error', code, message, elementId: elementIdOf(n) });
                // one spelling of `match` per arm of the AI trial; A0's without one (trial-arm.ts)
                const syntax = matchSyntaxError(node);
                if (syntax) report(node, 'SYNTAX', syntax);
                if (node.withCases.length && matchSpellingOf(trialArm()) === 'M3') {
                    for (const c of node.withCases)
                        for (const n of AstUtils.streamAst(c.body))
                            if (
                                isNameRef(n) &&
                                n.name === c.param.name &&
                                !(isMemberAccess(n.$container) && n.$containerProperty === 'receiver' && !n.$container.call)
                            )
                                report(n, 'M009', `'${n.name}' is the matched variant: read its fields as '${n.name}.field'.`);
                }
                continue;
            }
            // A call `x.name(…)` that is none of the method forms.
            if (!isMemberAccess(node)) continue;
            const m = methodForm(node);
            if (m.k !== 'invalid' || !node.$cstNode) continue;
            const r = node.$cstNode.range;
            diagnostics.push({
                file: resolveFile(doc.uri.toString()),
                start: { line: r.start.line + 1, column: r.start.character + 1 },
                end: { line: r.end.line + 1, column: r.end.character + 1 },
                severity: 'error',
                code: 'M001',
                message: m.message,
                elementId: elementIdOf(node),
            });
        }
    return { documents, index, diagnostics, syntaxOk, resolveFile };
}

function isBranchResult(node: NullLiteral): boolean {
    const parent = node.$container;
    if (isConditionalExpr(parent)) return parent.ifTrue === node || parent.ifFalse === node;
    if (isFirstBranch(parent)) return parent.result === node;
    return (isMatchCase(parent) || isWhenCase(parent) || isWithCase(parent)) && parent.body === node;
}

/**
 * Where the parser could not read a keyword that may also be a name, either way (`command }`, `invariant {`): no
 * alternative of the block matches, so the parser leaves the block there and every later syntax error of the document
 * comes from that. The 0-based position of the keyword, or `undefined`.
 */
function recoveryStart(doc: DomainDocument, names: ReadonlySet<string>): { line: number; character: number } | undefined {
    const e = doc.parseResult.parserErrors.find((x) => x.name === 'NoViableAltException' && names.has(x.token.image));
    return e ? { line: (e.token.startLine ?? 1) - 1, character: (e.token.startColumn ?? 1) - 1 } : undefined;
}

const LINK_KINDS: Record<string, string> = {
    from: 'state',
    to: 'state',
    event: 'event',
    errors: 'error',
    error: 'error',
    fieldSets: 'field set',
    target: 'aggregate',
    tagType: 'enum',
    decl: 'type',
};

function linkMessage(property: string, refText: string): string {
    const kind = LINK_KINDS[property] ?? 'element';
    const hint = refText.includes('.') ? '' : kind === 'state' ? ' in this aggregate' : ' in this context (use Context.Name for other contexts)';
    return `Cannot resolve ${kind} '${refText}'${hint}.`;
}

/** What each cross-reference property may point to (states are looked up in the aggregate instead). */
const LINK_TARGETS: Record<string, (el: ContextElement) => boolean> = {
    event: isEventDecl, // `emits Event`
    errors: isErrorDecl,
    error: isErrorDecl,
    fieldSets: isFieldSet,
    target: isAggregate,
    tagType: isEnumDecl,
    decl: (el) =>
        isIdType(el) || isPrimitiveDecl(el) || isVerifiedDecl(el) || isEnumDecl(el) || isValueObject(el) || isUnionDecl(el) || isEntity(el) || isAggregate(el),
};

const PRIMITIVE_TYPES = ['String', 'Int', 'Decimal', 'Bool', 'Timestamp', 'UUID', 'Date', 'Time', 'YearMonth', 'DateTime', 'ZonedDateTime', 'TimeZone'];

/**
 * The names of the right kind visible where an unresolved reference is: for a simple name the elements of its context,
 * of shared contexts and (qualified) of other contexts; for a qualified name every qualified name.
 */
function linkHint(index: ModelIndex, node: AstNode, property: string, refText: string): string | undefined {
    if (property === 'from' || property === 'to') {
        const agg = AstUtils.getContainerOfType(node, isAggregate);
        return (
            agg &&
            suggestFrom(
                refText,
                statesOf(agg).map((s) => s.name),
                `a state of '${agg.name}'`,
            )
        );
    }
    const accepts = LINK_TARGETS[property];
    if (!accepts) return undefined;
    const ctx = AstUtils.getContainerOfType(node, isContext)?.name ?? '';
    const elements = index.elements.filter(accepts);
    const candidates: Candidate[] = [];
    if (refText.includes('.')) {
        for (const el of elements) candidates.push({ name: `${el.$container.name}.${el.name}` });
    } else {
        if (property === 'decl') candidates.push(...PRIMITIVE_TYPES.map((name) => ({ name })));
        for (const el of elements) {
            const owner = el.$container.name;
            const visible = owner === ctx || index.isShared(owner);
            candidates.push(visible ? { name: el.name } : { name: `${owner}.${el.name}`, key: el.name });
        }
    }
    return didYouMean(refText, candidates);
}

/**
 * M023: the unresolved names of a policy, with what to write instead (`null`: not reported, for the command of an
 * aggregate that is itself unresolved). Its aggregate is one of its own context, so an
 * aggregate of another context means the policy is declared in the wrong context; its command is one of that aggregate.
 */
function policyLink(index: ModelIndex, policy: Policy, property: string, refText: string): { message: string; hint?: string } | null {
    const ctx = policy.$container.name;
    if (property === 'event') {
        return {
            message: `Policy '${policy.name}' reacts to event '${refText}', which does not exist${refText.includes('.') ? '' : ` in context '${ctx}' (use Context.Name for other contexts)`}.`,
            hint: linkHint(index, policy, 'event', refText),
        };
    }
    if (property === 'aggregate') {
        const elsewhere = index.aggregates.filter((a) => a.name === refText && a.$container.name !== ctx);
        if (elsewhere.length) {
            const owner = elsewhere[0].$container.name;
            return {
                message: `Policy '${policy.name}' runs a command of '${owner}.${refText}', but a policy runs a command of its own context '${ctx}'.`,
                hint: `declare the policy in context '${owner}' (the context that reacts), or run a command of an aggregate of '${ctx}'`,
            };
        }
        const local = index.aggregates.filter((a) => a.$container.name === ctx).map((a) => a.name);
        return {
            message: `Policy '${policy.name}' runs a command of aggregate '${refText}', which is not an aggregate of context '${ctx}'.`,
            hint: suggestFrom(refText, local, `an aggregate of '${ctx}'`),
        };
    }
    const agg = policy.aggregate.ref;
    if (!agg) return null; // the aggregate is reported, and the command cannot be looked up
    const commands = agg && isAggregate(agg) ? commandsOf(agg).map((c) => c.name) : [];
    return {
        message: `Policy '${policy.name}' runs '${policy.aggregate.$refText}.${refText}', but '${policy.aggregate.$refText}' has no command '${refText}'.`,
        hint: suggestFrom(refText, commands, `a command of '${policy.aggregate.$refText}'`),
    };
}

function nodeAt(doc: LangiumDocument, line: number, character: number): AstNode | undefined {
    const root = doc.parseResult.value.$cstNode;
    if (!root) return undefined;
    const offset = doc.textDocument.offsetAt({ line, character });
    let node = root;
    for (;;) {
        const children = isCompositeCstNode(node) ? node.content : undefined;
        const next = children?.find((c) => c.offset <= offset && offset < c.end);
        if (!next) break;
        node = next;
    }
    return node.astNode;
}
