import {
    elementOf,
    type CommandModel,
    type DomainModel,
    type ExprModel,
    type FieldModel,
    type FunctionModel,
    type exprModelIndex,
} from '@domaintrail/modeling';
import { exprChildren, UUID_PATTERN } from './checks.js';

/** An argument, followed by field names and list-element steps. */
export type InputPath = readonly [number, ...(string | null)[]];

type Literal = string | number | boolean | null;
type Operand = { readonly path: InputPath } | { readonly value: Literal; readonly type?: string; readonly scale?: number };
export type InputComparison = { readonly target: InputPath; readonly other: Operand };
type Scope = ReadonlyMap<string, readonly Operand[]>;

export function inputComparisons(
    model: DomainModel,
    index: ReturnType<typeof exprModelIndex>,
    command: CommandModel,
    expressions: readonly ExprModel[],
): readonly InputComparison[] {
    const found = new Map<string, InputComparison>();
    const functions = new Map<string, FunctionModel>(model.contexts.flatMap((ctx) => ctx.functions.map((fn) => [`${ctx.name}.${fn.name}`, fn] as const)));
    const subject: InputPath = [0];
    const params: InputPath = [command.factory ? 0 : 1];
    const active = new Set<string>();
    const append = (operands: readonly Operand[], step: string | null): Operand[] =>
        operands.flatMap((operand) => ('path' in operand ? [{ path: [...operand.path, step] }] : []));
    function operands(expr: ExprModel, scope: Scope): readonly Operand[] {
        const { symbol, type } = index.get(expr) ?? {};
        if (symbol?.kind === 'enumValue') return [{ value: symbol.name, type: type?.name }];
        switch (expr.k) {
            case 'null':
                return [{ value: null }];
            case 'int':
                return [{ value: expr.value, type: 'Int' }];
            case 'bool':
                return [{ value: expr.value, type: 'Bool' }];
            case 'string':
                return [{ value: expr.value, type: 'String' }];
            case 'decimal':
                return [{ value: expr.value, type: 'Decimal', scale: type?.scale }];
            case 'name':
                if (symbol?.kind === 'field') return [{ path: [...subject, expr.name] }];
                if (symbol?.kind === 'frame') return [{ path: subject }];
                return scope.get(expr.name) ?? [];
            case 'member':
                return append(operands(expr.receiver, scope), expr.member);
            case 'call':
                return inFunction(expr, scope, operands) ?? [];
            case 'conditional':
                return [...operands(expr.ifTrue, scope), ...operands(expr.ifFalse, scope)];
            case 'match':
                return expr.cases.flatMap((arm) => operands(arm.body, matchScope(expr.subject, arm.bindings, scope)));
            default:
                return [];
        }
    }
    function inFunction<T>(expr: Extract<ExprModel, { k: 'call' }>, scope: Scope, read: (body: ExprModel, scope: Scope) => T): T | undefined {
        const id = index.get(expr)?.symbol?.id;
        const fn = id === undefined ? undefined : functions.get(id);
        if (!fn || id === undefined || active.has(id)) return;
        const bindings: Scope = new Map(fn.params.map((p, i) => [p.name, operands(expr.args[i]!, scope)]));
        active.add(id);
        try {
            return read(fn.expr, bindings);
        } finally {
            active.delete(id);
        }
    }
    function matchScope(subject: ExprModel, bindings: readonly string[], scope: Scope): Scope {
        const paths = operands(subject, scope);
        return new Map([...scope, ...bindings.map((name) => [name, append(paths, name)] as const)]);
    }
    function elements(collection: ExprModel, scope: Scope): readonly Operand[] {
        if (collection.k === 'list') {
            return collection.items.flatMap((item) => (item.spread ? elements(item.value, scope) : operands(item.value, scope)));
        }
        if (collection.k === 'listMethod' && collection.method === 'filter') return elements(collection.collection, scope);
        if (collection.k === 'listMethod' && collection.method === 'map' && collection.param && collection.body) {
            return operands(collection.body, new Map([...scope, [collection.param, elements(collection.collection, scope)]]));
        }
        return append(operands(collection, scope), null);
    }
    function compare(left: readonly Operand[], right: readonly Operand[]): void {
        for (const target of left) {
            if (!('path' in target) || target.path.length < 2) continue;
            for (const other of right) {
                if ('path' in other && !target.path.includes(null) && JSON.stringify(other.path) === JSON.stringify(target.path)) continue;
                const comparison = { target: target.path, other };
                found.set(JSON.stringify(comparison), comparison);
            }
        }
    }
    function pair(left: readonly Operand[], right: readonly Operand[]): void {
        compare(left, right);
        compare(right, left);
    }
    function visit(expr: ExprModel, scope: Scope): void {
        switch (expr.k) {
            case 'binary':
                if (['eq', 'ne', 'lt', 'le', 'gt', 'ge'].includes(expr.op)) pair(operands(expr.left, scope), operands(expr.right, scope));
                break;
            case 'range':
                compare(operands(expr.operand, scope), [...operands(expr.lower, scope), ...operands(expr.upper, scope)]);
                break;
            case 'exists':
                compare(operands(expr.operand, scope), [{ value: null }]);
                break;
            case 'contains':
                pair(operands(expr.element, scope), elements(expr.collection, scope));
                break;
            case 'call':
                inFunction(expr, scope, visit);
                break;
            case 'quantifier':
            case 'listMethod':
                visit(expr.collection, scope);
                if (expr.param && expr.body) visit(expr.body, new Map([...scope, [expr.param, elements(expr.collection, scope)]]));
                return;
            case 'match': {
                visit(expr.subject, scope);
                const type = index.get(expr.subject)?.type?.name;
                if (type && elementOf(model, type)?.kind === 'enum') {
                    compare(
                        operands(expr.subject, scope),
                        expr.cases.flatMap((arm) => arm.names.map((value) => ({ value, type }))),
                    );
                }
                for (const arm of expr.cases) visit(arm.body, matchScope(expr.subject, arm.bindings, scope));
                return;
            }
        }
        for (const child of exprChildren(expr)) visit(child, scope);
    }

    const scope: Scope = new Map(command.params.map((param) => [param.name, [{ path: [...params, param.name] }]]));
    for (const expr of expressions) visit(expr, scope);
    return [...found.values()];
}

/** Exact comparison literals and neighbours at the numeric field's precision. */
export function comparisonValues(model: DomainModel, field: FieldModel, literal: Extract<Operand, { value: Literal }>): Literal[] {
    if (literal.value === null) return field.cardinality === 'optional' ? [null] : [];
    const type = field.type;
    const el = type.kind === 'ref' ? elementOf(model, type.ref) : undefined;
    if (el?.kind === 'enum') return literal.type === el.id ? [literal.value] : [];
    const base = type.kind === 'primitive' ? type.name : el?.kind === 'id' || el?.kind === 'primitive' ? el.base : undefined;
    const value = literal.value;
    if (typeof value === 'string' && literal.type === 'String') {
        if (base === 'UUID') return new RegExp(UUID_PATTERN).test(value) ? [value] : [];
        if (base && !['Bool', 'Int', 'Decimal'].includes(base)) return [value];
    }
    if (base === 'Bool' && typeof value === 'boolean') return [value];
    if (base === 'Int' && typeof value === 'number') return [value, value - 1, value + 1].filter(Number.isSafeInteger);
    if (base !== 'Decimal' || (literal.type !== 'Int' && literal.type !== 'Decimal')) return [];
    if (typeof value === 'number' && !Number.isInteger(value)) return [];
    const written = typeof value === 'number' ? BigInt(value).toString() : String(value);
    const [whole = '0', fraction = ''] = written.replace(/^-/, '').split('.');
    const scale = (type.kind === 'primitive' ? type.scale : el?.kind === 'primitive' ? el.scale : undefined) ?? literal.scale ?? fraction.length;
    const digits = `${whole}${fraction.padEnd(scale, '0')}`;
    const aligned = fraction.length <= scale ? BigInt(digits) : BigInt(digits.slice(0, whole.length + scale));
    const units = written.startsWith('-') ? -aligned : aligned;
    const format = (n: bigint): string => {
        const sign = n < 0n ? '-' : '';
        const magnitude = (n < 0n ? -n : n).toString().padStart(scale + 1, '0');
        return scale ? `${sign}${magnitude.slice(0, -scale)}.${magnitude.slice(-scale)}` : sign + magnitude;
    };
    return [units, units - 1n, units + 1n].map(format);
}
