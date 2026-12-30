import { AstUtils, GrammarUtils, type AstNode } from 'langium';
import type { SourceFile } from '@domaintrail/kernel';
import { createDomainServices } from './domain-module.js';
import { domainSyntaxError } from './first.js';
import { formattedMultiplicity, leavesOf } from './format.js';
import { isMatchExpr, isMultiplicity, isParameter, type FunctionDecl, type Model } from './generated/ast.js';
import { LEGACY_SPELLINGS, legacyTokens } from './migrate.js';
import { matchSyntaxError } from './trial-arm.js';

function definition(fn: FunctionDecl): string {
    const tokens: string[] = [];
    const normalized = new Set<AstNode>();
    for (const leaf of leavesOf(fn.$cstNode!)) {
        const node = leaf.astNode;
        if ((node === fn || isParameter(node)) && leaf === GrammarUtils.findNodeForProperty(node.$cstNode, 'label')) continue;
        if (isMultiplicity(node)) {
            const spelling = formattedMultiplicity(node);
            if (spelling !== undefined) {
                if (spelling && !normalized.has(node)) tokens.push(spelling);
                normalized.add(node);
                continue;
            }
        }
        tokens.push(leaf.text);
    }
    return JSON.stringify(tokens);
}

/** Compare whole written declarations, retaining literal whitespace and ignoring description and layout. */
export function functionDefinitions(models: Iterable<Model>): Map<string, Set<string>> {
    const definitions = new Map<string, Set<string>>();
    for (const model of models) {
        for (const context of model.contexts) {
            for (const fn of context.functions) {
                const id = `${context.name}.${fn.name}`;
                const keys = definitions.get(id) ?? new Set<string>();
                keys.add(definition(fn));
                definitions.set(id, keys);
            }
        }
    }
    return definitions;
}

/** Read historical declarations without linking references or validating their meaning. */
export function readFunctionDefinitions(sources: readonly SourceFile[]): Map<string, Set<string>> {
    const { LangiumParser } = createDomainServices().Domain.parser;
    const models = sources.map(({ path, text }) => {
        const parsed = LangiumParser.parse<Model>(text);
        const error = domainSyntaxError(parsed);
        if (error !== undefined) throw new Error(`${path}: ${error}`);
        const legacy = legacyTokens(parsed.value)[0];
        if (legacy) throw new Error(`${path}: '${legacy.text}' is no longer DomainTrail syntax: write ${LEGACY_SPELLINGS[legacy.text]}.`);
        for (const match of AstUtils.streamAllContents(parsed.value).filter(isMatchExpr)) {
            const error = matchSyntaxError(match);
            if (error !== undefined) throw new Error(`${path}: ${error}`);
        }
        return parsed.value;
    });
    return functionDefinitions(models);
}
