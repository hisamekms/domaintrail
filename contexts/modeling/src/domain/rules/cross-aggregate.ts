import type { RuleSink } from '../diagnostics.js';
import type { PolicyModel } from '../model.js';
import {
    commandsOf,
    commonFields,
    type AggregateDecl,
    type CommandDecl,
    type Expr,
    type RuleClause,
    type RuleDecl,
    type SourceModel,
} from '../source-model.js';
import { cardinality } from '../types.js';
import { checkAllowConflicts, type CheckedClause } from './allow-conflicts.js';
import { checkReactionConflicts } from './reaction-conflicts.js';
import { commandEffects } from './correlation.js';
import { checkRuleExpression, childExprs, RESERVED_RULE_NAMES, type ExpressionFact } from './expressions.js';
import { GRID_LIMIT, gridTruth, positionsOf, type Position, type Truth } from './rule-grid.js';

type Participant = RuleDecl['participants'][number];
type BoundParticipant = Participant & { aggregate: Participant['aggregate'] & { target: AggregateDecl } };
type StateClause = Exclude<RuleClause, { form: 'allow' }>;
type Step = Extract<Expr, { k: 'ruleState' | 'ruleChange' }>;
type Bindings = ReadonlyMap<string, Pick<PolicyModel, 'binding'>>;

const stepAtom = (expr: Expr): expr is Step => expr.k === 'ruleChange' || (expr.k === 'ruleState' && expr.operator === 'becomes');
const joinTo = (aggregate: AggregateDecl, root: AggregateDecl) =>
    commonFields(aggregate).filter((f) => f.kind === 'references' && f.aggregate?.target === root && ['one', 'optional'].includes(cardinality(f.multiplicity)));

function checkParticipants(rule: RuleDecl, model: SourceModel, sink: RuleSink): BoundParticipant[] {
    const participants = rule.participants.filter((p): p is BoundParticipant => !!p.aggregate.target);
    const root = rule.participants[0];
    if (!rule.label?.trim()) sink.error('M041', `Rule '${rule.name}' needs a business label.`, rule.nameAt);
    if (rule.participants.length < 2) sink.error('M041', `Rule '${rule.name}' needs at least two participants.`, rule.nameAt);
    if (!participants.some((p) => p.aggregate.target.context === rule.context))
        sink.error('M041', `Context '${rule.context}' must own at least one participant aggregate of '${rule.name}'.`, rule.nameAt);
    const names = new Set<string>();
    for (const p of rule.participants) {
        if (names.has(p.name) || RESERVED_RULE_NAMES.has(p.name))
            sink.error('M041', `'${p.name}' must be a distinct, non-reserved participant name.`, p.nameAt);
        names.add(p.name);
        const aggregate = p.aggregate.target;
        if (!aggregate) sink.error('M041', `Cannot resolve participant aggregate '${p.aggregate.text}'.`, p.aggregate.at);
        if (p === root) {
            if (p.join || p.optional) sink.error('M041', 'The first participant is the required root and has no by reference.', p.at);
            continue;
        }
        const target = root?.aggregate.target;
        if (!aggregate || !target) continue;
        const candidates = joinTo(aggregate, target);
        const ref = candidates.find((f) => f.name === p.join?.text);
        if (!ref) {
            const hint = candidates.length
                ? `References to '${target.name}': ${candidates.map((f) => `by ${f.name}`).join(', ')}.`
                : `Aggregates with a single-valued reference to '${target.name}': ${
                      model.elements
                          .filter((entry) => entry.kind === 'aggregate' && joinTo(entry, target).length)
                          .map((entry) => entry.id)
                          .join(', ') || 'none'
                  }.`;
            sink.error(
                'M041',
                `Participant '${p.name}' needs a single-valued reference${p.join ? ` '${p.join.text}'` : ''} to root '${target.name}'.`,
                p.join?.at ?? p.at,
                hint,
            );
            continue;
        }
        if (p.optional && !ref.uniqueAt) sink.error('M041', `Optional participant '${p.name}' must join through a unique reference.`, p.at);
        const writer = commandsOf(aggregate).find(
            (command) => !command.factory && commandEffects(aggregate, command).some((effect) => effect.changes.some((change) => change.name === ref.name)),
        );
        if (writer)
            sink.error(
                'M042',
                `'${aggregate.name}.${writer.name}' can write the join reference '${ref.name}'. The binding must stay stable across commits.`,
                p.join?.at ?? p.at,
            );
    }
    return participants;
}

function checkStep(clause: StateClause, sink: RuleSink): Step | undefined {
    const atoms: Step[] = [];
    const visit = (expr: Expr, top: boolean) => {
        if (stepAtom(expr)) {
            atoms.push(expr);
            if (!top || clause.form !== 'never')
                sink.error('M042', 'A step atom must be a top-level conjunct of never.', expr.at, 'To accept a command, use `allow p.command while …`.');
        }
        for (const child of childExprs(expr)) visit(child, top && expr.k === 'binary' && expr.op === 'and');
    };
    visit(clause.body, true);
    if (atoms.length > 1) sink.error('M042', 'A rule may contain at most one step atom.', atoms[1]!.at);
    return atoms[0];
}

function checkGrid(
    rule: RuleDecl,
    clause: RuleClause,
    participants: readonly BoundParticipant[],
    step: Step | undefined,
    reads: ReadonlyMap<Expr, string>,
    sink: RuleSink,
): void {
    if (step?.k === 'ruleChange') {
        const aggregate = participants.find((p) => p.name === step.participant)!.aggregate.target;
        const writable = commandsOf(aggregate).some(
            (command) => !command.factory && commandEffects(aggregate, command).some((effect) => effect.changes.some((change) => change.name === step.field)),
        );
        if (!writable) {
            sink.error(
                'M043',
                `Rule '${rule.name}' has a body that is always false: no non-create command lists '${step.participant}.${step.field}' in changes.`,
                step.at,
            );
            return;
        }
    }
    const expression = clause.form === 'allow' ? clause.guard : clause.body;
    const dimensions = participants.map((p) => ({
        name: p.name,
        positions: positionsOf(p.aggregate.target, p.optional, step?.participant === p.name ? step : undefined),
    }));
    const size = dimensions.reduce((product, dimension) => product * dimension.positions.length, 1);
    const read = (expr: Expr) => reads.get(expr);
    if (!size || size > GRID_LIMIT) {
        if (clause.form === 'allow') {
            const positions = new Map<string, Position>();
            const evaluate = (expr: Expr): Truth => gridTruth(expr, positions, evaluate, read);
            reportConstantGuard(rule, clause.guard, evaluate(clause.guard), sink);
        }
        return;
    }

    const values = new Map<Expr, Set<Truth>>();
    const nodes: Expr[] = [];
    const collect = (expr: Expr) => {
        values.set(expr, new Set());
        nodes.push(expr);
        childExprs(expr).forEach(collect);
    };
    collect(expression);
    const row = new Map<string, Position>();
    const visit = (index: number) => {
        const dimension = dimensions[index];
        if (dimension) {
            for (const position of dimension.positions) {
                row.set(dimension.name, position);
                visit(index + 1);
            }
            return;
        }
        const cache = new Map<Expr, Truth>();
        const evaluate = (expr: Expr): Truth => {
            if (cache.has(expr)) return cache.get(expr);
            const truth = gridTruth(expr, row, evaluate, read);
            cache.set(expr, truth);
            return truth;
        };
        for (const expr of nodes) values.get(expr)?.add(evaluate(expr));
    };
    visit(0);

    const constant = (expr: Expr) => {
        const results = values.get(expr);
        return results?.size === 1 ? results.values().next().value : undefined;
    };
    const body = constant(expression);
    if (clause.form === 'allow') {
        reportConstantGuard(rule, clause.guard, body, sink);
        return;
    }
    if (body !== undefined) {
        sink.error('M043', `Rule '${rule.name}' has a body that is always ${body} across the binding grid.`, clause.body.at);
        return;
    }
    const live = new Set<string>();
    const constants = new Map<string, { expr: Expr; value: boolean }>();
    const mark = (expr: Expr, blocked?: { expr: Expr; value: boolean }): void => {
        const value = constant(expr);
        const enclosing = blocked ?? (value === undefined ? undefined : { expr, value });
        const participant = expr.k === 'ruleState' || expr.k === 'ruleChange' ? expr.participant : read(expr);
        if (participant) {
            if (expr === step || !enclosing) live.add(participant);
            else constants.set(participant, enclosing);
        }
        childExprs(expr).forEach((child) => mark(child, enclosing));
    };
    mark(clause.body);
    for (const [index, participant] of participants.entries()) {
        const folded = constants.get(participant.name);
        if (live.has(participant.name) || (index === 0 && !folded)) continue;
        const detail = folded ? `is read only in constant expressions such as '${folded.expr.text}' (always ${folded.value})` : 'is never read';
        sink.error('M043', `Participant '${participant.name}' ${detail} in rule '${rule.name}'.`, folded?.expr.at ?? participant.nameAt);
    }
}

function reportConstantGuard(rule: RuleDecl, guard: Expr, value: Truth, sink: RuleSink): void {
    if (value !== undefined) sink.error('M045', `The allow guard in rule '${rule.name}' is always ${value}.`, guard.at);
}

function checkAllow(clause: Extract<RuleClause, { form: 'allow' }>, rule: RuleDecl, sink: RuleSink): void {
    const mover = rule.participants.find((participant) => participant.name === clause.participant);
    if (!mover) sink.error('M045', `'${clause.participant}' must name a rule participant.`, clause.at);
    else if (mover.aggregate.target && !clause.command.target)
        sink.error('M045', `'${clause.command.text}' must name a command of '${mover.aggregate.target.name}'.`, clause.command.at);
    else if (clause.command.target?.factory)
        sink.error('M045', `An allow clause cannot name create command '${clause.command.text}' because it has no source state.`, clause.command.at);

    const visit = (expr: Expr): void => {
        if (stepAtom(expr)) sink.error('M045', 'An allow guard cannot contain a step atom.', expr.at);
        childExprs(expr).forEach(visit);
    };
    visit(clause.guard);
}

function readsOtherParticipant(clause: Extract<RuleClause, { form: 'allow' }>, reads: ReadonlyMap<Expr, string>): boolean {
    const visit = (expr: Expr): boolean => {
        const name = expr.k === 'ruleState' ? expr.participant : reads.get(expr);
        return (name !== undefined && name !== clause.participant) || childExprs(expr).some(visit);
    };
    return visit(clause.guard);
}

interface Reaction {
    source: CommandDecl;
    target: CommandDecl;
    aggregate: AggregateDecl;
    policy: string;
    familyKey?: string;
    sourceKey?: string;
}

/** The keys a bound edge equates on the emitter and target. A role without from emitter proves no such equality. */
function reactionsOf(model: SourceModel, bindings: Bindings): Reaction[] {
    const byEvent = new Map<string, CommandDecl[]>();
    const aggregates = new Map<CommandDecl, AggregateDecl>();
    for (const aggregate of model.elements) {
        if (aggregate.kind !== 'aggregate') continue;
        for (const command of commandsOf(aggregate)) {
            aggregates.set(command, aggregate);
            for (const event of new Set(
                commandEffects(aggregate, command)
                    .flatMap((effect) => effect.emits)
                    .map((emit) => emit.event.target?.id),
            )) {
                if (!event) continue;
                const emitters = byEvent.get(event) ?? [];
                emitters.push(command);
                byEvent.set(event, emitters);
            }
        }
    }
    return model.elements.flatMap((policy) => {
        if (policy.kind !== 'policy') return [];
        const { target } = policy.command;
        const aggregate = policy.aggregate.target;
        const event = policy.event.target;
        const binding = bindings.get(policy.id)?.binding;
        if (!target || !aggregate || !event || !binding || binding.status === 'invalid') return [];
        const route = binding.route;
        const field = route && event.members.find((candidate) => candidate.name === route.eventField);
        const role = field?.role;
        return (byEvent.get(event.id) ?? []).map((source) => {
            const from = aggregates.get(source);
            const keyRoot = role?.fromEmitter && field?.aggregate?.target;
            const sourceKey = keyRoot && from ? (role?.reference?.text ?? (keyRoot === from ? 'id' : joinTo(from, keyRoot)[0]?.name)) : undefined;
            return { source, target, aggregate, policy: policy.id, familyKey: route?.targetField, sourceKey };
        });
    });
}

type Reactions = ReadonlyMap<CommandDecl, readonly Reaction[]>;
type Escape = { root: AggregateDecl; rule: RuleDecl; clause: StateClause; prefix: readonly Reaction[]; detour: readonly Reaction[] };

function checkSettled(
    rule: RuleDecl,
    clause: StateClause,
    participants: readonly BoundParticipant[],
    bySource: Reactions,
    hasIncomingPolicy: boolean,
    sink: RuleSink,
): Escape[] {
    const root = participants[0]?.aggregate.target;
    if (!root) return [];
    const commands = new Set(participants.flatMap((participant) => commandsOf(participant.aggregate.target)));
    const types = new Set(participants.map((participant) => participant.aggregate.target));
    if (!hasIncomingPolicy && ![...commands].some((command) => bySource.has(command))) {
        sink.warning(
            'M044',
            `Nothing becomes pending for rule '${rule.name}'; its bindings are always settled.`,
            clause.body.at,
            'write the equivalent never (!(P))',
        );
        return [];
    }
    const returnPath = (first: Reaction): Reaction[] | undefined => {
        const queue = [[first]];
        const seen = new Set<CommandDecl>();
        for (const path of queue) {
            const { target, aggregate } = path.at(-1)!;
            // A return needs downstream work. The escaping edge itself does not establish family membership.
            if (path.length > 1 && (types.has(aggregate) || joinTo(aggregate, root).length)) return path;
            if (seen.has(target)) continue;
            seen.add(target);
            for (const edge of bySource.get(target) ?? []) queue.push([...path, edge]);
        }
        return undefined;
    };
    const queue = participants.flatMap((p, i) =>
        commandsOf(p.aggregate.target).map((command) => ({ command, key: i === 0 ? 'id' : (p.join?.text ?? ''), path: [] as Reaction[] })),
    );
    const seen = new Set<string>();
    const escapes: Escape[] = [];
    for (const { command, key, path } of queue) {
        const id = `${command.id}:${key}`;
        if (seen.has(id)) continue;
        seen.add(id);
        for (const edge of bySource.get(command) ?? []) {
            // Keep following work whose routing proves it is still on this root key.
            const targetKey = edge.familyKey;
            if (edge.sourceKey === key && targetKey) {
                queue.push({ command: edge.target, key: targetKey, path: [...path, edge] });
                continue;
            }
            const detour = returnPath(edge);
            if (detour) escapes.push({ root, rule, clause, prefix: path, detour });
        }
    }
    return escapes;
}

function reportEscapes(escapes: readonly Escape[], sink: RuleSink): void {
    const groups = new Map<string, { escape: Escape; rules: Set<string> }>();
    for (const escape of escapes) {
        const key = JSON.stringify([escape.root.id, escape.detour[0]!.source.id, ...escape.detour.map((edge) => edge.policy)]);
        const group = groups.get(key) ?? { escape, rules: new Set<string>() };
        if (escape.prefix.length < group.escape.prefix.length) group.escape = escape;
        group.rules.add(escape.rule.id);
        groups.set(key, group);
    }
    for (const { escape, rules } of groups.values()) {
        const edges = [...escape.prefix, ...escape.detour];
        const commandName = (command: CommandDecl) => command.id.replace(':', '.');
        const path = commandName(edges[0]!.source) + edges.map((edge) => ` —[${edge.policy}]→ ${commandName(edge.target)}`).join('');
        sink.warning(
            'M044',
            `Settled path for '${escape.root.id}' leaves the family and can return: ${path}. Bindings are unsupported scope while work is at ${escape.detour[0]!.aggregate.name}. Affected rules: ${[...rules].sort().join(', ')}.`,
            escape.clause.body.at,
        );
    }
}

export function checkCrossAggregateRules(
    model: SourceModel,
    bindings: Bindings,
    sink: RuleSink,
    record: (fact: ExpressionFact) => void,
    reviewPolicyDeliveries: boolean,
    externalEvents?: ReadonlySet<string>,
) {
    const rules = model.elements.filter((element) => element.kind === 'rule');
    const policyTargets = new Set<CommandDecl>();
    for (const element of model.elements) {
        if (element.kind === 'policy' && element.command.target) policyTargets.add(element.command.target);
    }
    for (const element of model.elements) {
        if (element.kind !== 'aggregate') continue;
        for (const command of commandsOf(element)) {
            if (command.reaction && !policyTargets.has(command))
                sink.error('M048', `Reaction command '${element.name}.${command.name}' must be targeted by a policy.`, command.nameAt);
        }
    }
    const reactions = rules.some((rule) => rule.clauses.some(({ form }) => form === 'settled')) ? reactionsOf(model, bindings) : [];
    const bySource = new Map<CommandDecl, Reaction[]>();
    for (const edge of reactions) {
        const edges = bySource.get(edge.source) ?? [];
        edges.push(edge);
        bySource.set(edge.source, edges);
    }
    const escapes: Escape[] = [];
    const checkedClauses: CheckedClause[] = [];
    for (const rule of rules) {
        const start = sink.items.length;
        const participants = checkParticipants(rule, model, sink);
        const [first, second, third] = rule.clauses;
        if (!first || third || (second && (first.form !== 'allow' || second.form !== 'settled'))) {
            sink.error('M045', 'Write one never, settled, or allow clause, or allow followed by settled.', third?.at ?? second?.at ?? rule.nameAt);
            continue;
        }
        const validParticipants = sink.items.length === start;
        for (const clause of rule.clauses) {
            const start = sink.items.length;
            if (clause.form === 'allow') checkAllow(clause, rule, sink);
            const step = clause.form === 'allow' ? undefined : checkStep(clause, sink);
            if (!validParticipants || sink.items.length !== start) continue;

            const body = clause.form === 'allow' ? clause.guard : clause.body;
            const reads = new Map<Expr, string>();
            if (
                !checkRuleExpression(rule, body, model, sink, (fact) => {
                    if (fact.symbol?.kind === 'frame' && fact.expression.k === 'name') reads.set(fact.expression, fact.symbol.name);
                    record(fact);
                })
            )
                continue;

            if (clause.form === 'allow' && !readsOtherParticipant(clause, reads))
                sink.error('M045', 'An allow guard must read a participant other than the mover.', clause.guard.at);
            checkGrid(rule, clause, participants, step, reads, sink);
            if (sink.items.length !== start) continue;
            checkedClauses.push({ rule, clause, reads, step });
            if (clause.form !== 'settled') continue;
            const hasIncomingPolicy = model.elements.some((policy) => {
                if (policy.kind !== 'policy' || !participants.some((p) => p.aggregate.target === policy.aggregate.target)) return false;
                const binding = bindings.get(policy.id)?.binding;
                return binding !== undefined && binding.status !== 'invalid';
            });
            escapes.push(...checkSettled(rule, clause, participants, bySource, hasIncomingPolicy, sink));
        }
    }
    reportEscapes(escapes, sink);
    checkAllowConflicts(checkedClauses, policyTargets, model, sink);
    return checkReactionConflicts(checkedClauses, model, bindings, sink, reviewPolicyDeliveries, externalEvents);
}
