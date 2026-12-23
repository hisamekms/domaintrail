import { emitApplies } from '../model.js';
import { lifecyclesOf } from '../lifecycle.js';
import { commandsOf, kindsOf, statesOf, type AggregateDecl, type CommandDecl, type Expr, type RuleDecl } from '../source-model.js';
import { commandEffects } from './correlation.js';
import { reflexiveComparison } from './expressions.js';

export type Truth = boolean | undefined;
export interface Position {
    before?: { state?: string; kind?: string };
    after?: { state?: string; kind?: string };
}

const not = (value: Truth): Truth => (value === undefined ? undefined : !value);
const and = (left: Truth, right: Truth): Truth => (left === false || right === false ? false : left === true && right === true ? true : undefined);
const or = (left: Truth, right: Truth): Truth => not(and(not(left), not(right)));
const selected = (record: Position['before'], names: readonly string[]) =>
    record !== undefined && names.some((name) => name === record.state || name === record.kind);

/** Evaluate only the facts supplied by the state grid. An omitted participant is unknown, an empty position is absent. */
export function gridTruth(expr: Expr, positions: ReadonlyMap<string, Position>, evaluate: (e: Expr) => Truth, read: (e: Expr) => string | undefined): Truth {
    switch (expr.k) {
        case 'bool':
            return expr.value;
        case 'not':
            return not(evaluate(expr.operand));
        case 'binary': {
            const { op } = expr;
            const reflexive = reflexiveComparison(expr);
            if (reflexive !== undefined) return reflexive;
            if (op !== 'and' && op !== 'or' && op !== 'implies' && op !== '==' && op !== '!=') return undefined;
            const left = evaluate(expr.left);
            const right = evaluate(expr.right);
            if (op === 'and') return and(left, right);
            if (op === 'or') return or(left, right);
            if (op === 'implies') return or(not(left), right);
            if (left === undefined || right === undefined) return undefined;
            return op === '==' ? left === right : left !== right;
        }
        case 'conditional': {
            const test = evaluate(expr.test);
            if (test !== undefined) return evaluate(test ? expr.ifTrue : expr.ifFalse);
            const yes = evaluate(expr.ifTrue);
            return yes === evaluate(expr.ifFalse) ? yes : undefined;
        }
        case 'exists': {
            const name = read(expr.operand);
            const position = name === undefined ? undefined : positions.get(name);
            return position && position.before !== undefined;
        }
        case 'match': {
            const name = read(expr.subject);
            const position = name === undefined ? undefined : positions.get(name)?.before;
            const branch = position && expr.cases.find((c) => c.names.some(({ name }) => name === position.state || name === position.kind));
            return branch && evaluate(branch.body);
        }
        case 'ruleState': {
            const position = positions.get(expr.participant);
            if (!position) return undefined;
            const before = selected(position.before, expr.selectors);
            return expr.operator === 'is' ? before : !before && selected(position.after, expr.selectors);
        }
        case 'ruleChange': {
            const position = positions.get(expr.participant);
            if (!position) return undefined;
            return !position.before || !position.after ? false : undefined;
        }
        default:
            return undefined;
    }
}

export const GRID_LIMIT = 4096;

/** Successes in valid kind/state pairs, retaining the individual effects. */
export function gridOutcomes(aggregate: AggregateDecl, command: CommandDecl, positions: readonly Position[]) {
    const effects = commandEffects(aggregate, command);
    const records = positions.filter((position) => position.before !== undefined);
    const byRecord = new Map(records.map((position) => [JSON.stringify(position.before), position]));
    return new Map(
        positions.map((position) => {
            const { before } = position;
            const successes = effects.flatMap((effect) => {
                if (command.factory !== (before === undefined) || !effect.from.some((source) => source === before?.state)) return [];
                if (!before) {
                    return records
                        .filter((record) => record.before?.state === effect.to && (!effect.kind || record.before?.kind === effect.kind))
                        .map((after) => ({ after, effect }));
                }
                if (effect.kind && effect.kind !== before.kind) return [];
                const after = byRecord.get(JSON.stringify({ kind: before.kind, state: effect.to ?? before.state }));
                return after ? [{ after, effect }] : [];
            });
            return [position, successes];
        }),
    );
}

export function gridSuccesses(aggregate: AggregateDecl, command: CommandDecl, positions: readonly Position[]) {
    return new Map(
        [...gridOutcomes(aggregate, command, positions)].map(([position, successes]) => [
            position,
            successes.map(({ after, effect }) => ({ after, changes: effect.changes })),
        ]),
    );
}

export function effectEmits(effect: ReturnType<typeof commandEffects>[number], before: Position, after: Position) {
    return effect.emits.filter(({ when }) =>
        emitApplies(
            { when: when && { from: when.from.map(({ text }) => text), to: when.to.map(({ text }) => text) } },
            before.before?.state,
            after.before?.state,
        ),
    );
}

export const bindingKey = (p: RuleDecl['participants'][number]) => JSON.stringify([p.aggregate.target?.id, p.join?.text]);
export const gridSize = (dimensions: readonly Position[][]) => dimensions.reduce((size, positions) => size * positions.length, 1);

export function* gridRows(dimensions: readonly Position[][]): Generator<Position[]> {
    const size = gridSize(dimensions);
    for (let index = 0; index < size; index++) {
        let offset = index;
        yield dimensions.map((positions) => {
            const value = positions[offset % positions.length]!;
            offset = Math.floor(offset / positions.length);
            return value;
        });
    }
}

/** A dimension of the grid, including valid kind/state pairs and, for a step, the command's declared effects. */
export function positionsOf(aggregate: AggregateDecl, optional: boolean, step?: Extract<Expr, { k: 'ruleState' | 'ruleChange' }>): Position[] {
    const states = statesOf(aggregate);
    const kinds = kindsOf(aggregate);
    const records = (kinds.length ? lifecyclesOf(aggregate, true) : [{ kind: '*', validStates: states.map((s) => s.name) }]).flatMap(({ kind, validStates }) =>
        (states.length ? (validStates ?? []) : [undefined]).map((state) => ({ kind: kind === '*' ? undefined : kind, state })),
    );
    if (!step) return [...records.map((before) => ({ before })), ...(optional ? [{}] : [])];
    const positions = new Map<string, Position>();
    for (const command of commandsOf(aggregate)) {
        for (const effect of commandEffects(aggregate, command)) {
            for (const after of records) {
                if (effect.kind && effect.kind !== after.kind) continue;
                if (effect.to !== undefined && effect.to !== after.state) continue;
                const sources = command.factory
                    ? [undefined]
                    : records.filter((record) => record.kind === after.kind && effect.from.some((from) => record.state === (from ?? after.state)));
                for (const before of sources) {
                    const position = { before, after };
                    positions.set(JSON.stringify(position), position);
                    if (positions.size > GRID_LIMIT) return [...positions.values()];
                }
            }
        }
    }
    return [...positions.values()];
}
