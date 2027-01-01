import { commandsOf, kindsOf, statesOf, type AggregateDecl, type CommandDecl, type KindDecl, type StateDecl } from './source-model.js';

const appliesTo = (command: CommandDecl, kind: KindDecl | undefined): boolean => !command.ofKind || command.ofKind === kind?.name;

const outcomesOf = (command: CommandDecl, kind: KindDecl | undefined) => [
    ...command.outcomes,
    ...(kind?.cases.filter((c) => c.command.text === command.name).flatMap((c) => c.outcomes) ?? []),
];

const initialsOf = (scope: AggregateDecl | KindDecl) => scope.members.flatMap((m) => (m.kind === 'initial' ? [m.state] : []));

export interface LifecycleReachability {
    kind: string;
    initial: string[];
    creationTargets: string[];
    reachableFromInitial: string[];
    reachable: string[];
    validStates?: string[];
}

/** Initial and reachable lifecycle states, independently for each aggregate kind. */
export function lifecyclesOf(aggregate: AggregateDecl, includeValidStates = false): LifecycleReachability[] {
    const kinds = kindsOf(aggregate);
    const commands = commandsOf(aggregate);
    if (!statesOf(aggregate).length && kinds.length)
        return kinds.map((kind) => ({
            kind: kind.name,
            initial: [],
            creationTargets: [],
            reachableFromInitial: [],
            reachable: [],
            ...(includeValidStates ? { validStates: [] } : {}),
        }));
    const commonInitials = initialsOf(aggregate).map((ref) => ref.text);
    return (kinds.length ? kinds : [undefined]).map((kind) => {
        const applicable = commands.filter((c) => appliesTo(c, kind));
        const steps = applicable.filter((c) => !c.factory);
        const creationTargets = applicable
            .filter((c) => c.factory)
            .flatMap((c) => [...outcomesOf(c, kind).map((o) => o.to.text), ...c.transitions.flatMap((t) => t.to.map((r) => r.text))]);
        const initial = new Set([...commonInitials, ...(kind ? initialsOf(kind).map((ref) => ref.text) : []), ...(kind ? creationTargets : [])]);
        const reachableFromInitial = new Set(initial);
        const reachable = new Set([...initial, ...creationTargets]);
        const valid = new Set(initial);
        let changed = true;
        while (changed) {
            changed = false;
            for (const cmd of steps) {
                for (const transition of cmd.transitions.filter((t) => t.to.length === 1))
                    if (transition.from.some((f) => reachable.has(f.text)) && !reachable.has(transition.to[0]!.text)) {
                        reachable.add(transition.to[0]!.text);
                        changed = true;
                    }
                for (const outcome of outcomesOf(cmd, kind))
                    if (outcome.from.some((f) => reachable.has(f.text)) && !reachable.has(outcome.to.text)) {
                        reachable.add(outcome.to.text);
                        changed = true;
                    }
            }
        }
        if (includeValidStates) {
            let validChanged = true;
            while (validChanged) {
                validChanged = false;
                for (const cmd of steps) {
                    for (const transition of cmd.transitions)
                        if (transition.from.some((f) => valid.has(f.text)))
                            for (const target of transition.to)
                                if (!valid.has(target.text)) {
                                    valid.add(target.text);
                                    validChanged = true;
                                }
                    for (const outcome of outcomesOf(cmd, kind))
                        if (outcome.from.some((f) => valid.has(f.text)) && !valid.has(outcome.to.text)) {
                            valid.add(outcome.to.text);
                            validChanged = true;
                        }
                }
            }
        }
        // Keep reachability from lifecycle initials separate from reachability that also starts at all factory targets.
        let initialChanged = true;
        while (initialChanged) {
            initialChanged = false;
            for (const cmd of steps) {
                for (const transition of cmd.transitions.filter((t) => t.to.length === 1))
                    if (transition.from.some((f) => reachableFromInitial.has(f.text)) && !reachableFromInitial.has(transition.to[0]!.text)) {
                        reachableFromInitial.add(transition.to[0]!.text);
                        initialChanged = true;
                    }
                for (const outcome of outcomesOf(cmd, kind))
                    if (outcome.from.some((f) => reachableFromInitial.has(f.text)) && !reachableFromInitial.has(outcome.to.text)) {
                        reachableFromInitial.add(outcome.to.text);
                        initialChanged = true;
                    }
            }
        }
        const validStates = statesOf(aggregate)
            .map((s) => s.name)
            .filter((state) => valid.has(state));
        return {
            kind: kind?.name ?? '*',
            initial: [...initial],
            creationTargets,
            reachableFromInitial: [...reachableFromInitial],
            reachable: [...reachable],
            ...(includeValidStates && { validStates: validStates.length ? validStates : statesOf(aggregate).map((s) => s.name) }),
        };
    });
}

interface LifecycleEdge {
    from: StateDecl | undefined;
    to: StateDecl;
    command?: CommandDecl;
}

interface LifecycleGraph {
    kind: KindDecl | undefined;
    states: StateDecl[];
    /** The undefined key is the point of creation, before the aggregate has a state. */
    outgoing: Map<StateDecl | undefined, LifecycleEdge[]>;
}

/** State-changing edges and creation edges of each kind, without evaluating guards. */
export function lifecycleGraphsOf(aggregate: AggregateDecl, { includeDeclaredInitials = false } = {}): LifecycleGraph[] {
    const states = statesOf(aggregate);
    if (!states.length) return [];
    const kinds = kindsOf(aggregate);
    const commands = commandsOf(aggregate);
    return (kinds.length ? kinds : [undefined]).map((kind) => {
        const outgoing: LifecycleGraph['outgoing'] = new Map();
        const addEdge = (from: StateDecl | undefined, to: StateDecl | undefined, command?: CommandDecl): void => {
            if (!to || from === to) return;
            const edges = outgoing.get(from);
            const edge = { from, to, command };
            if (edges) edges.push(edge);
            else outgoing.set(from, [edge]);
        };
        const applicable = commands.filter((c) => appliesTo(c, kind));
        for (const command of applicable) {
            const outcomes = outcomesOf(command, kind).map((o) => ({ from: o.from, to: [o.to] }));
            for (const step of [...command.transitions, ...outcomes]) {
                for (const to of step.to) {
                    if (command.factory) addEdge(undefined, to.target, command);
                    else for (const from of step.from) if (from.target) addEdge(from.target, to.target, command);
                }
            }
        }
        if (includeDeclaredInitials || !applicable.some((c) => c.factory))
            for (const initial of [...initialsOf(aggregate), ...(kind ? initialsOf(kind) : [])]) addEdge(undefined, initial.target);
        return { kind, states, outgoing };
    });
}

/** Search from creation, retaining the edge that first reached each state. */
export function pathsFromCreation(graph: LifecycleGraph, without?: CommandDecl): Map<StateDecl, LifecycleEdge> {
    const paths = new Map<StateDecl, LifecycleEdge>();
    const queue: (StateDecl | undefined)[] = [undefined];
    for (const state of queue) {
        for (const edge of graph.outgoing.get(state) ?? []) {
            if ((without && edge.command === without) || paths.has(edge.to)) continue;
            paths.set(edge.to, edge);
            queue.push(edge.to);
        }
    }
    return paths;
}

/** Walk backwards from states with no outgoing state change. */
export function statesLeadingToTerminal(graph: LifecycleGraph): Set<StateDecl> {
    const incoming = new Map<StateDecl, StateDecl[]>();
    for (const from of graph.states)
        for (const { to } of graph.outgoing.get(from) ?? []) {
            const predecessors = incoming.get(to);
            if (predecessors) predecessors.push(from);
            else incoming.set(to, [from]);
        }
    const reached = new Set(graph.states.filter((state) => !graph.outgoing.has(state)));
    for (const state of reached) for (const from of incoming.get(state) ?? []) reached.add(from);
    return reached;
}
