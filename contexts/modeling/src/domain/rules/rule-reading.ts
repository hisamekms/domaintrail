import { fieldLabel } from '../labels.js';
import { commonFields, includedFields, kindsOf, statesOf, type Expr, type RuleClause, type RuleDecl, type SourceModel } from '../source-model.js';

function termsOf(expr: Expr, op: 'and' | 'or'): Expr[] {
    return expr.k === 'binary' && expr.op === op ? [...termsOf(expr.left, op), ...termsOf(expr.right, op)] : [expr];
}

export function clauseReading(rule: RuleDecl, clause: RuleClause, model: SourceModel): string {
    const aggregates = new Map(rule.participants.map((p) => [p.name, p.aggregate.target]));
    const root = rule.participants[0];
    const displayName = (alias: string) => {
        const aggregate = aggregates.get(alias);
        return aggregate?.label?.trim() || aggregate?.name || alias;
    };
    const rootName = root ? displayName(root.name) : 'root';
    const names = [...aggregates.keys()].map(displayName);
    const name = (alias: string) => {
        const label = displayName(alias);
        return names.filter((value) => value === label).length > 1 ? alias : label;
    };
    const selectorLabels = (expr: Extract<Expr, { k: 'ruleState' }>) => {
        const aggregate = aggregates.get(expr.participant);
        const declarations = aggregate ? [...statesOf(aggregate), ...kindsOf(aggregate)] : [];
        const labels = expr.selectors.map((s) => declarations.find((entry) => entry.name === s)?.label ?? s);
        return labels.length > 1 ? `(${labels.join(' or ')})` : labels[0];
    };
    const fieldName = (alias: string, member: string) => {
        const aggregate = aggregates.get(alias);
        const field = aggregate && [...commonFields(aggregate), ...includedFields(aggregate).map((f) => f.field)].find((f) => f.name === member);
        return aggregate && field ? (fieldLabel(model, aggregate.context, field)?.label ?? member) : member;
    };
    const describe = (expr: Expr, nested = false): string => {
        switch (expr.k) {
            case 'ruleState':
                return `${name(expr.participant)} ${expr.operator === 'is' ? 'is' : 'enters'} ${selectorLabels(expr)}`;
            case 'ruleChange':
                return `${fieldName(expr.participant, expr.field)} of ${name(expr.participant)} changes`;
            case 'binary': {
                if (expr.op !== 'and' && expr.op !== 'or') return expr.text;
                const joined = termsOf(expr, expr.op)
                    .map((term) => describe(term, true))
                    .join(` ${expr.op} `);
                return nested ? `(${joined})` : joined;
            }
            case 'not':
                if (expr.operand.k === 'exists' && expr.operand.operand.k === 'name' && aggregates.has(expr.operand.operand.name))
                    return `${name(expr.operand.operand.name)} is absent`;
                return `not (${describe(expr.operand)})`;
            case 'exists':
                if (expr.operand.k === 'name' && aggregates.has(expr.operand.name)) return `${name(expr.operand.name)} exists`;
                return expr.text;
            case 'member':
                if (expr.receiver.k === 'name' && aggregates.has(expr.receiver.name))
                    return `${name(expr.receiver.name)} is ${fieldName(expr.receiver.name, expr.member)}`;
                return expr.text;
            default:
                return expr.text;
        }
    };
    if (clause.form === 'allow') {
        const command = clause.command.target?.label?.trim() || clause.command.text;
        return `${command} is accepted while ${describe(clause.guard)}`;
    }
    if (clause.form === 'settled') return `once settled: ${describe(clause.body)}`;

    const terms = termsOf(clause.body, 'and');
    const step = terms.find((expr) => expr.k === 'ruleChange' || (expr.k === 'ruleState' && expr.operator === 'becomes'));
    if (step?.k === 'ruleChange' || step?.k === 'ruleState') {
        const action =
            step.k === 'ruleChange'
                ? `${fieldName(step.participant, step.field)} of ${name(step.participant)} cannot change`
                : `${name(step.participant)} cannot enter ${selectorLabels(step)}`;
        const guard = terms
            .filter((expr) => expr !== step)
            .map((expr) => describe(expr, true))
            .join(' and ');
        return guard ? `${action} while ${guard}` : action;
    }
    if (terms.length > 1 && terms.every((e): e is Extract<Expr, { k: 'ruleState' }> => e.k === 'ruleState' && e.operator === 'is')) {
        return `${terms.map((term) => describe(term)).join(' and ')} cannot coexist for the same ${rootName}`;
    }
    return `cannot hold for the same ${rootName}: ${describe(clause.body)}`;
}
