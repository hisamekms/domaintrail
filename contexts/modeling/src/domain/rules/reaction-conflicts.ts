import type { RuleSink } from '../diagnostics.js';
import type { PolicyModel } from '../model.js';
import {
    commandsOf,
    commonFields,
    includedFields,
    fieldsOf,
    invariantsOf,
    kindsOf,
    statesOf,
    type AggregateDecl,
    type CommandDecl,
    type EventDecl,
    type Expr,
    type PolicyDecl,
    type TypeDecl,
    type SourceModel,
} from '../source-model.js';
import { cardinality } from '../types.js';
import type { CheckedClause } from './allow-conflicts.js';
import { commandEffects } from './correlation.js';
import { bindingKey, effectEmits, GRID_LIMIT, gridOutcomes, gridRows, gridSize, gridTruth, positionsOf, type Position, type Truth } from './rule-grid.js';

type Bindings = ReadonlyMap<string, Pick<PolicyModel, 'binding'>>;
type Effect = ReturnType<typeof commandEffects>[number];
type Never = CheckedClause & { clause: Exclude<CheckedClause['clause'], { form: 'allow' }> };
type Emitter = { command: CommandDecl; aggregate: AggregateDecl };
type Role = { aggregate: AggregateDecl; field: string };
type Route = {
    application: boolean;
    declaration: PolicyDecl;
    event: EventDecl;
    root?: AggregateDecl;
    sources: Emitter[];
    sourceRoles: Map<CommandDecl, Role>;
    target: Role;
    command: CommandDecl;
};
type Dimension = Role & { key: string; positions: Position[]; starts: Set<Position>; dataGap?: string };
type RuleGap = { reason: string; rule: Never };
type Block = { refused: Never[]; unknown: boolean; change?: RuleGap };
type Edge = Block & {
    from: number;
    to: number;
    mover: number;
    command: CommandDecl;
    emits: Set<EventDecl>;
    outcome?: string;
    dataGap?: string;
};
type Graph = {
    dimensions: Dimension[];
    rows: Position[][];
    starts: { row: number; block: Block; dataGap?: string }[];
    edges: Edge[][];
};
type FamilyRoute = { route: Route; target: number; sources: Map<CommandDecl, number> };
const SEARCH_LIMIT = GRID_LIMIT * 8;
const TRANSITION_LIMIT = GRID_LIMIT * 64;

type Mode = 'baseline' | 'definite' | 'possible' | 'supported' | 'clear';
type SearchNode = { row: number; pending: bigint; previous?: SearchNode; edge?: Edge; gap?: string; incoming: Link[] };
type Link = { from: SearchNode; edge: Edge; emission?: boolean };
type Search = {
    witness?: Edge[];
    opportunities: Map<string, string>;
    blockers: Set<Never>;
    refusedEdges: Map<Never, Set<Edge>>;
    uncertain: Set<Never>;
    gap?: string;
    overflow?: boolean;
};
export interface PolicyDelivery {
    policy: string;
    event: string;
    target: string;
    family: string;
    live: boolean;
    available: ReadonlyMap<string, string>;
    lost: ReadonlyMap<string, string>;
    rules: readonly string[];
}

const commandName = (command: CommandDecl) => command.id.replace(':', '.');
const roleKey = ({ aggregate, field }: Role) => JSON.stringify([aggregate.id, field === 'id' ? undefined : field]);
const uniqueJoin = ({ aggregate, field }: Role) => field === 'id' || commonFields(aggregate).some((f) => f.name === field && f.uniqueAt);

function routesOf(model: SourceModel, bindings: Bindings): Route[] {
    const emitters = new Map<EventDecl, Emitter[]>();
    for (const aggregate of model.elements) {
        if (aggregate.kind !== 'aggregate') continue;
        for (const command of commandsOf(aggregate)) {
            const events = new Set(
                commandEffects(aggregate, command).flatMap(({ emits }) => emits.flatMap(({ event }) => (event.target ? [event.target] : []))),
            );
            for (const event of events) {
                const list = emitters.get(event) ?? [];
                list.push({ aggregate, command });
                emitters.set(event, list);
            }
        }
    }
    return model.elements.flatMap((declaration) => {
        if (declaration.kind !== 'policy') return [];
        const binding = bindings.get(declaration.id)?.binding;
        const { target: aggregate } = declaration.aggregate;
        const { target: command } = declaration.command;
        const { target: event } = declaration.event;
        if (!aggregate || !command || !event || !binding || binding.status === 'invalid') return [];
        const sources = emitters.get(event);
        if (!sources?.length) return [];
        const field = event.members.find(({ name }) => name === binding.route?.eventField);
        const root = field?.role?.fromEmitter ? field.aggregate?.target : undefined;
        const sourceRoles = new Map<CommandDecl, Role>();
        if (root && field?.role) {
            for (const source of sources) {
                const references = commonFields(source.aggregate).filter(
                    (f) => f.kind === 'references' && f.aggregate?.target === root && ['one', 'optional'].includes(cardinality(f.multiplicity)),
                );
                const key = field.role.reference?.text ?? (source.aggregate === root ? 'id' : references.length === 1 ? references[0]!.name : undefined);
                if (key) sourceRoles.set(source.command, { aggregate: source.aggregate, field: key });
            }
        }
        return [
            {
                application: binding.status === 'application',
                declaration,
                event,
                sources,
                sourceRoles,
                root,
                target: { aggregate, field: binding.route?.targetField ?? '' },
                command,
            },
        ];
    });
}

function dimension(role: Role): Dimension | undefined {
    const { aggregate, field } = role;
    const kinds = kindsOf(aggregate);
    const states = statesOf(aggregate);
    const common = aggregate.members.filter((m) => m.kind === 'initial').map((m) => m.state.text);
    const initials = new Map(
        (kinds.length ? kinds : [undefined]).map((kind) => [
            kind?.name,
            new Set([...common, ...(kind?.members.flatMap((m) => (m.kind === 'initial' ? [m.state.text] : [])) ?? [])]),
        ]),
    );
    if (states.length) {
        const creates = commandsOf(aggregate)
            .filter(({ factory }) => factory)
            .flatMap((command) => commandEffects(aggregate, command));
        if ([...initials].some(([kind, initial]) => !initial.size && !creates.some((effect) => !effect.kind || effect.kind === kind))) return undefined;
    }
    // A reference can carry a root key even when the root record is missing.
    const positions = positionsOf(aggregate, true);
    const starts = new Set(positions.filter(({ before }) => !before || !states.length || initials.get(before.kind)?.has(before.state!)));
    const invariant = [...invariantsOf(aggregate.members), ...[...states, ...kinds].flatMap(({ members }) => invariantsOf(members))][0];
    const fields = [
        ...commonFields(aggregate),
        ...includedFields(aggregate).map(({ field }) => field),
        ...[...states, ...kinds].flatMap(({ members }) => fieldsOf(members)),
    ];
    const dataGap = invariant ? `invariant '${aggregate.name}.${invariant.name}'` : fields.map(({ type }) => typeGap(type?.decl?.target)).find(Boolean);
    return { aggregate, field, key: roleKey(role), positions, starts, dataGap };
}

function typeGap(type?: TypeDecl, seen = new Set<TypeDecl>()): string | undefined {
    if (!type || seen.has(type)) return undefined;
    seen.add(type);
    if (type.kind === 'verified' || ((type.kind === 'primitive' || type.kind === 'id') && (type.constraint || type.invariants.length)))
        return `data constraint on '${type.name}'`;
    const members = type.kind === 'union' ? type.variants.flatMap(({ members }) => members) : 'members' in type ? type.members : [];
    if (invariantsOf(members).length) return `invariant on '${type.name}'`;
    const fields = [...fieldsOf(members), ...('fieldSets' in type ? includedFields(type).map(({ field }) => field) : [])];
    return fields.map(({ type: fieldType }) => typeGap(fieldType?.decl?.target, seen)).find(Boolean);
}

function dataRequirement(dimension: Dimension, command: CommandDecl, effect: Effect, kind?: string): string | undefined {
    const commandCase = kindsOf(dimension.aggregate)
        .find(({ name }) => name === kind)
        ?.cases.find((c) => c.command.target === command);
    const requirement = command.requirements[0] ?? commandCase?.requirements[0];
    if (requirement) return `requirement '${requirement.name}' on ${commandName(command)}`;
    const outcome = (commandCase?.outcomes ?? command.outcomes).find(({ name }) => name === effect.outcome);
    if (outcome?.select) return `outcome selection for '${outcome.name}' on ${commandName(command)}`;
    if (outcome?.ensures || command.ensures) return `postcondition on ${commandName(command)}`;
    if (dimension.dataGap) return dimension.dataGap;
    const parameterGap = command.params.map(({ type }) => typeGap(type?.decl?.target)).find(Boolean);
    if (parameterGap) return parameterGap;
    for (const { name, value } of effect.changes) {
        if (value && (value.k !== 'name' || !command.params.some((param) => param.name === value.name)))
            return `assignment to '${name}' on ${commandName(command)}`;
    }
    if (command.factory && dimension.field !== 'id') {
        const value = effect.changes.find(({ name }) => name === dimension.field)?.value;
        if (value?.k !== 'name' || !command.params.some(({ name }) => name === value.name))
            return `creation of join '${dimension.aggregate.name}.${dimension.field}'`;
    }
    return undefined;
}

function emissionDataGap(events: ReadonlySet<EventDecl>) {
    for (const event of events) {
        const fields = [...event.members, ...includedFields(event).map(({ field }) => field)];
        const constrained = fields.find(({ type }) => typeGap(type?.decl?.target));
        if (constrained) return `payload constraint on '${event.name}.${constrained.name}'`;
    }
    return undefined;
}

function clauseBlock(
    clauses: readonly { checked: Never; indices: number[] }[],
    dimensions: readonly Dimension[],
    before: Position[],
    after: Position[],
    mover?: number,
    effect?: Effect,
): Block {
    const refused: Never[] = [];
    let unknown = false;
    let change: Block['change'];
    for (const { checked, indices } of clauses) {
        const { step, clause, rule } = checked;
        if (mover !== undefined && !indices.includes(mover)) continue;
        if (step && mover !== indices[rule.participants.findIndex(({ name }) => name === step.participant)]) continue;
        if (step?.k === 'ruleChange') {
            const record = before[mover!]!.before;
            if (!record || !effect?.changes.some(({ name }) => name === step.field)) continue;
        }
        // The candidate binding exists after the commit. A creation step can use that
        // binding even though the mover was absent when its guard was read.
        if (rule.participants.some((p, index) => !p.optional && !after[indices[index]!]!.before)) continue;
        const records = new Map(
            rule.participants.map((p, i) => {
                const index = indices[i]!;
                return [p.name, { before: (step ? before : after)[index]!.before, after: after[index]!.before, aggregate: dimensions[index]!.aggregate }];
            }),
        );
        let assumeChange = false;
        const evaluate = (expr: Expr): Truth => {
            if (assumeChange && expr === step) return true;
            const name = expr.k === 'ruleState' ? expr.participant : expr.k === 'match' ? checked.reads.get(expr.subject) : undefined;
            const record = name === undefined ? undefined : records.get(name);
            const selectors = expr.k === 'ruleState' ? expr.selectors : expr.k === 'match' ? expr.cases.flatMap((c) => c.names.map(({ name }) => name)) : [];
            return (
                // The generic grid accepts either tag. Keep ambiguous tag names unknown here.
                record &&
                    selectors.some((tag) => kindsOf(record.aggregate).some((kind) => kind.name === tag)) &&
                    selectors.some((tag) => statesOf(record.aggregate).some((state) => state.name === tag))
                    ? undefined
                    : gridTruth(expr, records, evaluate, (e) => checked.reads.get(e))
            );
        };
        const result = evaluate(clause.body);
        if (result === true) refused.push(checked);
        else if (result === undefined) {
            unknown = true;
            // A declared write is a possible refusal when the change atom is the only unresolved part.
            if (!change && step?.k === 'ruleChange') {
                assumeChange = true;
                if (evaluate(clause.body) === true) change = { reason: `'${step.text}' in '${rule.id}'`, rule: checked };
            }
        }
    }
    return { refused, unknown, change };
}

function makeGraph(dimensions: Dimension[], clauses: Never[]): Graph | undefined {
    const rows = [...gridRows(dimensions.map(({ positions }) => positions))];
    const index = new Map(dimensions.map(({ key }, i) => [key, i]));
    const bound = clauses.map((checked) => ({ checked, indices: checked.rule.participants.map((p) => index.get(bindingKey(p))!) }));
    let stride = 1;
    const moves = dimensions.map((dimension, mover) => {
        const offset = stride;
        stride *= dimension.positions.length;
        const positions = new Map(dimension.positions.map((position, i) => [position, i]));
        const outcomes = new Map<Position, (Omit<Edge, 'from' | 'to' | keyof Block> & { delta: number; effect: Effect })[]>(
            dimension.positions.map((position) => [position, []]),
        );
        for (const command of commandsOf(dimension.aggregate)) {
            for (const [before, successes] of gridOutcomes(dimension.aggregate, command, dimension.positions)) {
                for (const { after, effect } of successes) {
                    const emits = new Set(effectEmits(effect, before, after).flatMap(({ event }) => (event.target ? [event.target] : [])));
                    outcomes.get(before)!.push({
                        delta: (positions.get(after)! - positions.get(before)!) * offset,
                        mover,
                        command,
                        effect,
                        emits,
                        outcome: effect.outcome,
                        dataGap: dataRequirement(dimension, command, effect, after.before?.kind) ?? emissionDataGap(emits),
                    });
                }
            }
        }
        return outcomes;
    });
    const transitionCount = moves.reduce(
        (count, outcomes, mover) =>
            count + [...outcomes.values()].reduce((sum, edges) => sum + edges.length, 0) * (rows.length / dimensions[mover]!.positions.length),
        0,
    );
    if (transitionCount > TRANSITION_LIMIT) return undefined;
    const starts = rows.flatMap((row, i) =>
        row.every((position, d) => dimensions[d]!.starts.has(position))
            ? [
                  {
                      row: i,
                      block: clauseBlock(bound, dimensions, row, row),
                      dataGap: dimensions.find((d, index) => row[index]!.before && d.dataGap)?.dataGap,
                  },
              ]
            : [],
    );
    const edges = rows.map((row, from) =>
        row.flatMap((position, mover) =>
            moves[mover]!.get(position)!.map(({ delta, effect, ...move }) => {
                const to = from + delta;
                return { ...move, from, to, ...clauseBlock(bound, dimensions, row, rows[to]!, mover, effect) };
            }),
        ),
    );
    return { dimensions, rows, starts, edges };
}

const blocked = (block: Block, clauses: ReadonlySet<Never>) => block.refused.some((clause) => clauses.has(clause));

function familyRoute(route: Route, dimensions: readonly Dimension[], sourceRoles = route.sourceRoles, target = route.target): FamilyRoute | undefined {
    const indexOf = (role: Role) => dimensions.findIndex(({ key }) => key === roleKey(role));
    const targetIndex = indexOf(target);
    const sources = new Map(
        route.sources.map(({ command }) => {
            const role = sourceRoles.get(command);
            return [command, role ? indexOf(role) : -1];
        }),
    );
    if (targetIndex < 0 || [...sources.values()].some((index) => index < 0)) return undefined;
    return { route, target: targetIndex, sources };
}

function emissionRow(graph: Graph, family: FamilyRoute, edge: Edge) {
    const core = [...new Set([0, edge.mover, family.target])].sort((a, b) => graph.dimensions[a]!.key.localeCompare(graph.dimensions[b]!.key));
    const before = graph.rows[edge.from]!;
    const after = graph.rows[edge.to]![edge.mover]!.before;
    const state = (record: Position['before']) => (record ? [record.kind, record.state] : null);
    const key = JSON.stringify([edge.command.id, edge.outcome, state(after), core.map((i) => [graph.dimensions[i]!.key, state(before[i]!.before)])]);
    const binding = core
        .map((i) => {
            const record = before[i]!.before;
            const position = record ? [record.kind, record.state].filter(Boolean).join('/') || 'present' : 'absent';
            return `${graph.dimensions[i]!.aggregate.name} ${position}`;
        })
        .join(', ');
    return { key, binding, description: `${outcomeName(edge)}${after?.state ? ` → ${after.state}` : ''} (${binding})` };
}

const outcomeName = ({ command, outcome }: Edge) => commandName(command) + (outcome ? `.${outcome}` : '');
const conjunction = new Intl.ListFormat('en');
const alternatives = new Intl.ListFormat('en', { type: 'disjunction' });

function aggregateName(aggregate: AggregateDecl, model: SourceModel) {
    return model.elements.some((element) => element.kind === 'aggregate' && element !== aggregate && element.name === aggregate.name)
        ? aggregate.id
        : aggregate.name;
}

function deliveryHint(route: Route, model: SourceModel) {
    const invoke = (aggregate: AggregateDecl, command: CommandDecl) => `${command.name} on ${aggregateName(aggregate, model)}`;
    const sources = alternatives.format([...new Set(route.sources.map(({ aggregate, command }) => invoke(aggregate, command)))]);
    const target = invoke(route.target.aggregate, route.command);
    return `Should running ${sources} still lead to running ${target}? What outcome should the model require? Record the requester's answer before changing the model. Never weaken or remove a rule or edit a policy just to clear this message.`;
}

function refusedEdgeText(graph: Graph, model: SourceModel, checked: Never, edge: Edge) {
    const { aggregate } = graph.dimensions[edge.mover]!;
    const command = `${aggregateName(aggregate, model)}.${edge.command.name}${edge.outcome ? `.${edge.outcome}` : ''}`;
    const participants = new Set(checked.rule.participants.map(bindingKey));
    const conditions = graph.dimensions.flatMap((dimension, i) => {
        if (i === edge.mover || !participants.has(dimension.key)) return [];
        const record = graph.rows[edge.from]![i]!.before;
        const position = record ? [record.kind, record.state].filter(Boolean).join('/') || 'present' : 'absent';
        return [`${aggregateName(dimension.aggregate, model)} is ${position}`];
    });
    return conditions.length ? `${command} while ${conjunction.format(conditions)}` : command;
}

/** Search the product of family rows and queued deliveries. The relaxed search admits other
 * reaction commands optimistically. Witness searches consume supported deliveries instead. */
function search(graph: Graph, main: FamilyRoute, incoming: FamilyRoute[], mode: Mode, clauses: ReadonlySet<Never>): Search {
    const relaxed = mode === 'possible' || mode === 'clear';
    const routes = [main, ...(relaxed ? [] : incoming)];
    const flags = routes.map((_, i) => 1n << BigInt(i));
    let transitions = 0;
    const definite = mode === 'baseline' || mode === 'definite';
    const queue: SearchNode[] = [];
    const seen = new Map<string, SearchNode>();
    const add = (row: number, pending: bigint, gap?: string, from?: SearchNode, edge?: Edge, emission?: boolean) => {
        const key = `${row}:${pending}`;
        let node = seen.get(key);
        if (!node) {
            node = { row, pending, previous: from, edge, gap, incoming: [] };
            seen.set(key, node);
            queue.push(node);
        }
        if (from && edge && mode !== 'clear') node.incoming.push({ from, edge, emission });
    };
    const result: Search = { opportunities: new Map(), blockers: new Set(), refusedEdges: new Map(), uncertain: new Set() };
    const recordEdge = (edge: Edge) => {
        for (const rule of edge.refused) {
            result.blockers.add(rule);
            const edges = result.refusedEdges.get(rule) ?? new Set();
            edges.add(edge);
            result.refusedEdges.set(rule, edges);
        }
        if (edge.change) result.uncertain.add(edge.change.rule);
    };
    for (const { row, block, dataGap } of graph.starts) {
        if (blocked(block, clauses) || (definite && (dataGap || (clauses.size > 0 && block.unknown)))) continue;
        // A potential delivery may use a root key with no root record. A concrete
        // witness does not rely on already-existing children of such a root.
        const positions = graph.rows[row]!;
        const orphaned = !positions[0]!.before && positions.slice(1).some(({ before }) => before);
        if (mode !== 'possible' && orphaned) continue;
        add(row, 0n, orphaned ? 'the routed root record may be absent' : dataGap);
    }
    const delivering = new Set<SearchNode>();
    for (const node of queue) {
        if (queue.length > SEARCH_LIMIT) return { ...result, overflow: true };
        for (const edge of graph.edges[node.row]!) {
            if (++transitions > TRANSITION_LIMIT) return { ...result, overflow: true };
            if (blocked(edge, clauses)) continue;
            const change = edge.change && clauses.has(edge.change.rule) ? edge.change.reason : undefined;
            const gap = relaxed ? change : edge.dataGap;
            if ((definite && (gap || (clauses.size > 0 && edge.unknown))) || (mode === 'clear' && change)) continue;
            let emitted = 0n;
            let deliver = 0n;
            for (const [i, { route, target, sources }] of routes.entries()) {
                if (sources.get(edge.command) === edge.mover && edge.emits.has(route.event)) emitted |= flags[i]!;
                if (target === edge.mover && route.command === edge.command && node.pending & flags[i]!) deliver |= flags[i]!;
            }
            if (deliver & 1n) {
                delivering.add(node);
                recordEdge(edge);
                if (!result.witness) {
                    const path = [edge];
                    for (let previous: SearchNode | undefined = node; previous?.edge; previous = previous.previous) path.push(previous.edge);
                    result.witness = path.reverse();
                    result.gap = node.gap ?? gap;
                    if (mode === 'clear') return result;
                }
            }
            // A newly emitted event is pending only after this commit. Keep the selected event
            // pending across intervening commits, even if they emit another copy.
            const emission = !!(emitted & 1n);
            if (!edge.command.reaction || relaxed) {
                add(
                    edge.to,
                    node.pending | emitted,
                    node.gap ?? gap ?? (edge.command.reaction ? `incoming delivery to ${commandName(edge.command)}` : undefined),
                    node,
                    edge,
                    emission,
                );
            } else {
                for (const flag of flags) {
                    if (deliver & flag) add(edge.to, (node.pending & ~flag) | emitted, node.gap ?? gap, node, edge, emission);
                }
            }
        }
    }
    // Work back from deliveries to find every emission row with a successful suffix.
    // This includes all refusals along relaxed baseline paths, including redundant blockers.
    const starts = new Map(graph.starts.map(({ row, block }) => [row, block]));
    for (const node of delivering) {
        if (node.pending === 0n) {
            const start = starts.get(node.row);
            for (const rule of start?.refused ?? []) result.blockers.add(rule);
        }
        for (const { from, edge, emission } of node.incoming) {
            if (emission) {
                const { key, description } = emissionRow(graph, main, edge);
                result.opportunities.set(key, description);
            }
            recordEdge(edge);
            delivering.add(from);
        }
    }
    return result;
}

function witnessText(graph: Graph, main: FamilyRoute, witness: Edge[]) {
    const emitter = witness.findIndex((edge) => main.sources.get(edge.command) === edge.mover && edge.emits.has(main.route.event));
    return witness
        .map((edge, index) => {
            const from = graph.rows[edge.from]![edge.mover]!.before?.state;
            const to = graph.rows[edge.to]![edge.mover]!.before?.state;
            const step = outcomeName(edge);
            const move = to ? ` (${from ?? 'absent'} → ${to})` : '';
            if (index !== emitter) return step + move;
            return `${step}${move} emits ${main.route.event.name} with ${emissionRow(graph, main, edge).binding}`;
        })
        .join(' → ');
}

function roleInClause(aggregate: AggregateDecl, checked: Never): Role | undefined {
    const matches = checked.rule.participants.filter((p) => p.aggregate.target === aggregate);
    return matches.length === 1 ? { aggregate, field: matches[0]!.join?.text ?? 'id' } : undefined;
}

function aligns(checked: Never, route: Route) {
    const exact = (role: Role) => checked.rule.participants.some((p) => bindingKey(p) === roleKey(role));
    return (
        checked.rule.participants[0]?.aggregate.target === route.root &&
        exact(route.target) &&
        route.sources.every(({ command }) => {
            const role = route.sourceRoles.get(command);
            return role && exact(role);
        })
    );
}

function policyFamilies(route: Route, clauses: Never[], review: boolean) {
    const distinctRoles = clauses.filter(({ rule }) => new Set(rule.participants.map(({ aggregate }) => aggregate.target)).size === rule.participants.length);
    const exact = distinctRoles.filter((checked) => aligns(checked, route));
    const endpoints = [route.target.aggregate, ...route.sources.map(({ aggregate }) => aggregate)];
    const related = exact.length ? [] : distinctRoles.filter((checked) => endpoints.every((aggregate) => roleInClause(aggregate, checked)));
    const first = exact[0] ?? related[0];
    const root = first?.rule.participants[0]!.aggregate.target ?? route.root;
    if (!root || (!first && !review)) return undefined;
    const selected = exact.length
        ? exact
        : related.filter(
              (checked) =>
                  checked.rule.participants[0]!.aggregate.target === root &&
                  endpoints.every((aggregate) => roleInClause(aggregate, first!)?.field === roleInClause(aggregate, checked)?.field),
          );
    const sourceRoles =
        !exact.length && first ? new Map(route.sources.map(({ command, aggregate }) => [command, roleInClause(aggregate, first)!])) : route.sourceRoles;
    const target = !exact.length && first ? roleInClause(route.target.aggregate, first)! : route.target;
    const roles = new Map<string, Role>();
    const add = (role: Role) => roles.set(roleKey(role), role);
    add({ aggregate: root, field: 'id' });
    add(target);
    for (const role of sourceRoles.values()) add(role);
    for (const { rule } of selected) {
        for (const p of rule.participants) add({ aggregate: p.aggregate.target!, field: p.join?.text ?? 'id' });
    }
    let identity =
        !exact.length && first
            ? route.application
                ? 'the route is chosen by the application'
                : 'the route and rule roles do not establish the same binding'
            : undefined;
    if ([...roles.values()].some((role) => !uniqueJoin(role)) || new Set([...roles.values()].map(({ aggregate }) => aggregate)).size !== roles.size)
        identity ??= 'the binding has a non-unique join or repeated aggregate role';
    const dimensions = [...roles.values()].map(dimension);
    if (!dimensions.every((d): d is Dimension => !!d?.positions.length)) return undefined;
    const main = familyRoute(route, dimensions, sourceRoles, target);
    return main && { main, grid: dimensions, root, selected, identity };
}

function reactionReachability(graph: Graph, main: FamilyRoute, incoming: FamilyRoute[], selected: Never[]) {
    const all = new Set(selected);
    const live = search(graph, main, incoming, 'definite', all);
    const possible = search(graph, main, [], 'possible', all);
    const baseline = search(graph, main, incoming, 'baseline', new Set());
    const supported = baseline.witness || baseline.overflow ? baseline : search(graph, main, incoming, 'supported', new Set());
    const relaxed = search(graph, main, [], 'possible', new Set());
    return {
        live,
        possible,
        baseline,
        supported,
        relaxed,
        overflow: live.overflow || possible.overflow || supported.overflow || relaxed.overflow,
    };
}

export function checkReactionConflicts(
    clauses: readonly CheckedClause[],
    model: SourceModel,
    bindings: Bindings,
    sink: RuleSink,
    review: boolean,
    externalEvents?: ReadonlySet<string>,
): PolicyDelivery[] {
    const never = clauses.filter((checked): checked is Never => checked.clause.form === 'never');
    if ((!never.length && !review) || sink.items.some(({ severity }) => severity === 'error')) return [];
    const routes = routesOf(model, bindings).filter(({ event }) => !externalEvents?.has(event.id));
    const deliveries: PolicyDelivery[] = [];
    for (const route of routes) {
        const family = policyFamilies(route, never, review);
        if (!family) continue;
        const { main, grid, root, selected, identity } = family;
        const { declaration, event, command } = route;
        const sources = [...main.sources].sort(([a], [b]) => a.id.localeCompare(b.id));
        const familyId = JSON.stringify([root.id, grid[main.target]!.key, sources.map(([source, index]) => [source.id, grid[index]!.key])]);
        const delivery: PolicyDelivery = {
            policy: declaration.id,
            event: event.id,
            target: command.id,
            family: familyId,
            live: false,
            available: new Map(),
            lost: new Map(),
            rules: [],
        };
        deliveries.push(delivery);
        const report = (severity: 'error' | 'warning', message: string, anchor = selected[0]) => {
            if (!anchor) return;
            const { file, start, end } = declaration.nameAt;
            sink.report(severity, 'M049', message, anchor.clause.at, deliveryHint(route, model), { file, start, end, message: `Policy '${declaration.id}'` });
        };
        const prefix = `Policy '${declaration.id}'`;
        if (gridSize(grid.map(({ positions }) => positions)) > GRID_LIMIT) {
            report('warning', `${prefix} delivery could not be established. Unchecked: binding grid exceeds ${GRID_LIMIT} rows.`);
            continue;
        }
        const graph = makeGraph(grid, selected);
        if (!graph) {
            report('warning', `${prefix} delivery could not be established. Unchecked: binding grid exceeds ${TRANSITION_LIMIT} transitions.`);
            continue;
        }
        const incoming = routes.flatMap((other) => {
            if (
                other === route ||
                !other.command.reaction ||
                other.root !== root ||
                !uniqueJoin(other.target) ||
                [...other.sourceRoles.values()].some((role) => !uniqueJoin(role))
            )
                return [];
            const linked = familyRoute(other, grid);
            return linked ? [linked] : [];
        });
        const { live, possible, baseline, supported, relaxed, overflow } = reactionReachability(graph, main, incoming, selected);
        const { blockers: blamed, uncertain, refusedEdges } = relaxed;
        if (overflow) {
            if (!live.witness)
                report('warning', `${prefix} delivery could not be established. Unchecked: queued delivery search exceeds its state or transition limit.`);
            continue;
        }
        const rules = [...blamed].sort((a, b) => a.rule.id.localeCompare(b.rule.id));
        if (!identity) {
            const available = live.witness ? live : search(graph, main, incoming, 'supported', new Set(selected));
            if (available.witness && !available.overflow) {
                delivery.live = true;
                delivery.available = available.opportunities;
                delivery.lost = new Map([...supported.opportunities].filter(([key]) => !possible.opportunities.has(key)));
                delivery.rules = [...new Set(rules.map(({ rule }) => rule.id))];
            }
        }
        if (live.witness) continue;
        if (!supported.witness || (!blamed.size && !uncertain.size)) continue;
        if (possible.witness) {
            // A path with no rule obstacle is enough, even when its data feasibility is unresolved.
            const clear = search(graph, main, [], 'clear', new Set(selected));
            if (clear.witness || clear.overflow) continue;
        }
        const witness = `Witness without the rules: ${witnessText(graph, main, supported.witness)}.`;
        const gap =
            identity ??
            (possible.witness ? (possible.gap ?? 'feasibility of the surviving path') : undefined) ??
            (!baseline.witness ? (supported.gap ?? 'baseline feasibility') : undefined);
        if (gap) {
            report(
                'warning',
                `${prefix} delivery could not be established. Proof gap: ${gap}. Candidate path without the rules: ${witnessText(graph, main, supported.witness)}.`,
                rules[0] ?? uncertain.values().next().value,
            );
            continue;
        }
        const byRule = new Map<string, Set<string>>();
        for (const checked of rules) {
            const descriptions = byRule.get(checked.rule.id) ?? new Set();
            const edges = refusedEdges.get(checked);
            if (edges) for (const edge of edges) descriptions.add(refusedEdgeText(graph, model, checked, edge));
            else descriptions.add('a starting state');
            byRule.set(checked.rule.id, descriptions);
        }
        const readings = [...byRule].map(([id, descriptions]) => `'${id}' refuses ${conjunction.format([...descriptions])}`);
        report(
            'error',
            `${prefix} cannot deliver. No path reaches a successful ${commandName(command)} after ${event.name}. ${witness} Blocked by rules that refuse these steps. ${readings.join('. ')}.`,
            rules[0],
        );
    }
    return deliveries;
}
