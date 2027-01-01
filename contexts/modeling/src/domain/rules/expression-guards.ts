import type { Expr } from '../source-model.js';

/** Dotted path of a NameRef / MemberAccess chain, used to track presence guards. */
export function pathOf(expr: Expr): string | undefined {
    if (expr.k === 'name') return expr.name;
    if (expr.k === 'member') {
        const receiver = pathOf(expr.receiver);
        if (receiver !== undefined) return `${receiver}.${expr.member}`;
    }
    return undefined;
}

/** The key of the fact that an expression is not zero, among the paths of Scope.present. */
export const nonZeroKey = (expr: Expr): string => `≠0 ${expr.text}`;

interface Guard {
    key: string;
    test: Expr;
    operand: Expr;
}

/** The presence and nonzero facts the type checker takes from a test and the expressions that supply them. */
export function guardFacts(expr: Expr, holds: boolean, step?: () => void): Guard[] {
    step?.();
    if (expr.k === 'exists') {
        const path = pathOf(expr.operand);
        if (!holds || !path) return [];
        // `x?.f != null` also shows that each receiver read with `?.` is present.
        const facts: Guard[] = [{ key: path, test: expr, operand: expr.operand }];
        for (let member: Expr = expr.operand; member.k === 'member'; member = member.receiver) {
            step?.();
            const key = member.optional ? pathOf(member.receiver) : undefined;
            if (key) facts.push({ key, test: expr, operand: member.receiver });
        }
        return facts.reverse();
    }
    if (expr.k === 'not') return guardFacts(expr.operand, !holds, step);
    if (expr.k !== 'binary') return [];
    const { op, left, right } = expr;
    if ((op === 'and' && holds) || ((op === 'or' || op === 'implies') && !holds))
        return [...guardFacts(left, op !== 'or', step), ...guardFacts(right, holds, step)];

    // `d != 0`, `d > 0`, `d < 0` holding, or `d == 0` not holding, exclude zero.
    if (op !== '!=' && op !== '==' && op !== '>' && op !== '<') return [];
    const zero = (operand: Expr): boolean => (operand.k === 'int' || operand.k === 'decimal') && Number(operand.value) === 0;
    const operand = zero(right) ? left : zero(left) ? right : undefined;
    return operand && (op === '==' ? !holds : holds) ? [{ key: nonZeroKey(operand), test: expr, operand }] : [];
}

export const guards = (expr: Expr, holds: boolean): string[] => guardFacts(expr, holds).map(({ key }) => key);
