import { AstUtils, CstUtils, GrammarUtils, isMultiReference, type AstNode, type CstNode } from 'langium';
import type { ComparisonDeclaration, DeclarationKind } from '../../domain/rename-tracking.js';
import type { ExpressionFact } from '../../domain/rules/expressions.js';
import type { Site } from '../../domain/source-model.js';
import * as ast from './generated/ast.js';
import type { ModelIndex } from './model-index.js';
import { siteOf, type FileResolver } from './site.js';

type RenameDeclaration = ast.Context | ast.ContextElement | ast.FunctionDecl | ast.State | ast.Kind | ast.Command;

const kinds: Record<RenameDeclaration['$type'], DeclarationKind> = {
    Context: 'context',
    IdType: 'idType',
    PrimitiveDecl: 'primitive',
    VerifiedDecl: 'verified',
    EnumDecl: 'enum',
    ValueObject: 'valueObject',
    UnionDecl: 'union',
    Entity: 'entity',
    Aggregate: 'aggregate',
    EventDecl: 'event',
    ErrorDecl: 'error',
    FieldSet: 'fieldSet',
    Policy: 'policy',
    RuleDecl: 'rule',
    UndecidedDecl: 'undecided',
    FunctionDecl: 'function',
    State: 'state',
    Kind: 'kind',
    Command: 'command',
};

export function isRenameDeclaration(node: AstNode): node is RenameDeclaration {
    return Object.hasOwn(kinds, node.$type);
}

/** The source token(s) of a resolved expression reference and the name site of its target. */
export function renameExpressionReferences(facts: Iterable<ExpressionFact>) {
    return [...facts].flatMap<{ at: Site; role: string; target?: Site; context?: string }>(({ expression, symbol }) => {
        if (!symbol) return [];
        const at = expression.k === 'call' ? expression.nameAt : expression.k === 'member' ? expression.memberAt : expression.at;
        if (symbol.kind === 'context') return [{ at, context: symbol.name, role: 'expression.context' }];
        if (!symbol.declaration || !['function', 'type', 'state', 'kind'].includes(symbol.kind)) return [];
        return [{ at, target: symbol.declaration.nameAt, role: `expression.${symbol.kind}` }];
    });
}

function removalOf(node: RenameDeclaration, clause: ast.RenameClause, fileOf: FileResolver) {
    const cst = clause.$cstNode!;
    const document = AstUtils.getDocument(node).textDocument;
    const source = document.getText();
    const name = GrammarUtils.findNodeForProperty(node.$cstNode, 'name')!;
    const offset = /^\s*$/.test(source.slice(name.end, cst.offset)) ? name.end : cst.offset;
    const comments = CstUtils.flattenCst(cst)
        .filter((token) => token.hidden)
        .toArray();
    // A line comment still needs its line break so it cannot swallow the rest of the declaration.
    const text = comments.map((token) => ` ${token.text}${token.text.startsWith('//') ? '\n' : ' '}`).join('');
    return {
        offset,
        end: cst.end,
        text,
        at: {
            ...siteOf(clause, fileOf),
            start: { line: document.positionAt(offset).line + 1, column: document.positionAt(offset).character + 1 },
        },
    };
}

const siteKey = ({ file, start }: Pick<Site, 'file' | 'start'>) => JSON.stringify([file, start.line, start.column]);

export function comparisonDeclarations(index: ModelIndex, fileOf: FileResolver, facts: Iterable<ExpressionFact>): ComparisonDeclaration[] {
    const declarations = new Map<RenameDeclaration, ComparisonDeclaration>();
    const contexts = new Map<string, ComparisonDeclaration>();
    const bySite = new Map<string, ComparisonDeclaration>();
    for (const fragment of index.fragments) {
        for (const node of [fragment, ...AstUtils.streamAllContents(fragment).filter(isRenameDeclaration)]) {
            const parent = isRenameDeclaration(node.$container) ? declarations.get(node.$container) : undefined;
            const kind = kinds[node.$type];
            const at = siteOf(node, fileOf, 'name');
            const context = ast.isContext(node) ? contexts.get(node.name) : undefined;
            const d: ComparisonDeclaration = context ?? {
                address: parent ? `${parent.address}.${node.name}` : node.name,
                name: node.name,
                parent,
                kind,
                namespace: parent?.kind === 'context' ? 'context member' : kind,
                at,
                clauses: [],
                persistent: ast.isEventDecl(node) && node.persistent,
                tokens: [],
                edges: [],
            };
            declarations.set(node, d);
            bySite.set(siteKey(at), d);
            if (ast.isContext(node)) contexts.set(node.name, d);
            if (node.rename) {
                const clause = node.rename;
                d.clauses.push({ kind: clause.kind, source: clause.source, at: siteOf(clause, fileOf), removal: removalOf(node, clause, fileOf) });
            }
        }
    }

    const expressions = new Map<string, { target: ComparisonDeclaration; role: string }>();
    for (const ref of renameExpressionReferences(facts)) {
        const target = ref.target ? bySite.get(siteKey(ref.target)) : ref.context ? contexts.get(ref.context) : undefined;
        if (target) expressions.set(siteKey(ref.at), { target, role: ref.role });
    }
    const contextLabels = new Map<ComparisonDeclaration, Set<string>>();
    for (const fragment of index.fragments) {
        const cst = fragment.$cstNode!;
        const document = AstUtils.getDocument(fragment).textDocument;
        const file = fileOf(document.uri);
        const references = new Map<number, { end: number; target: ComparisonDeclaration }>();
        const addEdges = (node: AstNode, target: ComparisonDeclaration, role: string) => {
            // Attribute an edge to the innermost tracked owner of the reference.
            const owner = AstUtils.getContainerOfType(node, isRenameDeclaration);
            const source = owner && declarations.get(owner);
            if (!source || source === target) return;
            source.edges.push({ direction: 'out', target, role });
            target.edges.push({ direction: 'in', target: source, role });
        };

        for (const node of AstUtils.streamAllContents(fragment)) {
            for (const { reference, property } of AstUtils.streamReferences(node)) {
                const refNode = reference.$refNode;
                if (!refNode) continue;
                const targets = isMultiReference(reference) ? reference.items.map((item) => item.ref) : reference.ref ? [reference.ref] : [];
                for (const target of targets) {
                    const d = isRenameDeclaration(target) && declarations.get(target);
                    if (!d) continue;
                    addEdges(node, d, `${node.$type}.${property}`);
                    if (targets.length === 1) references.set(refNode.offset, { end: refNode.end, target: d });
                }
            }
        }
        const leaves = CstUtils.flattenCst(cst)
            .filter((leaf) => !leaf.hidden && !ast.isRenameClause(leaf.astNode))
            .toArray();
        for (const leaf of leaves) {
            const start = leaf.range.start;
            const ref = expressions.get(siteKey({ file, start: { line: start.line + 1, column: start.character + 1 } }));
            if (ref) {
                references.set(leaf.offset, { end: leaf.end, target: ref.target });
                addEdges(leaf.astNode, ref.target, ref.role);
            }
        }

        const append = (d: ComparisonDeclaration, tokens: CstNode[]) => {
            for (let i = 0; i < tokens.length; i++) {
                const leaf = tokens[i];
                const ref = references.get(leaf.offset);
                if (!ref) {
                    d.tokens.push(leaf.text);
                    continue;
                }
                const raw = [leaf.text];
                while (tokens[i + 1]?.end <= ref.end) raw.push(tokens[++i].text);
                d.tokens.push({ target: ref.target, tokens: raw });
            }
        };
        for (const node of [fragment, ...AstUtils.streamAllContents(fragment).filter(isRenameDeclaration)]) {
            const d = declarations.get(node)!;
            const body = node.$cstNode!;
            const name = GrammarUtils.findNodeForProperty(body, 'name');
            const tokens = leaves.filter(
                (leaf) => body.offset <= leaf.offset && leaf.end <= body.end && (!name || leaf.offset < name.offset || leaf.end > name.end),
            );
            if (ast.isContext(node)) {
                const labels = contextLabels.get(d) ?? new Set<string>();
                const label = GrammarUtils.findNodeForProperty(body, 'label');
                if (label) labels.add(label.text);
                contextLabels.set(d, labels);
                append(
                    d,
                    tokens.filter((leaf) => leaf.astNode !== node),
                );
            } else {
                append(d, tokens);
            }
        }
    }
    for (const [d, labels] of contextLabels) {
        d.tokens.push('context', '{', '}', ...labels);
        if (index.isShared(d.name)) d.tokens.push('shared');
    }
    return [...new Set(declarations.values())];
}
