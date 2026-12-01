import { AstUtils, GrammarUtils, type AstNode, type LangiumDocument } from 'langium';
import { RuleSink } from '../../domain/diagnostics.js';
import { checkInvariants, checkRuleExpression, type ExpressionFactsSink } from '../../domain/rules/expressions.js';
import type { Declared, Site } from '../../domain/source-model.js';
import { buildSourceModel } from './build-source.js';
import { isMatchCase, isMemberAccess, isModel, isNameRef, isWhenCase } from './generated/ast.js';
import { methodForm } from './methods.js';
import { ModelIndex } from './model-index.js';
import { siteOf } from './site.js';

const keyOf = ({ file, start, end }: Site) => JSON.stringify([file, start.line, start.column, end.line, end.column]);
const uriAsFile = (uri: string) => uri;
const declarationKey = (declaration?: Declared): string | undefined => (declaration ? keyOf(declaration.nameAt) : undefined);

/**
 * Resolve expression tokens using the same scopes as validation. One token may be checked in several command
 * outcomes or kind cases, so keep every resolution. Missing and conflicting resolutions are unsafe to rename.
 */
export function expressionReferences(documents: readonly LangiumDocument[], names: ReadonlySet<string>) {
    const models = documents.map((doc) => doc.parseResult.value).filter(isModel);
    const resolutions = new Map<string, Set<string | undefined>>();
    const record = (at: Site, target?: string): void => {
        const key = keyOf(at);
        const found = resolutions.get(key) ?? new Set<string | undefined>();
        found.add(target);
        resolutions.set(key, found);
    };
    const sink: ExpressionFactsSink = ({ expression, symbol }) => {
        if ((expression.k === 'name' || expression.k === 'member') && symbol) {
            // A resolved frame or lambda variable may have no declaration site.
            record(expression.at, declarationKey(symbol.bindingDeclaration ?? symbol.declaration) ?? '');
        }
    };
    sink.matchBinding = (at, field) => record(at, declarationKey(field));
    sink.unresolved = (expression) => {
        if (expression.k === 'name' || expression.k === 'member') record(expression.at);
    };
    const source = buildSourceModel(new ModelIndex(models), uriAsFile);
    const rules = new RuleSink();
    checkInvariants(source, rules, sink);
    for (const rule of source.elements)
        if (rule.kind === 'rule')
            for (const clause of rule.clauses) checkRuleExpression(rule, clause.form === 'allow' ? clause.guard : clause.body, source, rules, sink);

    const uses = [];
    for (const model of models) {
        const document = AstUtils.getDocument(model);
        for (const node of AstUtils.streamAllContents(model)) {
            const binding = isMatchCase(node) || isWhenCase(node);
            const property = isNameRef(node) ? 'name' : isMemberAccess(node) && methodForm(node).k === 'member' ? 'member' : binding ? 'bindings' : undefined;
            if (!property) continue;
            for (let i = 0; i < (binding ? node.bindings.length : 1); i++) {
                const token = GrammarUtils.findNodeForProperty(node.$cstNode, property, i);
                if (!token || !names.has(token.text)) continue;
                const at = binding ? siteOf(node, uriAsFile, property, i) : siteOf(node, uriAsFile);
                uses.push({ document, token, declarations: resolutions.get(keyOf(at)) });
            }
        }
    }
    return uses;
}

export const expressionDeclarationKey = (node: AstNode): string => keyOf(siteOf(node, uriAsFile, 'name'));
