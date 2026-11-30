import type { RuleSink } from '../diagnostics.js';
import { qualifiedName } from '../ids.js';
import { emitApplies } from '../model.js';
import { cardinality } from '../types.js';
import type * as Modeling from '../../generated/Modeling.js';
import {
    commandsOf,
    commonFields,
    identityField,
    includedFields,
    kindsOf,
    type AggregateDecl,
    type CommandDecl,
    type EmitDecl,
    type EventDecl,
    type FieldDecl,
    type Multiplicity,
    type PolicyDecl,
    type SourceModel,
} from '../source-model.js';

type Binding = Modeling.PolicyBindingModel;
type Selection = Modeling.PolicySelectionModel;
type Route = Modeling.PolicyRouteModel;
type FactoryParameter = Modeling.PolicyFactoryParameter;

interface Side {
    name: string;
    aggregate: AggregateDecl;
    toOne: boolean;
}

function single(multiplicity?: Multiplicity): boolean {
    return ['one', 'optional'].includes(cardinality(multiplicity));
}

function referenceSides(aggregate: AggregateDecl): Side[] {
    return commonFields(aggregate).flatMap((f) => {
        const target = f.aggregate?.target;
        const id = target && idType(target);
        return target && id && f.kind === 'references' && single(f.multiplicity) && id === f.type?.decl?.target
            ? [{ name: f.name, aggregate: target, toOne: !!f.uniqueAt }]
            : [];
    });
}

function idType(aggregate: AggregateDecl) {
    const type = identityField(aggregate)?.type?.decl?.target;
    return type?.kind === 'id' ? type : undefined;
}

/** The named outcomes (including `on` cases), or the common changes of an inline command. */
export function commandEffects(aggregate: AggregateDecl, command: CommandDecl) {
    const named = [
        ...command.outcomes.map((outcome) => ({ outcome, kind: command.ofKind })),
        ...kindsOf(aggregate).flatMap((kind) =>
            kind.cases.filter((c) => c.command.target === command).flatMap((c) => c.outcomes.map((outcome) => ({ outcome, kind: kind.name }))),
        ),
    ];
    const emits = (from?: string, to?: string): EmitDecl[] =>
        command.emits.filter((e) => {
            const when = e.when && { from: e.when.from.map((r) => r.text), to: e.when.to.map((r) => r.text) };
            return emitApplies({ when }, from, to);
        });
    const transitions = command.transitions.flatMap((t) =>
        (command.factory ? [undefined] : t.from.map((r) => r.text)).flatMap((from) =>
            t.to.map((to) => ({ from: [from], to: to.text, changes: command.changes, emits: emits(from, to.text), outcome: undefined, kind: command.ofKind })),
        ),
    );
    return [
        ...(!named.length && !command.transitions.length
            ? [{ from: [undefined], to: undefined, changes: command.changes, emits: emits(), outcome: undefined, kind: command.ofKind }]
            : []),
        ...transitions,
        ...named.map(({ outcome, kind }) => ({
            from: command.factory ? [undefined] : outcome.from.map((r) => r.text),
            to: outcome.to.text,
            changes: outcome.changes,
            emits: [
                ...outcome.emits,
                ...new Set((command.factory ? [undefined] : outcome.from.map((r) => r.text)).flatMap((from) => emits(from, outcome.to.text))),
            ],
            outcome: outcome.name,
            kind,
        })),
    ];
}

interface Emission {
    aggregate: AggregateDecl;
    command: CommandDecl;
    changes: ReturnType<typeof commandEffects>[number]['changes'];
    emit: EmitDecl;
}

function collectEmissions(model: SourceModel): Map<EventDecl, Emission[]> {
    const emissions = new Map<EventDecl, Emission[]>();
    for (const aggregate of model.elements) {
        if (aggregate.kind !== 'aggregate') continue;
        for (const command of commandsOf(aggregate))
            for (const effect of commandEffects(aggregate, command))
                for (const emit of effect.emits) {
                    const event = emit.event.target;
                    if (!event) continue;
                    const entries = emissions.get(event) ?? [];
                    if (!entries.some((entry) => entry.emit === emit && entry.changes === effect.changes)) {
                        entries.push({ aggregate, command, changes: effect.changes, emit });
                    }
                    emissions.set(event, entries);
                }
    }
    return emissions;
}

function emitterReferences(aggregate: AggregateDecl, target: AggregateDecl): Side[] {
    return referenceSides(aggregate).filter((side) => side.aggregate === target);
}

function writesReference({ command, changes }: Emission, reference: string): boolean {
    return !command.factory && changes.some((change) => change.name === reference);
}

function checkRoles(model: SourceModel, emissions: ReadonlyMap<EventDecl, readonly Emission[]>, rules: RuleSink): Set<FieldDecl> {
    const valid = new Set<FieldDecl>();
    for (const event of model.elements) {
        if (event.kind !== 'event') continue;
        for (const field of event.members) {
            const role = field.role;
            if (!role) continue;
            const target = field.aggregate?.target;
            const id = target && idType(target);
            if (!id || field.type?.decl?.target !== id || cardinality(field.multiplicity) !== 'one') {
                rules.error(
                    'M039',
                    `Event role '${event.name}.${field.name}' must hold one ID of aggregate '${field.aggregate?.text}'.`,
                    target ? field.typeAt : (field.aggregate?.at ?? field.typeAt),
                );
                continue;
            }
            if (!role.fromEmitter) {
                valid.add(field);
                continue;
            }
            let satisfiable = true;
            const reported = new Set<AggregateDecl>();
            for (const emission of emissions.get(event) ?? []) {
                const { aggregate, command, emit } = emission;
                if (aggregate === target && !role.reference) continue;
                const candidates = emitterReferences(aggregate, target);
                const selected = role.reference
                    ? candidates.find((side) => side.name === role.reference?.text)
                    : candidates.length === 1
                      ? candidates[0]
                      : undefined;
                if (!selected) {
                    satisfiable = false;
                    if (reported.has(aggregate)) continue;
                    reported.add(aggregate);
                    rules.error(
                        'M039',
                        `Emitter '${aggregate.context}.${aggregate.name}' cannot supply role '${event.name}.${field.name}' from ${role.reference ? `reference '${role.reference.text}'` : 'a single unambiguous reference'}.`,
                        role.at,
                        candidates.length ? `select a reference explicitly: ${candidates.map((side) => `from emitter.${side.name}`).join(', ')}` : undefined,
                    );
                } else if (writesReference(emission, selected.name)) {
                    satisfiable = false;
                    rules.error(
                        'M039',
                        `'${aggregate.name}.${command.name}' writes '${selected.name}' in an outcome emitting role '${event.name}.${field.name}' from that reference.`,
                        emit.event.at,
                        "declare the role without 'from emitter'",
                    );
                }
            }
            if (satisfiable) valid.add(field);
        }
    }
    return valid;
}

function emitterAdvice(target: AggregateDecl, emissions: readonly Emission[]): string[] {
    const first = emissions[0];
    if (!first) return [];
    const prefix = `For a role targeting ${qualifiedName(target.id)}, add`;
    const sharedReferences = emitterReferences(first.aggregate, target)
        .filter(({ name }) =>
            emissions.every((emission) => emitterReferences(emission.aggregate, target).some((ref) => ref.name === name) && !writesReference(emission, name)),
        )
        .map(({ name }) => `\`from emitter.${name}\``);
    return [
        ...(emissions.every(({ aggregate }) => aggregate === target) ? [`${prefix} \`from emitter\` only if the field holds the emitter's own ID.`] : []),
        ...(sharedReferences.length ? [`${prefix} ${sharedReferences.join(' or ')} only if the field holds the corresponding reference's ID.`] : []),
    ];
}

function route(side: Side, field: FieldDecl): Route {
    return {
        targetField: side.name,
        eventField: field.name,
        aggregate: qualifiedName(side.aggregate.id),
        fromEmitter: field.role?.fromEmitter ?? false,
    };
}

function resolve(
    policy: PolicyDecl,
    validRoles: ReadonlySet<FieldDecl>,
    emissions: ReadonlyMap<EventDecl, readonly Emission[]>,
    rules: RuleSink,
    hints: RuleSink,
): Binding {
    const selection = policy.binding;
    if (selection?.application) return { status: 'application' };
    const { target: aggregate } = policy.aggregate;
    const { target: event } = policy.event;
    const { target: command } = policy.command;
    if (!aggregate || !event || !command) return { status: 'invalid' };

    const sides: Side[] = [{ name: 'id', aggregate, toOne: true }, ...referenceSides(aggregate)];
    const roles = (side: Side) => event.members.filter((f) => f.role && f.aggregate?.target === side.aggregate);
    const routes = sides.flatMap((side) => roles(side).map((field) => ({ side, field })));
    const fail = (reason: string, hint?: string): Binding => {
        rules.error('M040', `Policy '${policy.name}' ${reason}`, selection?.at ?? policy.nameAt, hint);
        return { status: 'invalid' };
    };
    const spell = (side: Side, field: FieldDecl) => `${side.name} = ${field.name}`;

    if (!selection) {
        if (routes.length > 1) {
            return fail(
                'has several declared correlation routes.',
                `select a route with 'by': ${routes.map(({ side, field }) => spell(side, field)).join(', ')}; or write 'by application'`,
            );
        }
        const candidate = routes[0];
        if (candidate && candidate.side.toOne && !command.factory) {
            return validRoles.has(candidate.field) ? { status: 'automatic', route: route(candidate.side, candidate.field) } : { status: 'invalid' };
        }
        const fields = [...includedFields(event).map(({ field }) => field), ...event.members];
        const compatible: { route: string; action: string }[] = [];
        const roleTargets = new Set<AggregateDecl>();
        for (const side of sides) {
            const type = idType(side.aggregate);
            if (!type) continue;
            for (const field of fields.filter((f) => !f.role && single(f.multiplicity) && f.type?.decl?.target === type)) {
                roleTargets.add(side.aggregate);
                compatible.push({
                    route: `'${spell(side, field)}' (field has no role)`,
                    action: `Declare \`references ${field.name}: ${qualifiedName(type.id)} -> ${qualifiedName(side.aggregate.id)}\` on event ${qualifiedName(event.id)}.`,
                });
            }
        }
        if (candidate && validRoles.has(candidate.field)) {
            const { side, field } = candidate;
            const all = !side.toOne && !command.factory;
            compatible.push({
                route: `'${spell(side, field)}' (declared route${all ? ' needs `all`' : ''})`,
                action: `Write \`by ${spell(side, field)}${all ? ' all' : ''}\` to select that route.`,
            });
        }
        const advice = [
            ...(compatible.length ? [`Compatible routes: ${compatible.map((c) => c.route).join(', ')}.`] : []),
            ...new Set(compatible.map((c) => c.action)),
            ...[...roleTargets].flatMap((target) => emitterAdvice(target, emissions.get(event) ?? [])),
            'Write `by application` to keep the target application-selected.',
        ];
        hints.report('info', 'M040', `Policy '${policy.name}' has an application-selected target.`, policy.nameAt, advice.join(' '));
        return { status: 'application' };
    }

    const side = sides.find((s) => s.name === selection.targetField?.text);
    if (!side) return fail(`cannot bind by '${selection.targetField?.text}': name 'id' or a single-valued reference of '${aggregate.name}'.`);
    if (command.factory && (side.name === 'id' || selection.all)) return fail("runs a create command, which binds through a reference without 'all'.");
    if (side.name === 'id' && selection.all) return fail("cannot use 'all' with 'by id'; use 'all' with a reference.");
    const candidates = roles(side);
    const selected = selection.eventField ? candidates.find((f) => f.name === selection.eventField?.text) : candidates.length === 1 ? candidates[0] : undefined;
    if (!selected) {
        const hint = candidates.length ? `select a field with ${candidates.map((f) => `'by ${spell(side, f)}'`).join(' or ')}` : undefined;
        return fail(
            !selection.eventField && candidates.length > 1
                ? `must use '= field' because '${event.name}' declares several roles of '${side.aggregate.id}'.`
                : `must select a declared role of '${side.aggregate.id}' on event '${event.name}'.`,
            hint,
        );
    }
    if (!validRoles.has(selected)) return { status: 'invalid' };
    const resolved = route(side, selected);
    if (command.factory) {
        const parameters: FactoryParameter[] = [];
        for (const effect of commandEffects(aggregate, command)) {
            const value = effect.changes.find((change) => change.name === side.name)?.value;
            if (value?.k !== 'name' || !command.params.some((parameter) => parameter.name === value.name)) {
                return fail(
                    `runs create command '${command.name}'${effect.outcome ? ` (outcome '${effect.outcome}')` : ''}, which must assign '${side.name}' from a parameter.`,
                    `write 'changes ${side.name} = <parameter>' on every creation outcome`,
                );
            }
            parameters.push({ outcome: effect.outcome, kind: effect.kind, parameter: value.name });
        }
        return { status: 'factory', route: resolved, factory: { parameters } };
    }
    if (!side.toOne && !selection.all) {
        return fail(
            `binds through non-unique reference '${side.name}', which can match several instances.`,
            `write 'by ${spell(side, selected)} all' to target every match`,
        );
    }
    if (side.toOne && selection.all) {
        rules.warning(
            'M040',
            `Policy '${policy.name}' uses 'all' through unique reference '${side.name}', which can match at most one instance.`,
            selection.at,
        );
    }
    return { status: selection.all ? 'fanOut' : 'explicit', route: resolved };
}

/** Correlation rules run once on the linked declarations. The typed model carries their results by policy ID. */
export function resolveBindings(model: SourceModel, rules: RuleSink, hints: RuleSink): Map<string, { binding: Binding; selection?: Selection }> {
    const emissions = collectEmissions(model);
    const roles = checkRoles(model, emissions, rules);
    const results = new Map<string, { binding: Binding; selection?: Selection }>();
    for (const policy of model.elements) {
        if (policy.kind !== 'policy') continue;
        const binding = resolve(policy, roles, emissions, rules, hints);
        const selection = policy.binding;
        if (!results.has(policy.id)) {
            results.set(policy.id, {
                binding,
                ...(selection && {
                    selection: {
                        targetField: selection.application ? 'application' : (selection.targetField?.text ?? ''),
                        eventField: selection.eventField?.text,
                        all: selection.all,
                    },
                }),
            });
        }
    }
    return results;
}
