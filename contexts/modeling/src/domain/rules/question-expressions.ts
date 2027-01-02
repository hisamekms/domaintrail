import { commandsOf, lookup, statesOf, type Expr, type RuleDecl, type SourceModel } from '../source-model.js';
import { commandEffects } from './correlation.js';
import { childExprs, predicateShape, reflexiveComparison } from './expressions.js';
import { equalLiteral, literal, requirementsOf, type Literal, type QuestionScenario, type RecordState, type Success } from './question-scenario.js';
import { gridTruth, type Position, type Truth } from './rule-grid.js';

export type Step = Extract<Expr, { k: 'ruleChange' | 'ruleState' }>;
export type Row = Map<string, RecordState | undefined>;
type Instance = QuestionScenario['target'];

export const terms = (expr: Expr, op: 'and' | 'or' = 'and'): Expr[] =>
    expr.k === 'binary' && expr.op === op ? [...terms(expr.left, op), ...terms(expr.right, op)] : [expr];

export const negate = (expr: Expr): Expr => (expr.k === 'not' ? expr.operand : { at: expr.at, text: `!(${expr.text})`, k: 'not', operand: expr });

export function logicalLeaves(expr: Expr, negated = false): { expr: Expr; negated: boolean }[] {
    if (expr.k === 'not') return logicalLeaves(expr.operand, !negated);
    if (expr.k === 'binary' && (expr.op === 'and' || expr.op === 'or' || expr.op === 'implies'))
        return [...logicalLeaves(expr.left, expr.op === 'implies' ? !negated : negated), ...logicalLeaves(expr.right, negated)];
    return [{ expr, negated }];
}

function someExpr(expr: Expr, test: (expr: Expr) => boolean, hidden?: string): boolean {
    if (test(expr)) return true;
    if (expr.k === 'match') {
        return (
            someExpr(expr.subject, test, hidden) ||
            expr.cases.some(({ bindings, body }) => (hidden === undefined || !bindings.includes(hidden)) && someExpr(body, test, hidden))
        );
    }
    if (hidden !== undefined && (expr.k === 'quantifier' || expr.k === 'listMethod' || expr.k === 'unique') && expr.param === hidden)
        return someExpr(expr.collection, test, hidden);
    return childExprs(expr).some((child) => someExpr(child, test, hidden));
}

const mentions = (expr: Expr, name: string) => someExpr(expr, (node) => node.k === 'name' && node.name === name, name);

export function fieldsRead(expr: Expr, alias: string): string[] {
    const fields = new Set<string>();
    someExpr(
        expr,
        (node) => {
            if (node.k === 'member' && node.receiver.k === 'name' && node.receiver.name === alias) fields.add(node.member);
            return false;
        },
        alias,
    );
    return [...fields];
}

export function reads(expr: Expr, alias: string, field?: string): boolean {
    return someExpr(
        expr,
        (node) =>
            (node.k === 'member' && node.receiver.k === 'name' && node.receiver.name === alias && (field === undefined || node.member === field)) ||
            (node.k === 'ruleChange' && node.participant === alias && node.field === field) ||
            (node.k === 'ruleState' && node.participant === alias && field === 'state'),
        alias,
    );
}

/** A rule can refer to a command by naming it, testing a field it writes, or testing a state it enters. */
export function ruleMentionsTopic(source: SourceModel, ruleId: string, topic: string): boolean {
    const rule = lookup(source, ruleId);
    if (rule?.kind !== 'rule') return false;
    const commands = topic.split('~').flatMap((name) => {
        if (lookup(source, name)?.kind === 'event') return [];
        const split = name.lastIndexOf('.');
        const owner = lookup(source, name.slice(0, split));
        if (owner?.kind !== 'aggregate') return [];
        const command = commandsOf(owner).find((command) => command.name === name.slice(split + 1));
        return command ? [{ owner, command }] : [];
    });
    const owners = rule.participants.map(({ aggregate }) => aggregate.target);
    const [first, second] = commands;
    // A pair on the same aggregate needs two participants or a command-specific reference.
    const firstIndex = first ? owners.indexOf(first.owner) : -1;
    if (second && firstIndex >= 0 && owners.some((owner, index) => index !== firstIndex && owner === second.owner)) return true;
    return commands.some(({ owner, command }) => {
        if (!owners.includes(owner)) return false;
        const effects = commandEffects(owner, command);
        return rule.clauses.some((clause) => {
            if (clause.form === 'allow' && clause.command.target?.id === command.id) return true;
            const body = clause.form === 'allow' ? clause.guard : clause.body;
            return rule.participants.some(
                ({ name, aggregate }) =>
                    aggregate.target === owner &&
                    effects.some(
                        ({ changes, from, to }) =>
                            changes.some(({ name: field }) => reads(body, name, field)) ||
                            (to !== undefined &&
                                from.some((state) => state !== to) &&
                                someExpr(body, (expr) => expr.k === 'ruleState' && expr.participant === name && expr.selectors.includes(to), name)),
                    ),
            );
        });
    });
}

export function fieldOf(expr: Expr, frame: string) {
    return expr.k === 'member' && expr.receiver.k === 'name' && expr.receiver.name === frame ? expr.member : undefined;
}

function fixedField(expr: Expr, field: string, context: string, source: SourceModel, unqualified: boolean) {
    if (expr.k === 'not' && (fieldOf(expr.operand, 'before') === field || (unqualified && expr.operand.k === 'name' && expr.operand.name === field)))
        return false;
    if (fieldOf(expr, 'before') === field || (unqualified && expr.k === 'name' && expr.name === field)) return true;
    if (expr.k !== 'binary' || expr.op !== '==') return undefined;
    for (const [left, right] of [
        [expr.left, expr.right],
        [expr.right, expr.left],
    ]) {
        if (fieldOf(left, 'before') === field || (unqualified && left.k === 'name' && left.name === field)) return literal(right, context, source);
    }
    return undefined;
}

export function necessaryChange(source: SourceModel, node: Instance, attempt: Success, field: string): Truth {
    if (!attempt.before) return false;
    const change = attempt.effect.changes.find(({ name }) => name === field);
    if (!change) return false;
    const value = change.value;
    if (!value) return undefined;
    if (fieldOf(value, 'before') === field) return false;
    const aggregate = node.aggregate;
    const context = aggregate.slice(0, aggregate.lastIndexOf('.'));
    const requirements = requirementsOf(source, attempt.command, aggregate, attempt.before.kind).flatMap(({ expr }) => (expr ? terms(expr) : []));
    const fieldIsUnshadowed = !attempt.command.params.some(({ name }) => name === field);
    const assigned = literal(value, context, source);
    if (assigned !== undefined) {
        const decl = lookup(source, aggregate);
        const invariants = decl?.kind === 'aggregate' ? (statesOf(decl).find(({ name }) => name === attempt.before?.state)?.members ?? []) : [];
        const stateFacts = invariants.flatMap((item) => (item.kind === 'invariant' && item.expr ? terms(item.expr) : []));
        let known = attempt.before.facts.get(field);
        if (known === undefined) known = requirements.map((expr) => fixedField(expr, field, context, source, fieldIsUnshadowed)).find((v) => v !== undefined);
        if (known === undefined) known = stateFacts.map((expr) => fixedField(expr, field, context, source, true)).find((v) => v !== undefined);
        return known === undefined ? undefined : !equalLiteral(assigned, known);
    }
    if (value.k === 'list' && value.items.length === 2 && value.items[0].spread && fieldOf(value.items[0].value, 'before') === field && !value.items[1].spread)
        return true;
    if (
        value.k === 'binary' &&
        (value.op === '+' || value.op === '-') &&
        fieldOf(value.left, 'before') === field &&
        value.right.k === 'int' &&
        value.right.value !== 0
    )
        return true;
    if (value.k === 'listMethod' && fieldOf(value.collection, 'before') === field) {
        if (value.method === 'filter' && value.body && value.param) {
            const param = value.param;
            const removed = terms(value.body, 'or').map(negate);
            const top = new Set(requirements.map((expr) => predicateShape(expr)));
            const filterScope = new Map([[param, '@item']]);
            const proven = requirements.some((expr) => {
                if (expr.k !== 'quantifier' || expr.quantifier !== 'any') return false;
                if (fieldOf(expr.collection, 'before') !== field && !(fieldIsUnshadowed && expr.collection.k === 'name' && expr.collection.name === field))
                    return false;
                const witnessScope = new Map([[expr.param, '@item']]);
                const conjuncts = new Set(terms(expr.body).map((term) => predicateShape(term, witnessScope)));
                return removed.every((term) => conjuncts.has(predicateShape(term, filterScope)) || (!mentions(term, param) && top.has(predicateShape(term))));
            });
            if (proven) return true;
        }
        if (value.method === 'map' && value.body?.k === 'name' && value.body.name === value.param) return false;
    }
    return undefined;
}

export function truth(
    rule: { body: Expr; step?: Step; declaration: Pick<RuleDecl, 'context'> },
    source: SourceModel,
    row: Row,
    after?: { alias: string; state: RecordState; changed?: Truth },
    assume?: (expr: Expr) => Truth,
) {
    const positions = new Map<string, Position>([...row].map(([alias, before]) => [alias, { before, after: alias === after?.alias ? after.state : before }]));
    const read = (expr: Expr) => (expr.k === 'name' && row.has(expr.name) ? expr.name : undefined);
    const scalar = (expr: Expr): Literal | undefined => {
        if (expr.k === 'member' && expr.receiver.k === 'name' && row.has(expr.receiver.name)) return row.get(expr.receiver.name)?.facts.get(expr.member);
        return literal(expr, rule.declaration.context, source);
    };
    const unknown = new Set<Expr>();
    const evaluate = (expr: Expr, track = true): Truth => {
        const assumed = assume?.(expr);
        if (assumed !== undefined) return assumed;
        const value = scalar(expr);
        if (typeof value === 'boolean') return value;
        if (expr === rule.step && expr.k === 'ruleChange' && after?.alias === expr.participant) {
            if (track && after.changed === undefined) unknown.add(expr);
            return after.changed;
        }
        if (expr.k === 'binary' && ['==', '!=', '<', '<=', '>', '>='].includes(expr.op)) {
            const reflexive = reflexiveComparison(expr);
            if (reflexive !== undefined) return reflexive;
            const left = scalar(expr.left);
            const right = scalar(expr.right);
            if (left !== undefined && right !== undefined) {
                if (expr.op === '==' || expr.op === '!=') return equalLiteral(left, right) === (expr.op === '==');
                if (typeof left === 'number' && typeof right === 'number') {
                    if (expr.op === '<') return left < right;
                    if (expr.op === '<=') return left <= right;
                    if (expr.op === '>') return left > right;
                    return left >= right;
                }
            }
            if (track) unknown.add(expr);
            return undefined;
        }
        if (expr.k === 'not' || (expr.k === 'binary' && ['and', 'or', 'implies'].includes(expr.op)))
            return gridTruth(expr, positions, (child) => evaluate(child, track), read);
        const result = gridTruth(expr, positions, (child) => evaluate(child, false), read);
        if (track && result === undefined) unknown.add(expr);
        return result;
    };
    const value = evaluate(rule.body);
    return { value, unknown: [...unknown] };
}
