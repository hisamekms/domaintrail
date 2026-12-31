import { AstUtils, GrammarUtils, type AstNode } from 'langium';
import type { SourceFile } from '@domaintrail/kernel';
import { createDomainServices } from './domain-module.js';
import { domainSyntaxError } from './first.js';
import { formattedMultiplicity, isTransitionComma, leavesOf } from './format.js';
import { isAggregate, isCommand, isCommandCase, isKind, isMatchExpr, isMultiplicity, type Model } from './generated/ast.js';
import { LEGACY_SPELLINGS, legacyTokens } from './migrate.js';
import { matchSyntaxError } from './trial-arm.js';

function definition(declaration: AstNode): string[] {
    const tokens: string[] = [];
    const normalized = new Set<AstNode>();
    for (const leaf of leavesOf(declaration.$cstNode!)) {
        if (isTransitionComma(leaf)) continue;
        const node = leaf.astNode;
        if (leaf === GrammarUtils.findNodeForProperty(node.$cstNode, 'label')) continue;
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
    return tokens;
}

interface CommandDefinition {
    keys: Set<string>;
    requirements: Set<string>;
}

/** Compare whole written declarations, retaining literal whitespace and ignoring display labels, descriptions and layout. */
export function mutationDefinitions(models: Iterable<Model>) {
    const functions = new Map<string, Set<string>>();
    const commands = new Map<string, CommandDefinition>();
    for (const model of models) {
        for (const context of model.contexts) {
            for (const fn of context.functions) {
                const id = `${context.name}.${fn.name}`;
                const keys = functions.get(id) ?? new Set<string>();
                keys.add(JSON.stringify(definition(fn)));
                functions.set(id, keys);
            }
            for (const aggregate of context.elements.filter(isAggregate)) {
                const kinds = aggregate.members.filter(isKind);
                const cases = kinds.flatMap((kind) => kind.members.filter(isCommandCase).map((on) => ({ kind: kind.name, on })));
                for (const command of [...aggregate.members.filter(isCommand), ...kinds.flatMap((kind) => kind.members.filter(isCommand))]) {
                    const id = `${context.name}.${aggregate.name}.${command.name}`;
                    const entry = commands.get(id) ?? { keys: new Set<string>(), requirements: new Set<string>() };
                    const ownKind = isKind(command.$container) ? command.$container.name : undefined;
                    const commandCases = cases.filter(({ on }) => on.command.$refText === command.name);
                    entry.keys.add(JSON.stringify([ownKind, definition(command), commandCases.map(({ kind, on }) => [kind, definition(on)])]));
                    for (const requirement of command.requirements) entry.requirements.add(requirement.name);
                    for (const { kind, on } of commandCases) {
                        for (const { name } of on.requirements) entry.requirements.add(`${kind}.${name}`);
                    }
                    commands.set(id, entry);
                }
            }
        }
    }
    return { functions, commands };
}

/** Read historical declarations without linking references or validating their meaning. */
export function readMutationDefinitions(sources: readonly SourceFile[]): ReturnType<typeof mutationDefinitions> {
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
    return mutationDefinitions(models);
}
