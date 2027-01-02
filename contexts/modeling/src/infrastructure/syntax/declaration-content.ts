import { AstUtils, CstUtils, type AstNode, type Reference } from 'langium';
import type { RuleClauseCaller } from '../../domain/changed-rules.js';
import {
    compareBounds,
    comparisonKey,
    DeclarationExpression,
    DeclarationReference,
    type Bounds,
    type Content,
    type Declaration,
    type FieldShape,
    type Target,
} from '../../domain/declaration-diff.js';
import {
    ensuresId,
    fieldId,
    functionId,
    invariantId,
    kindId,
    onCaseId,
    outcomeId,
    parameterId,
    requirementId,
    ruleClauseId,
    shorthandOutcomeId,
    variantId,
} from '../../domain/ids.js';
import type { ComparisonDeclaration } from '../../domain/rename-tracking.js';
import type { ExpressionFact } from '../../domain/rules/expressions.js';
import type { Site } from '../../domain/source-model.js';
import { elementIdOf } from './element-id.js';
import { expressionText, formattedMultiplicity } from './format.js';
import * as ast from './generated/ast.js';
import { docComment } from './labels.js';
import { includedFields, primitiveInvariants, type FieldLike } from './model-index.js';
import { renameExpressionReferences } from './rename-declarations.js';
import { siteOf, type FileResolver } from './site.js';
import { undecidedContent, undecidedRuleReference } from './undecided.js';

type Field = FieldLike | ast.EventRoleField;
type Address = { id: string; key: string };
export type Anchor = { key: string; renamed: boolean };

function multiplicity(value: ast.Multiplicity | undefined): Bounds {
    if (!value) return { form: 'single', lower: 1, upper: 1 };
    const spelling = formattedMultiplicity(value);
    if (value.optional || spelling !== undefined) return { form: 'single', lower: value.optional || spelling === '?' ? 0 : 1, upper: 1 };
    return { form: 'list', lower: value.lower ?? 0, upper: value.unbounded ? null : (value.upper ?? null) };
}

function labels(node: AstNode & { label?: string }): { label?: string; description?: string } {
    const description = docComment(node);
    return { ...(node.label !== undefined && { label: node.label }), ...(description !== undefined && { description }) };
}

const siteKey = ({ file, start }: Pick<Site, 'file' | 'start'>) => JSON.stringify([file, start.line, start.column]);
const isField = (node: AstNode): node is Field => ast.isField(node) || ast.isOwnsField(node) || ast.isReferenceField(node) || ast.isEventRoleField(node);

function bound(node: ast.Expression, decimal: boolean) {
    if (ast.isIntLiteral(node) && Number.isSafeInteger(node.value)) {
        return { coefficient: BigInt(node.negative ? -node.value : node.value), places: 0 };
    }
    if (!decimal || !ast.isDecimalLiteral(node)) return undefined;
    const [whole, fraction] = node.value.split('.');
    return { coefficient: BigInt(`${node.negative ? '-' : ''}${whole}${fraction}`), places: fraction.length };
}

export function declarationContent(
    tracked: ReadonlyMap<AstNode, ComparisonDeclaration>,
    anchors: ReadonlyMap<ComparisonDeclaration, Anchor>,
    snapshot: 'base' | 'candidate',
    fileOf: FileResolver,
    facts: Iterable<ExpressionFact>,
    includeRuleClauses: boolean,
) {
    const result: Declaration[] = [];
    const ruleClauses: RuleClauseCaller[] = [];
    const localKeys = new Map<ComparisonDeclaration, string>();
    const keyOf = (d: ComparisonDeclaration) => {
        const pair = anchors.get(d);
        if (pair) return pair.key;
        const existing = localKeys.get(d);
        if (existing) return existing;
        const key = `${snapshot}:${localKeys.size}`;
        localKeys.set(d, key);
        return key;
    };
    const addresses = new Map<AstNode, Address>();
    const child = (owner: Address, id: string, kind: string, name = ''): Address => ({ id, key: JSON.stringify([owner.key, kind, name]) });
    const address = (node: AstNode): Address => {
        const cached = addresses.get(node);
        if (cached) return cached;
        const d = tracked.get(node);
        let found: Address;
        if (d) {
            const id = ast.isKind(node)
                ? kindId(elementIdOf(node.$container)!, node.name)
                : ast.isFunctionDecl(node)
                  ? functionId(node.$container.name, node.name)
                  : elementIdOf(node)!;
            found = { id, key: keyOf(d) };
        } else if (ast.isVariant(node) || ast.isCommandCase(node) || ast.isParameter(node) || isField(node)) {
            const owner = address(node.$container);
            if (ast.isVariant(node)) found = child(owner, variantId(owner.id, node.name), 'variant', node.name);
            else if (ast.isCommandCase(node)) {
                const command = reference(node.command);
                found = child(owner, onCaseId(owner.id, node.command.ref?.name ?? node.command.$refText), 'on', comparisonKey(command));
            } else if (ast.isParameter(node)) found = child(owner, parameterId(owner.id, node.name), 'parameter', node.name);
            else found = child(owner, fieldId(owner.id, node.name), 'field', node.name);
        } else {
            throw new Error(`Missing comparison address for ${node.$type}.`);
        }
        addresses.set(node, found);
        return found;
    };
    const refTo = (node: AstNode) => {
        const { id, key } = address(node);
        return new DeclarationReference(id, key);
    };
    const reference = (ref: Reference): DeclarationReference => (ref.ref ? refTo(ref.ref) : new DeclarationReference(ref.$refText));
    const refs = (values: readonly Reference[]) => new Set(values.map(reference));
    const shape = (type: ast.TypeRef, count: ast.Multiplicity | undefined): FieldShape => ({
        type: type.decl ? reference(type.decl) : `${type.primitive}${type.scale === undefined ? '' : `(${type.scale})`}`,
        multiplicity: multiplicity(count),
    });
    const fieldShape = (f: Field | ast.Parameter) => shape(f.type, f.multiplicity);
    const parameters = (node: ast.Command | ast.FunctionDecl) => node.params.map((param) => ({ name: param.name, ...fieldShape(param), ...labels(param) }));
    const add = (declarationKind: Target, at: Address, content: Content, node: AstNode, container = node.$container, contractOwner?: string) => {
        const rename = tracked.get(node);
        const selectionAt =
            includeRuleClauses && ast.isOutcome(node) && content.selection !== undefined
                ? siteOf(node, fileOf, node.selectExpr ? 'selectExpr' : 'selectText')
                : undefined;
        const writeSites =
            includeRuleClauses && (ast.isCommand(node) || ast.isOutcome(node))
                ? new Map(node.changes.map((write) => [write.field, siteOf(write, fileOf)]))
                : undefined;
        result.push({
            id: at.id,
            identity: at.key,
            declarationKind,
            content,
            at: siteOf(node, fileOf),
            get owners() {
                const aggregate = AstUtils.getContainerOfType(container, ast.isAggregate);
                const command = AstUtils.getContainerOfType(container, ast.isCommand) ?? AstUtils.getContainerOfType(container, ast.isCommandCase)?.command.ref;
                const state = AstUtils.getContainerOfType(container, ast.isState);
                return [aggregate, command, state].flatMap((owner) => (owner ? [address(owner).key] : []));
            },
            selectionAt,
            writeSites,
            contractOwner,
            renamed: rename ? anchors.get(rename)?.renamed : undefined,
        });
    };

    const byNameSite = new Map<string, AstNode>();
    const contexts = new Map<string, ast.Context[]>();
    for (const node of tracked.keys()) {
        byNameSite.set(siteKey(siteOf(node, fileOf, 'name')), node);
        if (!ast.isContext(node)) continue;
        const fragments = contexts.get(node.name) ?? [];
        fragments.push(node);
        contexts.set(node.name, fragments);
        for (const member of AstUtils.streamAllContents(node).filter((n) => isField(n) || ast.isParameter(n))) {
            byNameSite.set(siteKey(siteOf(member, fileOf, 'name')), member);
        }
    }
    const resolvedFacts = [...facts];
    const expressionSite = (at: Site) => JSON.stringify([siteKey(at), at.end.line, at.end.column]);
    // Lowering can give a synthetic child the same site as its written root, as in `x == null`.
    const sources = new Map(
        resolvedFacts.filter(({ scope, comparisonScope }) => scope || comparisonScope).map(({ expression }) => [expressionSite(expression.at), expression]),
    );
    const references = new Map<string, AstNode>();
    for (const ref of renameExpressionReferences(resolvedFacts)) {
        const target = ref.target ? byNameSite.get(siteKey(ref.target)) : ref.context ? contexts.get(ref.context)?.[0] : undefined;
        if (target) references.set(siteKey(ref.at), target);
    }
    const expressionFacts = new Map(resolvedFacts.filter(({ expression }) => expression.k === 'name').map((fact) => [siteKey(fact.expression.at), fact]));
    const rangeOf = (expr: ast.Expression) => {
        if (!ast.isRangeExpr(expr) || !ast.isNameRef(expr.operand)) return undefined;
        const fact = expressionFacts.get(siteKey(siteOf(expr.operand, fileOf)));
        if (fact?.type?.k !== 'prim' || (fact.type.name !== 'Int' && fact.type.name !== 'Decimal')) return undefined;
        const symbol = fact.symbol;
        const target = symbol?.declaration && byNameSite.get(siteKey(symbol.declaration.nameAt));
        const operand = target ? address(target).key : symbol?.kind === 'value' ? 'value' : undefined;
        const lower = bound(expr.lower, fact.type.name === 'Decimal');
        const upper = bound(expr.upper, fact.type.name === 'Decimal');
        if (!operand || !lower || !upper || compareBounds(lower, upper) > 0) return undefined;
        return { operand: JSON.stringify([operand, fact.type.name, fact.type.scale]), lower, upper };
    };
    const expression = (node: ast.Expression) => {
        const file = fileOf(AstUtils.getDocument(node).uri.toString());
        const callees = new Set<string>();
        const tokens = CstUtils.flattenCst(node.$cstNode!)
            .filter((leaf) => !leaf.hidden && !ast.isEquivalentMutation(leaf.astNode))
            .map((leaf) => {
                const { line, character } = leaf.range.start;
                const target = references.get(siteKey({ file, start: { line: line + 1, column: character + 1 } }));
                if (target && ast.isFunctionDecl(target)) callees.add(address(target).key);
                return target ? refTo(target) : leaf.text;
            })
            .toArray();
        return new DeclarationExpression(expressionText(node), tokens, rangeOf(node), [...callees], sources.get(expressionSite(siteOf(node, fileOf))));
    };
    const invariant = (owner: Address, name: string, expr: ast.Expression | undefined, node: ast.Invariant | ast.Expression) => {
        const declaration = ast.isInvariant(node) ? node : undefined;
        add(
            'invariant',
            child(owner, invariantId(owner.id, name), 'invariant', name),
            {
                ...(declaration && labels(declaration)),
                ...(expr && { expression: expression(expr) }),
                ...(declaration?.external && { externalReason: declaration.external.reason }),
            },
            node,
        );
    };
    const requires = (owner: Address, node: ast.Requirement) =>
        add(
            'requires',
            child(owner, requirementId(owner.id, node.name), 'requires', node.name),
            {
                ...labels(node),
                error: reference(node.error),
                ...(node.expr && { expression: expression(node.expr) }),
                ...(node.external && { externalReason: node.external.reason }),
            },
            node,
            node.$container,
            owner.key,
        );
    const ensures = (owner: Address, node: ast.Expression | undefined) => {
        if (node) add('ensures', child(owner, ensuresId(owner.id), 'ensures'), { expression: expression(node) }, node, node.$container, owner.key);
    };
    const field = (owner: Address, node: Field, container?: AstNode) =>
        add(
            'field',
            child(owner, fieldId(owner.id, node.name), 'field', node.name),
            {
                ...labels(node),
                ...fieldShape(node),
                role: ast.isOwnsField(node) ? 'owns' : 'target' in node ? 'references' : 'field',
                ...('target' in node && { target: reference(node.target) }),
                ...(ast.isField(node) && { readonly: node.readonly }),
                ...(ast.isReferenceField(node) && { unique: node.unique }),
                ...(ast.isEventRoleField(node) && {
                    fromEmitter: node.fromEmitter,
                    ...(node.emitterReference && {
                        emitterReference: node.emitterReference.items.length
                            ? new Set(node.emitterReference.items.map((item) => refTo(item.ref)))
                            : new Set([new DeclarationReference(node.emitterReference.$refText)]),
                    }),
                }),
            },
            node,
            container,
        );
    const members = (owner: Address, nodes: readonly AstNode[], container?: AstNode) => {
        for (const node of nodes) {
            if (isField(node)) field(owner, node, container);
            if (ast.isInvariant(node)) invariant(owner, node.name, node.expr, node);
        }
    };
    const effects = (node: ast.Command | ast.Outcome) => ({
        writes: new Set(node.changes.map((change) => ({ field: change.field, ...(change.value && { expression: expression(change.value) }) }))),
        emits: new Set(
            node.emits.map((emit) => ({
                event: reference(emit.event),
                multiplicity: multiplicity(emit.multiplicity),
                ...(emit.when && { from: refs(emit.when.from), to: refs(emit.when.to) }),
            })),
        ),
    });
    const outcomes = (owner: Address, nodes: ast.Outcome[]) => {
        for (const node of nodes) {
            const at = child(owner, outcomeId(owner.id, node.name), 'outcome', node.name);
            add(
                'transition',
                at,
                {
                    from: refs(node.from),
                    to: refs([node.to]),
                    ...effects(node),
                    ...(node.selectExpr && { selection: expression(node.selectExpr) }),
                    ...(node.selectText !== undefined && { selection: node.selectText }),
                    ...(node.external && { externalReason: node.external.reason }),
                },
                node,
                node.$container,
                owner.key,
            );
            ensures(at, node.ensures);
        }
    };
    const command = (node: ast.Command) => {
        const owner = address(node);
        add(
            'command',
            owner,
            {
                ...labels(node),
                factory: node.factory,
                reaction: node.reaction,
                ...(ast.isKind(node.$container) && { scope: refTo(node.$container) }),
                parameters: parameters(node),
                errors: refs(node.errors),
                ...effects(node),
            },
            node,
        );
        const transitions = new Map<string, { name: string; to: DeclarationReference; from: Set<DeclarationReference>; node: ast.Transition }>();
        for (const transition of node.transitions) {
            for (const target of transition.to) {
                const to = reference(target);
                const key = comparisonKey(to);
                const group = transitions.get(key) ?? { name: target.ref?.name ?? target.$refText, to, from: new Set(), node: transition };
                for (const from of transition.from) group.from.add(reference(from));
                transitions.set(key, group);
            }
        }
        for (const [key, { name, from, to, node }] of transitions) {
            add('transition', child(owner, shorthandOutcomeId(owner.id, name), 'transition', key), { from, to: new Set([to]) }, node);
        }
        for (const requirement of node.requirements) requires(owner, requirement);
        ensures(owner, node.ensures);
        outcomes(owner, node.outcomes);
    };

    for (const fragments of contexts.values()) {
        const [first] = fragments;
        const values = (property: 'label' | 'description') => [...new Set(fragments.flatMap((fragment) => labels(fragment)[property] ?? []))].sort();
        const contextLabels = values('label');
        const descriptions = values('description');
        add(
            'context',
            address(first),
            {
                shared: fragments.some((fragment) => fragment.shared),
                ...(contextLabels.length && { label: contextLabels.length === 1 ? contextLabels[0] : contextLabels }),
                ...(descriptions.length && { description: descriptions.length === 1 ? descriptions[0] : descriptions }),
                terms: new Set(
                    fragments.flatMap((fragment) => fragment.terms.flatMap(({ entries }) => entries.map((term) => ({ name: term.name, ...labels(term) })))),
                ),
            },
            first,
        );
    }
    for (const node of tracked.keys()) {
        if (ast.isAggregate(node) || ast.isEntity(node) || ast.isValueObject(node) || ast.isEventDecl(node)) {
            const owner = address(node);
            const included = includedFields(node).map(({ field }) => field);
            const content: Content = { ...labels(node), fieldSets: refs(node.fieldSets) };
            if (ast.isEventDecl(node)) {
                content.persistent = node.persistent;
                content.payload = Object.fromEntries([...included, ...node.members].map((f) => [f.name, fieldShape(f)]));
            }
            if (ast.isAggregate(node)) {
                const initials = (nodes: readonly AstNode[], scope?: ast.Kind) =>
                    nodes.filter(ast.isInitial).map((initial) => ({
                        state: reference(initial.state),
                        ...(scope && { kind: refTo(scope) }),
                    }));
                content.initialStates = new Set([
                    ...initials(node.members),
                    ...node.members.filter(ast.isKind).flatMap((kind) => initials(kind.members, kind)),
                ]);
                content.lifecycleRules = new Set(
                    node.members.filter(ast.isLifecycleRule).map((rule) => ({
                        name: rule.name,
                        ...labels(rule),
                        state: reference(rule.requirement.state),
                        commands: refs(rule.requirement.commands),
                    })),
                );
            }
            const target = ast.isAggregate(node) ? 'aggregate' : ast.isEntity(node) ? 'entity' : ast.isEventDecl(node) ? 'event' : 'valueObject';
            add(target, owner, content, node);
            members(owner, [...included, ...node.members], node);
        } else if (ast.isState(node)) {
            add('state', address(node), labels(node), node);
            members(address(node), node.members);
        } else if (ast.isKind(node) || ast.isFieldSet(node) || ast.isErrorDecl(node)) {
            members(address(node), node.members);
            if (ast.isKind(node))
                for (const item of node.members.filter(ast.isCommandCase)) {
                    const owner = address(item);
                    for (const requirement of item.requirements) requires(owner, requirement);
                    outcomes(owner, item.outcomes);
                }
        } else if (ast.isUnionDecl(node)) {
            for (const variant of node.variants) members(address(variant), variant.members);
        } else if (ast.isIdType(node) || ast.isPrimitiveDecl(node)) {
            const owner = address(node);
            if (ast.isIdType(node)) add('idType', owner, { ...labels(node), type: `${node.base}${node.scale === undefined ? '' : `(${node.scale})`}` }, node);
            for (const item of primitiveInvariants(node)) invariant(owner, item.name, item.expr, item.node);
        } else if (ast.isFunctionDecl(node)) {
            add(
                'function',
                address(node),
                {
                    ...labels(node),
                    parameters: parameters(node),
                    result: shape(node.returns, node.multiplicity),
                    expression: expression(node.body),
                },
                node,
            );
        } else if (ast.isCommand(node)) command(node);
        else if (ast.isUndecidedDecl(node) && node.rules.length) {
            const content = undecidedContent(node);
            const target = undecidedRuleReference(node.rules[0]);
            add(
                'undecided',
                address(node),
                { ...labels(node), ...(target && { target: reference(target) }), said: content.undecided.said, on: content.undecided.on },
                node,
            );
        } else if (includeRuleClauses && ast.isRuleDecl(node)) {
            const owner = address(node);
            for (const clause of node.clauses) {
                const allow = ast.isAllowClause(clause);
                const form = allow ? 'allow' : clause.form;
                const at = child(owner, ruleClauseId(owner.id, form), 'ruleClause', form);
                ruleClauses.push({
                    identity: at.key,
                    id: at.id,
                    expression: expression(allow ? clause.guard : clause.body),
                    ...(allow && { subject: { participant: clause.participant.$refText, command: reference(clause.command) } }),
                });
            }
        }
    }
    return { declarations: result, ruleClauses };
}
