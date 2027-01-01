import { elementOf, commandKinds, type AggregateModel, type DomainModel } from '../model.js';
import { commandsOf, kindsOf, lookup, lookupVisible, type CommandDecl, type Expr, type SourceModel } from '../source-model.js';
import { commandEffects } from './correlation.js';
import type { CommandStep, QuestionFinding, QuestionPath } from './question-paths.js';
import { positionsOf } from './rule-grid.js';

export type Literal = boolean | number | string | null | { enum: string };
export interface RecordState {
    state?: string;
    kind?: string;
    facts: ReadonlyMap<string, Literal>;
}

type Effect = ReturnType<typeof commandEffects>[number];
export interface Success {
    command: CommandDecl;
    before?: RecordState;
    after: RecordState;
    effect: Effect;
}

interface Instance {
    aggregate: string;
    key: string;
}

type Frame = Map<Instance, RecordState[]>;
export type QuestionOrder = 'pathFirst' | 'emitterFirst';

export function literal(expr: Expr | undefined, context: string, source: SourceModel): Literal | undefined {
    switch (expr?.k) {
        case 'null':
            return null;
        case 'bool':
        case 'string':
            return expr.value;
        case 'int':
            return expr.negative ? -expr.value : expr.value;
        case 'member': {
            if (expr.optional) return undefined;
            const parts = [expr.member];
            let receiver = expr.receiver;
            while (receiver.k === 'member' && !receiver.optional) {
                parts.unshift(receiver.member);
                receiver = receiver.receiver;
            }
            if (receiver.k !== 'name') return undefined;
            const name = [receiver.name, ...parts.slice(0, -1)].join('.');
            const type = lookup(source, name) ?? lookupVisible(source, context, name);
            return type?.kind === 'enum' && type.values.some((value) => value.name === expr.member) ? { enum: `${type.id}.${expr.member}` } : undefined;
        }
        default:
            return undefined;
    }
}

export const equalLiteral = (left: Literal, right: Literal) =>
    left !== null && right !== null && typeof left === 'object' && typeof right === 'object' ? left.enum === right.enum : left === right;
const recordKey = ({ state, kind }: RecordState) => JSON.stringify([state, kind]);

export function questionScenarios(model: DomainModel, source: SourceModel) {
    const aggregates = new Map(source.elements.flatMap((el) => (el.kind === 'aggregate' ? [[el.id, el] as const] : [])));
    const records = new Map(
        [...aggregates].map(([id, agg]) => [id, positionsOf(agg, false).map(({ before }) => ({ ...before, facts: new Map<string, Literal>() }))]),
    );
    const commands = new Map([...aggregates].map(([id, agg]) => [id, commandsOf(agg).map((command) => ({ command, effects: commandEffects(agg, command) }))]));
    const typedAggregate = (id: string): AggregateModel | undefined => {
        const value = elementOf(model, id);
        return value?.kind === 'aggregate' ? value : undefined;
    };

    const allStates = (instance: Instance) => records.get(instance.aggregate) ?? [];
    const effects = (action: CommandStep) => commands.get(action.aggregate)?.find(({ command }) => command.name === action.command)?.effects ?? [];

    function successes(
        action: CommandStep,
        states: RecordState[],
        exact?: (effect: Effect, before: RecordState | undefined, kind: string | undefined) => boolean,
    ) {
        const entry = commands.get(action.aggregate)?.find(({ command }) => command.name === action.command);
        if (!entry) return [];
        const { command, effects } = entry;
        const agg = typedAggregate(action.aggregate);
        const typed = agg?.commands.find(({ name }) => name === command.name);
        const kinds = agg && typed ? commandKinds(agg, typed) : ['*'];
        return kinds.flatMap((tag) => {
            const kind = tag === '*' ? undefined : tag;
            const beforeStates = command.factory ? [undefined] : states.filter((state) => state.kind === kind);
            return beforeStates.flatMap((before) =>
                effects.flatMap((effect): Success[] => {
                    if ((effect.kind && effect.kind !== kind) || (before && !effect.from.some((state) => state === before.state))) return [];
                    if (exact && !exact(effect, before, kind)) return [];
                    const facts = new Map(before?.facts);
                    const context = aggregates.get(action.aggregate)!.context;
                    for (const { name, value } of effect.changes) {
                        const assigned = literal(value, context, source);
                        if (assigned === undefined) facts.delete(name);
                        else facts.set(name, assigned);
                    }
                    const state = effect.to ?? before?.state;
                    if (agg?.kinds.length && state && !agg.validStates.find((row) => row.kind === kind)?.states.includes(state)) return [];
                    return [{ command, before, after: { state, kind, facts }, effect }];
                }),
            );
        });
    }

    function forward(instance: Instance, start: RecordState[], pending?: string, visit?: (success: Success) => void) {
        const joined = new Map<string, RecordState>();
        const queue: RecordState[] = [];
        function add(state: RecordState) {
            const key = recordKey(state);
            const known = joined.get(key);
            const facts = new Map(known?.facts ?? state.facts);
            if (known) {
                for (const [field, value] of facts) {
                    const incoming = state.facts.get(field);
                    if (incoming === undefined || !equalLiteral(value, incoming)) facts.delete(field);
                }
                if (facts.size === known.facts.size) return;
            }
            const next = { ...state, facts };
            joined.set(key, next);
            queue.push(next);
        }
        start.forEach(add);
        for (const state of queue) {
            for (const { command } of commands.get(instance.aggregate) ?? []) {
                if (command.factory || command.id === pending) continue;
                for (const success of successes({ aggregate: instance.aggregate, command: command.name, id: command.id }, [state])) {
                    visit?.(success);
                    add(success.after);
                }
            }
        }
        return [...joined.values()];
    }

    function scenario(finding: QuestionFinding, path: QuestionPath, order: QuestionOrder) {
        const emitter = finding.edge.emitter;
        const relation = path.targetRelation;
        const route = finding.edge.binding.route;
        const family = relation.kind !== 'unknown' && route ? relation.root : undefined;
        const instances: Instance[] = [];
        const instanceFor = (aggregate: string, key: string | undefined, fresh = false) => {
            const field = family ? typedAggregate(aggregate)?.fields.find((f) => f.name === key && f.target === family) : undefined;
            const share = !fresh && (key === 'id' || field?.unique);
            const existing = share && instances.find((node) => node.aggregate === aggregate && node.key === key);
            if (existing) return existing;
            const node = { aggregate, key: key ?? '' };
            instances.push(node);
            return node;
        };
        const emitterNode = emitter && instanceFor(emitter.aggregate, relation.kind !== 'unknown' ? relation.emitterField : undefined);
        const last = path.edges.at(-1);
        const pathActions = [...path.edges.map((edge) => edge.emitter!), finding.competing];
        const pathKeys = Array<string | undefined>(pathActions.length).fill(undefined);
        if (family) {
            pathKeys[0] = relation.kind === 'unknown' ? undefined : relation.initiatorField;
            pathKeys[pathActions.length - 1] = last?.binding.route?.targetField ?? route?.targetField;
            for (let i = path.edges.length - 1; i >= 0; i--) pathKeys[i] = path.edges[i].binding.route?.emitterField;
        }
        const pathNodes = pathActions.map(({ aggregate }, i) => instanceFor(aggregate, pathKeys[i]));
        const target = relation.kind === 'sameInstance' ? pathNodes.at(-1)! : instanceFor(finding.edge.target.aggregate, route?.targetField, true);
        const [initiator] = pathNodes;
        const second = order === 'pathFirst' ? emitter : pathActions[0];
        const firstNode = order === 'pathFirst' ? initiator : emitterNode;
        const secondNode = order === 'pathFirst' ? emitterNode : initiator;
        const statesAt = (frame: Frame, instance: Instance) => frame.get(instance) ?? allStates(instance);
        const emits = (edge: QuestionFinding['edge']) => (effect: Effect, before: RecordState | undefined, kind: string | undefined) =>
            edge.emissions.some(
                (emission) => emission.from === before?.state && emission.to === effect.to && emission.kind === kind && emission.outcome === effect.outcome,
            );
        const competing = (effect: Effect, before: RecordState | undefined, kind: string | undefined) =>
            finding.transitions.some((pair) => pair.from === before?.state && pair.to === effect.to && pair.kind === kind);
        const pathEffect = (index: number) => (path.edges[index] ? emits(path.edges[index]) : competing);
        const write = (frame: Frame, instance: Instance, next: Success[]) => {
            frame.set(
                instance,
                next.map(({ after }) => after),
            );
            return next.length > 0;
        };
        const pathAttempts: Success[][] = [];
        let competingAttempts: Success[] = [];
        let firstSuccesses = order === 'emitterFirst' && emitter && emitterNode ? successes(emitter, allStates(emitterNode), emits(finding.edge)) : [];
        const runPath = (frame: Frame, from: number) => {
            for (let i = from; i < pathActions.length; i++) {
                const attempts = successes(pathActions[i], statesAt(frame, pathNodes[i]), pathEffect(i));
                pathAttempts[i] = attempts;
                if (i === 0) firstSuccesses = attempts;
                if (i === pathActions.length - 1) competingAttempts = attempts;
                if (!write(frame, pathNodes[i], attempts)) return false;
            }
            return true;
        };

        const immediate: Frame = new Map();
        const feasible = order === 'pathFirst' ? runPath(immediate, 0) : !!emitterNode && write(immediate, emitterNode, firstSuccesses);
        const pending = order === 'emitterFirst' ? finding.edge.target.id : undefined;
        const lasting = new Map([...immediate].map(([node, states]) => [node, forward(node, states, node === target ? pending : undefined)]));
        const attempts = second && secondNode && feasible ? successes(second, statesAt(lasting, secondNode)) : [];
        const afterBoth = new Map(lasting);
        const causal =
            second && secondNode ? successes(second, statesAt(lasting, secondNode), order === 'pathFirst' ? emits(finding.edge) : pathEffect(0)) : [];
        if (order === 'emitterFirst') pathAttempts[0] = causal;
        if (order === 'emitterFirst' && pathActions.length === 1) competingAttempts = causal;
        const both = feasible && secondNode && write(afterBoth, secondNode, causal) && (order === 'pathFirst' || runPath(afterBoth, 1));
        // The pending delivery has been rejected here. Subsequent calls may
        // still run the same command if another transition makes it available.
        const region = new Map([...afterBoth].map(([node, states]) => [node, forward(node, states)]));
        // Replay the pending reaction before the competing command. A write
        // or emission matters even when the final target state is the same.
        const skipped = successes(
            finding.edge.target,
            competingAttempts.flatMap(({ before }) => (before ? [before] : [])),
        );
        const losesState = (state: string) =>
            skipped.some(({ after }) => {
                const competition = successes(finding.competing, [after], competing);
                const alternate = competition.length ? competition.map((success) => success.after) : [after];
                return forward(target, alternate).some((record) => record.state !== state);
            });
        const dependsOnRejection = (state: string) =>
            skipped.some(({ effect }) => effect.changes.length || effect.emits.some(({ multiplicity }) => multiplicity?.upper !== 0)) || losesState(state);
        const reactions = [
            ...path.edges.map(({ target: command }, index) => ({ command, node: pathNodes[index + 1] })),
            { command: finding.edge.target, node: target },
        ];
        const first = order === 'pathFirst' ? pathActions[0] : emitter;
        return {
            family,
            instances,
            first,
            firstNode,
            secondNode,
            second,
            target,
            immediate,
            lasting,
            laterSteps(node: Instance) {
                const steps: Success[] = [];
                forward(node, immediate.get(node) ?? [], node === target ? pending : undefined, (success) => steps.push(success));
                return steps;
            },
            attempts,
            firstSuccesses,
            causal,
            region,
            dependsOnRejection,
            skipped,
            losesState,
            reactions,
            pathAttempts: pathAttempts.slice(1),
            commit: (node: Instance) => (node === secondNode ? causal.map(({ after }) => after) : statesAt(lasting, node)),
            effects,
            both,
            feasible,
            statesAt,
            allStates,
            typedAggregate,
            successes,
        };
    }
    return { evaluate: scenario, allStates, successes, effects };
}

export type QuestionScenario = ReturnType<ReturnType<typeof questionScenarios>['evaluate']>;

export function requirementsOf(source: SourceModel, command: CommandDecl, aggregate: string, kind: string | undefined) {
    const agg = lookup(source, aggregate);
    const caseRequirements =
        agg?.kind === 'aggregate' && kind
            ? kindsOf(agg)
                  .find((declaration) => declaration.name === kind)
                  ?.cases.find((c) => c.command.target === command)?.requirements
            : undefined;
    return [...command.requirements, ...(caseRequirements ?? [])];
}
