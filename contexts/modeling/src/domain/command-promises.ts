import { comparisonKey, type Declaration, type DeclarationExpression, type DeclarationPair } from './declaration-diff.js';
import { childExprs } from './rules/expressions.js';
import type { Expr } from './source-model.js';

const isAfter = (expr: Expr) => expr.k === 'name' && expr.name === 'after';
const afterField = (expr: Expr) => (expr.k === 'member' && isAfter(expr.receiver) ? expr.member : undefined);

function readsAfter(expr: Expr, field: string): boolean {
    if (expr.k === 'match' && isAfter(expr.subject)) return expr.cases.some(({ body }) => readsAfter(body, field));
    if (expr.k === 'member' && isAfter(expr.receiver)) return expr.member === field;
    return isAfter(expr) || childExprs(expr).some((child) => readsAfter(child, field));
}

function repeatsAssignment(expr: Expr, field: string, value: Expr): boolean {
    if (expr.k === 'binary' && expr.op === '==') {
        const { left, right } = expr;
        if ((afterField(left) === field && right.text === value.text) || (afterField(right) === field && left.text === value.text)) return true;
    }
    return childExprs(expr).some((child) => repeatsAssignment(child, field, value));
}

function terms(expr: Expr): Expr[] {
    return expr.k === 'binary' && expr.op === 'and' ? [...terms(expr.left), ...terms(expr.right)] : [expr];
}

export function commandPromises(pairs: DeclarationPair[]) {
    const commands = new Map<string, DeclarationPair>();
    const outcomes = new Map<string, DeclarationPair>();
    const postconditions = new Map<string, DeclarationPair>();
    const requirements = new Map<string, DeclarationPair[]>();
    const commandOutcomes = new Map<string, DeclarationPair[]>();
    for (const pair of pairs) {
        const { identity, declarationKind, contractOwner, owners } = (pair.after ?? pair.before)!;
        if (declarationKind === 'command') commands.set(identity, pair);
        if (declarationKind === 'transition') {
            outcomes.set(identity, pair);
            const command = owners[1];
            if (!commandOutcomes.has(command)) commandOutcomes.set(command, []);
            commandOutcomes.get(command)!.push(pair);
        }
        if (contractOwner && declarationKind === 'ensures') postconditions.set(contractOwner, pair);
        if (contractOwner && declarationKind === 'requires') {
            if (!requirements.has(contractOwner)) requirements.set(contractOwner, []);
            requirements.get(contractOwner)!.push(pair);
        }
    }

    const sameOutcome = ({ before, after }: DeclarationPair) =>
        !!before &&
        !!after &&
        (['from', 'to', 'selection', 'externalReason'] as const).every((key) => comparisonKey(before.content[key]) === comparisonKey(after.content[key]));
    const retained = ({ before, after }: DeclarationPair): boolean => {
        if (!before || !after) return false;
        if (after.declarationKind === 'transition') return sameOutcome({ before, after }) && !!commands.get(after.owners[1])?.before;
        if (before.content.factory !== after.content.factory || comparisonKey(before.content.scope) !== comparisonKey(after.content.scope)) return false;
        return (commandOutcomes.get(after.identity) ?? []).every(sameOutcome);
    };

    const removedValue = (owner: DeclarationPair, field: string, value: DeclarationExpression): boolean => {
        if (!retained(owner)) return false;
        const ensures = postconditions.get(owner.after!.identity);
        const next = ensures?.after?.content.expression;
        if (!next) return true;
        if (!next.source || !value.source) return false;
        // A postcondition may take over the value, including inside a match on the target state.
        if (repeatsAssignment(next.source, field, value.source)) return false;
        return comparisonKey(ensures?.before?.content.expression) === comparisonKey(next) || !readsAfter(next.source, field);
    };

    const removedPostcondition = (before: Declaration): boolean => {
        const key = before.contractOwner;
        if (!key) return false;
        const owner = commands.get(key) ?? outcomes.get(key);
        const condition = before.content.expression;
        if (!owner || !retained(owner) || !condition?.source) return false;
        const current = owner.after!;
        const scopes = new Set([key, current.contractOwner, current.owners[1]]);
        const clauses = [...scopes].flatMap((scope) => (scope ? (requirements.get(scope) ?? []) : []));
        const expressions = [current.content.selection, ...clauses.map(({ after }) => after?.content.expression)];
        const sameClause = expressions.some((expr) => comparisonKey(expr) === comparisonKey(condition));
        if (sameClause) return false;
        const clauseTerms = new Set(expressions.flatMap((expr) => (typeof expr === 'object' && expr.source ? terms(expr.source).map(({ text }) => text) : [])));
        if (terms(condition.source).every((term) => (term.k === 'bool' && term.value) || clauseTerms.has(term.text))) return false;

        // If an assignment could take over part of the postcondition, leave the direction undecided.
        const earlier = new Map([...(owner.before!.content.writes ?? [])].map(({ field, expression }) => [field, expression]));
        const later = new Map([...(current.content.writes ?? [])].map(({ field, expression }) => [field, expression]));
        const result = condition.source;
        if ([...earlier.keys()].some((field) => !later.has(field) && readsAfter(result, field))) return false;
        return ![...(current.content.writes ?? [])].some(
            ({ field, expression }) =>
                expression &&
                ((expression.source && repeatsAssignment(result, field, expression.source)) ||
                    (comparisonKey(earlier.get(field)) !== comparisonKey(expression) && readsAfter(result, field))),
        );
    };

    return { retained, removedValue, removedPostcondition };
}
