import type { RuleSink } from '../diagnostics.js';
import { commandsOf, type AggregateDecl, type CommandDecl, type Expr, type RuleClause, type RuleDecl, type SourceModel } from '../source-model.js';
import { GRID_LIMIT, gridSuccesses, gridTruth, positionsOf, type Position, type Truth } from './rule-grid.js';
import { clauseReading } from './rule-reading.js';

type Participant = RuleDecl['participants'][number];
type Allow = Extract<RuleClause, { form: 'allow' }>;
type Step = Extract<Expr, { k: 'ruleState' | 'ruleChange' }>;
export interface CheckedClause {
    rule: RuleDecl;
    clause: RuleClause;
    reads: ReadonlyMap<Expr, string>;
    step?: Step;
}

const bindingKey = (p: Participant) => JSON.stringify([p.aggregate.target?.id, p.join?.text]);
const gridSize = (dimensions: readonly Position[][]) => dimensions.reduce((size, positions) => size * positions.length, 1);

function* rows(dimensions: readonly Position[][]): Generator<Position[]> {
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

function evaluate(checked: CheckedClause, positions: ReadonlyMap<string, Position>, writtenField?: string) {
    let unknown: Expr | undefined;
    const read = (expr: Expr) => checked.reads.get(expr);
    const truth = (expr: Expr): Truth => {
        const previousUnknown = unknown;
        // Field reads, functions and declared writes remain unknown on the state grid.
        const value = expr.k === 'ruleChange' && expr.field !== writtenField ? false : gridTruth(expr, positions, truth, read);
        unknown = value === undefined ? (unknown ?? expr) : previousUnknown;
        return value;
    };
    const { clause } = checked;
    const value = truth(clause.form === 'allow' ? clause.guard : clause.body);
    return { value, unknown };
}

function compareAllowNever(
    allowed: CheckedClause & { clause: Allow },
    forbidden: CheckedClause,
    mover: Participant,
    aggregate: AggregateDecl,
    command: CommandDecl,
    reading: string,
    model: SourceModel,
    sink: RuleSink,
): 'overflow' | undefined {
    const left = allowed.rule.participants;
    const right = forbidden.rule.participants;
    const matched = right.map((p) => {
        const matches = left.filter((candidate) => bindingKey(candidate) === bindingKey(p));
        return matches.length === 1 && right.filter((candidate) => bindingKey(candidate) === bindingKey(p)).length === 1 ? matches[0] : undefined;
    });
    const aligned = left.length === right.length && matched.every((p) => p !== undefined);
    const unshared = right.filter((_, i) => !matched[i]);
    const participants = [...left, ...unshared];
    const dimensions = participants.map((p) => {
        const counterpart = right[matched.indexOf(p)];
        return positionsOf(p.aggregate.target!, p.optional && (counterpart?.optional ?? true));
    });
    if (gridSize(dimensions) > GRID_LIMIT) return 'overflow';
    const readings = `Allow '${allowed.rule.id}' reads “${reading}”. Never '${forbidden.rule.id}' reads “${clauseReading(forbidden.rule, forbidden.clause, model)}”.`;

    const moverIndex = left.indexOf(mover);
    const successes = gridSuccesses(aggregate, command, dimensions[moverIndex]!);
    const rightIndices = right.map((p, i) => participants.indexOf(matched[i] ?? p));
    const step = forbidden.step;
    const stepParticipant = right.find((p) => p.name === step?.participant);
    const moverInNever = right[rightIndices.indexOf(moverIndex)];
    const change = step?.k === 'ruleChange' && stepParticipant === moverInNever ? step : undefined;
    let possible: string | undefined;
    for (const row of rows(dimensions)) {
        const outcomes = successes.get(row[moverIndex]!)!;
        if (!outcomes.length) continue;
        const guard = evaluate(allowed, new Map(left.map((p, i) => [p.name, row[i]!])));
        if (guard.value === false) continue;

        const pre = evaluate(forbidden, new Map(right.map((p, i) => [p.name, row[rightIndices[i]!]!])));
        if (pre.value === true) continue;

        const results = outcomes.map(({ after, changes }) => {
            const positions = new Map(
                right.map((p, i) => {
                    const index = rightIndices[i]!;
                    const before = row[index]!.before;
                    if (index !== moverIndex) return [p.name, { before, after: before }];
                    return [p.name, forbidden.step ? { before, after: after.before } : after];
                }),
            );
            const writtenField = changes.find(({ name }) => name === change?.field)?.name;
            return evaluate(forbidden, positions, writtenField);
        });
        if (results.every(({ value }) => value === false)) continue;
        const unknown = guard.unknown ?? pre.unknown ?? results.find((result) => result.unknown)?.unknown;
        const allViolate = results.every(({ value }) => value === true);
        if (aligned && allViolate && !unknown) {
            sink.error('M046', `Every success of '${command.name}' in an allowed binding violates '${forbidden.rule.id}'. ${readings}`, allowed.clause.at);
            return;
        }
        const terms = [
            ...(!aligned ? ['the rules bind different participants'] : []),
            ...(unknown ? [`'${unknown.text}' cannot be decided from the state grid`] : []),
            ...(!allViolate && results.some(({ value }) => value === false) ? ['only some successes may violate the never clause'] : []),
        ];
        possible ??= terms.join(', ');
    }
    if (possible !== undefined) {
        const through = aligned ? '' : ` through '${(unshared[0] ?? stepParticipant ?? moverInNever ?? right[0]!).name}'`;
        sink.warning('M047', `'${command.name}' can also be refused by '${forbidden.rule.id}'${through}. ${readings}`, allowed.clause.at, possible);
    }
    return undefined;
}

function checkSettledAfterAllow(
    allowed: CheckedClause & { clause: Allow },
    settled: CheckedClause,
    dimensions: readonly Position[][],
    mover: number,
    successes: ReturnType<typeof gridSuccesses>,
    policyTargets: ReadonlySet<CommandDecl>,
    model: SourceModel,
    sink: RuleSink,
): void {
    const participants = allowed.rule.participants;
    // Any policy delivery may already be pending. Ignore its trigger, routing and data requirements
    // so a possible repair cannot become a proof of incompatibility.
    const edges = participants.map((p, i) => {
        const aggregate = p.aggregate.target!;
        const positions = dimensions[i]!;
        const commands = commandsOf(aggregate).filter((command) => policyTargets.has(command));
        const targets = commands.map((command) => gridSuccesses(aggregate, command, positions));
        return new Map(positions.map((position) => [position, targets.flatMap((target) => target.get(position)!.map(({ after }) => after))]));
    });
    const indices = dimensions.map((positions) => new Map(positions.map((position, i) => [position, i])));
    const binding = (row: Position[]) => new Map(participants.map((p, i) => [p.name, row[i]!]));
    const seen = new Set<string>();
    const pending: Position[][] = [];
    const add = (row: Position[]): void => {
        const key = row.map((position, i) => indices[i]!.get(position)).join(',');
        if (seen.has(key)) return;
        seen.add(key);
        pending.push(row);
    };
    for (const row of rows(dimensions)) {
        const outcomes = successes.get(row[mover]!)!;
        if (!outcomes.length || evaluate(allowed, binding(row)).value === false) continue;
        for (const { after } of outcomes) add(row.with(mover, after));
    }
    for (const row of pending) {
        if (evaluate(settled, binding(row)).value !== false) return;
        for (const [index, position] of row.entries()) {
            for (const next of edges[index]!.get(position)!) add(row.with(index, next));
        }
    }
    if (seen.size) {
        const allowReading = clauseReading(allowed.rule, allowed.clause, model);
        const settledReading = clauseReading(settled.rule, settled.clause, model);
        sink.warning(
            'M047',
            `In rule '${allowed.rule.id}', no policy reaction after an allowed success reaches a state satisfying the settled clause. Its clauses read “${allowReading}” and “${settledReading}”.`,
            allowed.clause.at,
        );
    }
}

export function checkAllowConflicts(clauses: readonly CheckedClause[], policyTargets: ReadonlySet<CommandDecl>, model: SourceModel, sink: RuleSink): void {
    const invalidCommands = new Set(sink.items.filter(({ severity }) => severity === 'error').map(({ elementId }) => elementId));
    const byRoot = new Map<AggregateDecl, CheckedClause[]>();
    const settledByRule = new Map<RuleDecl, CheckedClause>();
    for (const checked of clauses) {
        if (checked.clause.form === 'settled') settledByRule.set(checked.rule, checked);
        if (checked.clause.form !== 'never') continue;
        const root = checked.rule.participants[0]!.aggregate.target!;
        const group = byRoot.get(root) ?? [];
        group.push(checked);
        byRoot.set(root, group);
    }

    for (const checked of clauses) {
        const { rule, clause } = checked;
        if (clause.form !== 'allow' || !clause.command.target || invalidCommands.has(clause.command.target.id)) continue;
        const allowed = { ...checked, clause };
        const command = clause.command.target;
        const moverIndex = rule.participants.findIndex((p) => p.name === clause.participant);
        const mover = rule.participants[moverIndex]!;
        const aggregate = mover.aggregate.target!;
        const reading = clauseReading(rule, clause, model);
        const root = rule.participants[0]!.aggregate.target!;
        const dimensions = rule.participants.map((p) => positionsOf(p.aggregate.target!, p.optional));
        const size = gridSize(dimensions);
        const settled = settledByRule.get(rule);
        const unchecked = [];
        if (size && size <= GRID_LIMIT) {
            const successes = gridSuccesses(aggregate, command, dimensions[moverIndex]!);
            const possible = [...rows(dimensions)].some(
                (row) =>
                    successes.get(row[moverIndex]!)!.length > 0 &&
                    evaluate(allowed, new Map(rule.participants.map((p, i) => [p.name, row[i]!]))).value !== false,
            );
            if (!possible) {
                sink.error(
                    'M046',
                    `The allow guard in rule '${rule.id}' cannot hold in a source state or kind of '${command.name}'. ${reading}.`,
                    clause.guard.at,
                );
                continue;
            }
            if (settled) checkSettledAfterAllow(allowed, settled, dimensions, moverIndex, successes, policyTargets, model, sink);
        } else if (size > GRID_LIMIT && settled) {
            unchecked.push(`settled not checked in '${rule.id}', which reads “${clauseReading(rule, settled.clause, model)}”`);
        }
        const moverKey = bindingKey(mover);
        for (const forbidden of byRoot.get(root) ?? []) {
            if (!forbidden.rule.participants.some((p) => bindingKey(p) === moverKey)) continue;
            if (compareAllowNever(allowed, forbidden, mover, aggregate, command, reading, model, sink) === 'overflow') {
                unchecked.push(`Never '${forbidden.rule.id}' reads “${clauseReading(forbidden.rule, forbidden.clause, model)}”`);
            }
        }
        if (unchecked.length) {
            sink.warning(
                'M047',
                `Binding grid exceeds ${GRID_LIMIT} rows for allow '${rule.id}', which reads “${reading}”. Unchecked clauses: ${unchecked.join('. ')}.`,
                clause.at,
            );
        }
    }
}
