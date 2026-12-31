import {
    applicableOutcomes,
    commandKinds,
    commandId,
    kindCase,
    type AggregateModel,
    type CommandModel,
    elementOf,
    exprModelIndex,
    outcomesOfCommand,
    ruleClauseId,
    ruleObservations,
    validStatesFor,
    type DomainModel,
    type ElementOf,
    type ExprModel,
    type FunctionModel,
    type RuleClauseModel,
    type RuleParticipantModel,
    type SemanticIR,
    type SourceModel,
} from '@domaintrail/modeling';
import { aggregateBinding, conjuncts, ExprCompiler, exprChildren, fieldTy, negate, quote, sourcePairs, type CheckEnv } from './checks.js';
import { pascal, KIND_TAG, ruleDescriptorName, rulePredicateName, ruleWhenName, ruleWhileName, STATE_TAG } from './naming.js';

type Rule = ElementOf<'rule'>;
type GeneratedClause = RuleClauseModel & { form: 'never' | 'settled' };

type Atom = Extract<ExprModel, { k: 'ruleState' | 'ruleChange' }>;
type Items = NonNullable<ReturnType<ReturnType<typeof ruleObservations>['get']>>;
type TagTest = { selectors: readonly string[]; positive?: boolean };

const matchesTest = ({ selectors, positive }: TagTest, tag: string) => positive === undefined || selectors.includes(tag) === positive;

const adapter = {
    observations: {
        independentOfCommandResult: true,
        commit: ['command', 'outcome', 'instanceIds'],
        refusedAttempt: ['command', 'reason', 'input', 'instanceIds'],
    },
    quiescence: {
        scope: 'family',
        track: ['pending', 'inFlight'],
        causality: ['reactions', 'compensation'],
        globalDrain: false,
        applicationSelectedEscape: 'unsupportedScope',
    },
    correlations: 'allMatches',
    cases: ['preDrain', 'postDrain', 'duplicateDelivery', 'deliveryOrders', 'equalValue'],
    optionalHook: 'betweenReadAndCommit',
    reportSeparately: ['serial', 'overlapping'],
} as const;

const isStep = (expr: ExprModel): expr is Atom => expr.k === 'ruleChange' || (expr.k === 'ruleState' && expr.enters);

export function generatedRules(model: DomainModel) {
    return model.elements.flatMap((element) => {
        if (element.kind !== 'rule') return [];
        return element.rule.clauses.map((clause) => ({ rule: element, clause }));
    });
}

export function allowCommand(rule: Rule, clause: RuleClauseModel): string | undefined {
    const aggregate = rule.rule.participants.find(({ name }) => name === clause.participant)?.aggregate;
    return clause.form === 'allow' && clause.command && aggregate ? commandId(aggregate, clause.command) : undefined;
}

export interface DependencyEntry {
    rule: string;
    clause: 'never' | 'allow';
    purpose: 'refuse' | 'accept';
    participant: string;
    aggregate: string;
    from: { via: string };
    key: { via: string; root: string };
    cardinality: 'one' | 'optional' | 'many';
    reads: { states: string[]; fields: string[] };
    changedBy: string[];
    coordination: 'bothMove' | 'staleRead' | 'none';
}

export type Dependency = {
    entry: DependencyEntry;
    /** The mover alias distinguishes entries for a command that can act in several roles. */
    mover: string;
    /** The counterpart commands that can violate this same never clause. */
    peers: string[];
};

type ParticipantEffects = {
    participant: RuleParticipantModel;
    reads: DependencyEntry['reads'];
    readsParticipant: boolean;
    commands: { id: string; canViolate: boolean; changesRead: boolean; movesTowardGuard: boolean }[];
};

export const dependencyCommandName = (id: string) => id.replace(':', '.');

export function ruleGeneration(
    model: DomainModel,
    ir: SemanticIR,
    source?: SourceModel,
    directlyIssued?: ReadonlySet<string>,
    dependencies = false,
    functionBodyDependencies?: Set<string>,
) {
    const rules = generatedRules(model);
    if (rules.length && !source) throw new Error('generateTypeScript needs the Source Model (options.source) to describe rules');
    const items = rules.length && source ? ruleObservations(model, source, directlyIssued) : new Map<string, Items>();
    return { items, ...ruleCommandCatalogs(model, ir, dependencies, items, functionBodyDependencies) };
}

export function ruleCommandCatalogs(
    model: DomainModel,
    ir: SemanticIR,
    includeDependencies = false,
    items?: ReadonlyMap<string, Items>,
    functionBodyDependencies?: Set<string>,
) {
    const rules = generatedRules(model).filter(({ clause }) => includeDependencies || clause.form !== 'allow');
    const commands = new Map<string, Map<Rule, GeneratedClause>>();
    const refusals = new Map<string, string[]>();
    const dependencies = new Map<string, Dependency[]>();
    if (!rules.length) return { commands, refusals, dependencies };
    const expressions = exprModelIndex(ir, model);
    const functions = new Map<string, FunctionModel>(model.contexts.flatMap(({ name, functions }) => functions.map((fn) => [`${name}.${fn.name}`, fn])));
    for (const { rule, clause } of rules) {
        const step = conjuncts(clause.body).find(isStep);
        const ids = new Set<string>();
        const effects: ParticipantEffects[] = [];
        for (const participant of rule.rule.participants) {
            const aggregate = elementOf(model, participant.aggregate);
            if (aggregate?.kind !== 'aggregate') continue;
            const stateFields = new Map(aggregate.states.map(({ name, fields }) => [name, new Set(fields.map(({ name }) => name))]));
            const kindNames = new Set(aggregate.kinds.map(({ name }) => name));
            const states = new Set<string>();
            const stateTests: TagTest[] = [];
            const kindTests: TagTest[] = [];
            const fields = new Set<string>();
            const visited = new Set<string>();
            const presenceTests: (boolean | undefined)[] = [];
            const readKinds = new Set<string>();
            const commandEffects: ParticipantEffects['commands'] = [];
            function collect(expr: ExprModel, alias: string, kind: 'frame' | 'parameter', positive?: boolean) {
                const readsParticipant = (candidate: ExprModel) => {
                    const symbol = expressions.get(candidate)?.symbol;
                    return symbol?.kind === kind && symbol.name === alias;
                };
                if (expr.k === 'ruleState' && expr.participant === participant.name) {
                    expr.selectors.forEach((selector) => (expr.byKind ? readKinds : states).add(selector));
                    (expr.byKind ? kindTests : stateTests).push({ selectors: expr.selectors, positive });
                }
                if (expr.k === 'member' && readsParticipant(expr.receiver)) fields.add(expr.member);
                if (expr.k === 'exists' && readsParticipant(expr.operand)) presenceTests.push(positive);
                if (expr.k === 'match' && readsParticipant(expr.subject)) {
                    for (const { names, bindings } of expr.cases) {
                        for (const name of names) {
                            if (stateFields.has(name)) {
                                states.add(name);
                                stateTests.push({ selectors: [name] });
                            } else if (kindNames.has(name)) {
                                readKinds.add(name);
                                kindTests.push({ selectors: [name] });
                            }
                        }
                        bindings.forEach((field) => fields.add(field));
                    }
                }
                if (expr.k === 'call') {
                    const id = expressions.get(expr)?.symbol?.id;
                    const fn = id === undefined ? undefined : functions.get(id);
                    if (id !== undefined && fn) {
                        expr.args.forEach((arg, index) => {
                            const param = fn.params[index];
                            const key = `${id}:${index}`;
                            if (!param || !readsParticipant(arg) || visited.has(key)) return;
                            visited.add(key);
                            functionBodyDependencies?.add(id);
                            collect(fn.expr, param.name, 'parameter');
                        });
                    }
                }
                const opposite = positive === undefined ? undefined : !positive;
                if (expr.k === 'not') {
                    collect(expr.operand, alias, kind, opposite);
                } else if (expr.k === 'binary' && (expr.op === 'and' || expr.op === 'or' || expr.op === 'implies')) {
                    collect(expr.left, alias, kind, expr.op === 'implies' ? opposite : positive);
                    collect(expr.right, alias, kind, positive);
                } else {
                    exprChildren(expr).forEach((child) => collect(child, alias, kind));
                }
            }
            collect(clause.body, participant.name, 'frame', true);
            const readPresenceOnCreation = presenceTests.some((positive) => positive !== false);
            const testsTag = stateTests.length > 0 || kindTests.length > 0;
            const readsParticipant = testsTag || fields.size > 0 || presenceTests.length > 0;
            for (const command of aggregate.commands) {
                const commandKindNames = commandKinds(aggregate, command);
                const outcomes = command.legacy ? outcomesOfCommand(command) : commandKindNames.flatMap((kind) => applicableOutcomes(aggregate, command, kind));
                const changesField = ({ from, to, changes }: (typeof outcomes)[number], field: string) =>
                    changes.includes(field) || from.some((state) => !!stateFields.get(state)?.has(field) !== !!stateFields.get(to)?.has(field));
                const movesTestedState = outcomes.some(({ from, to }) => from.some((state) => state !== to && (states.has(state) || states.has(to))));
                const writesTestedField = outcomes.some((outcome) => [...fields].some((field) => changesField(outcome, field)));
                const reference = participant.reference;
                const changesBinding = reference !== undefined && outcomes.some((outcome) => changesField(outcome, reference));
                if (command.factory || step?.participant === participant.name || writesTestedField || changesBinding || movesTestedState) ids.add(command.id);
                if (clause.form === 'settled' || (clause.form === 'allow' && !includeDependencies)) continue;
                // A positive state test contributes to the forbidden body on entry, a negated test on exit.
                // When the expression can use the test in either direction, keep both transitions.
                const entersTestedState = outcomes.some(({ from, to }) =>
                    stateTests.some(
                        (test) =>
                            matchesTest(test, to) &&
                            (command.factory
                                ? test.positive !== undefined || test.selectors.includes(to)
                                : from.some((state) => test.selectors.includes(state) !== test.selectors.includes(to))),
                    ),
                );
                // At a step rule's decision point, only the mover can perform the step.
                const entersTestedKind = command.factory && commandKindNames.some((kind) => kindTests.some((test) => matchesTest(test, kind)));
                const createsTestedPresence = command.factory && readPresenceOnCreation;
                const canViolate =
                    clause.form === 'never' &&
                    (step
                        ? step.participant === participant.name &&
                          outcomes.some((outcome) =>
                              step.k === 'ruleChange'
                                  ? !command.factory && changesField(outcome, step.field)
                                  : step.selectors.includes(outcome.to) && (command.factory || outcome.from.some((state) => !step.selectors.includes(state))),
                          )
                        : writesTestedField || entersTestedState || (command.factory ? createsTestedPresence || entersTestedKind : changesBinding));
                if (includeDependencies) {
                    // A new match or a changed key can change which records a binding sees.
                    // For a factory with a tested state or kind, use its actual entry outcomes.
                    const changesMembership = reference !== undefined && (command.factory ? !testsTag && !presenceTests.length : changesBinding);
                    commandEffects.push({
                        id: command.id,
                        canViolate,
                        changesRead: command.factory || changesBinding || movesTestedState || writesTestedField,
                        movesTowardGuard:
                            entersTestedState || entersTestedKind || (!command.factory && writesTestedField) || changesMembership || createsTestedPresence,
                    });
                }
                if (canViolate) {
                    const reasons = refusals.get(command.id) ?? [];
                    if (!reasons.includes(rule.id)) reasons.push(rule.id);
                    refusals.set(command.id, reasons);
                }
            }
            if (includeDependencies && clause.form !== 'settled') {
                effects.push({
                    participant,
                    reads: { states: [...new Set([...states, ...readKinds])].sort(), fields: [...fields].sort() },
                    readsParticipant,
                    commands: commandEffects,
                });
            }
        }
        if (includeDependencies) addDependencies(dependencies, rule, clause, effects);
        if (clause.form === 'allow') continue;
        for (const item of items?.get(ruleClauseId(rule.id, clause.form)) ?? []) {
            [item.first.command, item.second.command, item.targetCommand, ...item.pathCommands].forEach((id) => ids.add(id));
        }
        const generatedClause: GeneratedClause = { ...clause, form: clause.form };
        for (const id of ids) {
            const concerned = commands.get(id) ?? new Map<Rule, GeneratedClause>();
            concerned.set(rule, generatedClause);
            commands.set(id, concerned);
        }
    }
    return { commands, refusals, dependencies };
}

function addDependencies(catalog: Map<string, Dependency[]>, rule: Rule, clause: RuleClauseModel, effects: ParticipantEffects[]) {
    if (clause.form === 'settled') return;
    const movers = new Map<string, Set<RuleParticipantModel>>();
    if (clause.form === 'allow') {
        const command = allowCommand(rule, clause);
        const mover = rule.rule.participants.find(({ name }) => name === clause.participant);
        if (command && mover) movers.set(command, new Set([mover]));
    } else {
        for (const { participant, commands } of effects) {
            for (const { id, canViolate } of commands) {
                if (!canViolate) continue;
                const aliases = movers.get(id) ?? new Set<RuleParticipantModel>();
                aliases.add(participant);
                movers.set(id, aliases);
            }
        }
    }
    if (!movers.size) return;

    const root = rule.rule.participants[0]!.aggregate;
    for (const { participant, reads, readsParticipant, commands: effectsOnCommands } of effects) {
        const commands = readsParticipant ? effectsOnCommands : [];
        const changedBy = commands
            .filter(({ changesRead }) => changesRead)
            .map(({ id }) => dependencyCommandName(id))
            .sort();
        const peers = commands
            .filter(({ canViolate }) => canViolate)
            .map(({ id }) => dependencyCommandName(id))
            .sort();
        const entry: Omit<DependencyEntry, 'from'> = {
            rule: rule.id,
            clause: clause.form,
            purpose: clause.form === 'never' ? 'refuse' : 'accept',
            participant: participant.name,
            aggregate: participant.aggregate,
            key: { via: participant.reference ?? 'id', root },
            // M041 requires optional participants to bind through a unique reference.
            cardinality: participant.optional ? 'optional' : !participant.reference || participant.unique ? 'one' : 'many',
            reads,
            changedBy,
            coordination: peers.length ? 'bothMove' : commands.some(({ movesTowardGuard }) => movesTowardGuard) ? 'staleRead' : 'none',
        };
        for (const [id, aliases] of movers) {
            for (const mover of aliases) {
                if (mover.name === participant.name) continue;
                const previous = catalog.get(id) ?? [];
                previous.push({ entry: { ...entry, from: { via: mover.reference ?? 'id' } }, mover: mover.name, peers });
                catalog.set(id, previous);
            }
        }
    }
}

/** Standalone data: the adapter may inspect it without importing any generated domain module. */
export function emitDependencies(model: DomainModel, context: string, catalog: ReadonlyMap<string, Dependency[]>): string[] {
    const commands = model.elements.flatMap((aggregate) =>
        aggregate.kind === 'aggregate' && aggregate.context === context
            ? aggregate.commands.map((command) => ({ aggregate, command, name: `${aggregate.name}${pascal(command.name)}Dependencies` }))
            : [],
    );
    if (!commands.length) return ['export {};'];
    const names = new Set<string>();
    const duplicates = new Set<string>();
    for (const { name } of commands) {
        if (names.has(name)) duplicates.add(name);
        names.add(name);
    }
    const list = (values: string[]) => `[${values.map(quote).join(', ')}]`;
    return commands.map(({ aggregate, command, name }) => {
        // '$' cannot occur in DSL identifiers, so these names also recover the original command spelling.
        const exported = duplicates.has(name) ? `${aggregate.name}$${command.name}$Dependencies` : name;
        const entries = catalog.get(command.id) ?? [];
        if (!entries.length) return `export const ${exported} = [] as const;`;
        const data = entries.flatMap(({ entry: { rule, clause, purpose, participant, aggregate, from, key, cardinality, reads, changedBy, coordination } }) => [
            '    {',
            `        rule: ${quote(rule)}, clause: ${quote(clause)}, purpose: ${quote(purpose)},`,
            `        participant: ${quote(participant)}, aggregate: ${quote(aggregate)},`,
            `        from: { via: ${quote(from.via)} },`,
            `        key: { via: ${quote(key.via)}, root: ${quote(key.root)} }, cardinality: ${quote(cardinality)},`,
            `        reads: { states: ${list(reads.states)}, fields: ${list(reads.fields)} },`,
            `        changedBy: ${list(changedBy)},`,
            `        coordination: ${quote(coordination)},`,
            '    },',
        ]);
        return [`export const ${exported} = [`, ...data, '] as const;'].join('\n');
    });
}

export function usesRuleTags(expr: ExprModel): boolean {
    return expr.k === 'ruleState' || exprChildren(expr).some(usesRuleTags);
}

/** A type guard keeps TypeScript narrowing aligned with the DSL's state and kind tests. */
export const ruleTagGuard = [
    'type $RuleTagged<T, K extends string, V> = T extends { [P in K]: V } ? T : never;',
    'function $ruleTag<K extends string, T extends { [P in K]: string }, V extends T[K]>(record: T | undefined, key: K, ...values: readonly V[]): record is $RuleTagged<T, K, V> {',
    '    return record != null && values.some((value) => value === record[key]);',
    '}',
];

function selects(expr: Extract<Atom, { k: 'ruleState' }>, record: string, type: string) {
    const field = quote(expr.byKind ? KIND_TAG : STATE_TAG);
    const values = [...new Set(expr.selectors)].map(quote);
    return `$ruleTag<${field}, ${type}, ${values.join(' | ')}>(${record}, ${field}, ${values.join(', ')})`;
}

/** On creation a required moving participant has no prior data. Emit the condition that can still prove the guard. */
function creationCondition(
    body: ExprModel,
    step: Extract<Atom, { k: 'ruleState' }>,
    afterTest: string,
    readsBefore: (expr: ExprModel) => boolean,
    compile: (expr: ExprModel) => { js: string; wrapped?: boolean },
    value = true,
): string | undefined {
    const some = (expr: ExprModel, test: (node: ExprModel) => boolean): boolean => test(expr) || exprChildren(expr).some((child) => some(child, test));
    if (!some(body, readsBefore)) return undefined;
    const affected = (expr: ExprModel) => readsBefore(expr) || (expr.k === 'ruleState' && expr.participant === step.participant);
    const and = (left: string, right: string) => (left === 'false' || right === 'false' ? 'false' : `(${left} && ${right})`);
    const or = (left: string, right: string) => (left === 'false' ? right : right === 'false' ? left : `(${left} || ${right})`);
    function proves(expr: ExprModel, value: boolean): string {
        if (expr === step) {
            return value ? afterTest : `!${afterTest}`;
        }
        if (expr.k === 'ruleState' && expr.participant === step.participant) return String(!value);
        if (!some(expr, affected)) {
            const compiled = compile(expr);
            return value ? `(${compiled.js})` : negate(compiled);
        }
        if (expr.k === 'not') return proves(expr.operand, !value);
        if (expr.k === 'binary') {
            if (expr.op === 'and') return (value ? and : or)(proves(expr.left, value), proves(expr.right, value));
            if (expr.op === 'or') return (value ? or : and)(proves(expr.left, value), proves(expr.right, value));
            if (expr.op === 'implies') return (value ? or : and)(proves(expr.left, !value), proves(expr.right, value));
        }
        if (expr.k === 'conditional') {
            const yes = proves(expr.ifTrue, value);
            const no = proves(expr.ifFalse, value);
            if (!some(expr.test, affected)) return `(${compile(expr.test).js} ? ${yes} : ${no})`;
            const testTrue = proves(expr.test, true);
            const testFalse = proves(expr.test, false);
            return or(or(and(testTrue, yes), and(testFalse, no)), and(`!(${testTrue} || ${testFalse})`, and(yes, no)));
        }
        if (expr.k === 'exists' && readsBefore(expr.operand)) return String(!value);
        return 'false';
    }
    return proves(body, value);
}

export function scenarioCommandSources(aggregate: AggregateModel, command: CommandModel) {
    const outcomes = commandKinds(aggregate, command).flatMap((kind) =>
        (command.legacy ? outcomesOfCommand(command, aggregate.states.length > 0) : applicableOutcomes(aggregate, command, kind)).flatMap((outcome) =>
            (outcome.from.length ? outcome.from : [undefined]).map((state) => ({
                state,
                kind: kind === '*' ? undefined : kind,
                outcome: outcome.name === '*' ? aggregate.name : outcome.name,
                to: outcome.to || undefined,
                ...(outcome.changes.length && { unknownFields: outcome.changes }),
            })),
        ),
    );
    const sources = [...new Map(outcomes.map(({ state, kind }) => [JSON.stringify([state, kind]), { state, kind }])).values()];
    const requires =
        command.requires.length > 0 ||
        (!command.legacy && aggregate.kinds.some(({ name }) => (kindCase(aggregate, name, command.name)?.requires.length ?? 0) > 0));
    return { sources, requires, outcomes };
}

/** The predicate assumes the supplied records form one candidate binding. */
export function emitRule(env: CheckEnv, element: Rule, clause: RuleClauseModel, items: Items = [], refusals: ReadonlyMap<string, readonly string[]>) {
    const { rule } = element;
    const condition = clause.body;
    const step = conjuncts(condition).find(isStep);
    const participants = rule.participants.map((participant) => {
        const aggregate = elementOf(env.model, participant.aggregate);
        if (aggregate?.kind !== 'aggregate') throw new Error(`Cannot resolve rule participant '${participant.aggregate}'.`);
        return {
            ...participant,
            model: aggregate,
            type: env.typeRef(aggregate.id),
            js: `_$${participant.name}`,
            moving: step?.participant === participant.name,
        };
    });
    const byName = new Map(participants.map((participant) => [participant.name, participant]));
    const scope = new Map(
        participants.map(({ name, js, model }) => [
            name,
            aggregateBinding(
                js,
                model,
                sourcePairs(model, model.kinds.length ? model.kinds.map(({ name }) => name) : [undefined], (kind) =>
                    kind === undefined ? model.states.map(({ name }) => name) : validStatesFor(model, kind),
                ),
            ),
        ]),
    );
    const args = participants.map(({ js, type, optional, moving }) => `${js}: ${type}${optional || moving ? ' | undefined' : ''}`);
    const after = '$after';
    const moving = participants.find((participant) => participant.moving);
    if (moving) args.push(`${after}: ${moving.type}`);
    const expressionIndex = step && exprModelIndex(env.ir, env.model);
    const compiler = new ExprCompiler(env, (expr, c) => {
        const participant = byName.get(expr.participant)!;
        const { js, type, model } = participant;
        if (expr.k === 'ruleState') {
            const before = selects(expr, js, type);
            return expr.enters ? `!${before} && ${selects(expr, after, type)}` : before;
        }
        const symbol = expressionIndex?.get(expr)?.symbol;
        const owners = [model, ...model.kinds, ...model.states];
        const field = owners.find(({ id }) => symbol?.kind === 'field' && `${id}.${expr.field}` === symbol.id)?.fields.find(({ name }) => name === expr.field);
        if (!field) throw new Error(`Cannot resolve rule change field '${expr.field}'.`);
        const key = quote(field.name);
        const value = (record: string) => `(${key} in ${record} ? ${record}.${field.name} : undefined)`;
        const ty = fieldTy(env.model, field);
        const comparable = ty.k === 'opt' ? ty : { k: 'opt' as const, inner: ty };
        return c.differs(comparable, value(js), value(after));
    });
    const params = participants.map(({ js }) => js);
    const compile = (expr: ExprModel) => compiler.compileIn(expr, scope, params);
    const body = compile(condition);
    const predicate = clause.form === 'allow' ? ruleWhileName(element) : rulePredicateName(element);
    const when = ruleWhenName(element);
    const property = clause.form === 'never' ? negate(body) : body.js;
    const readsMoving = (expr: ExprModel) => {
        const symbol = expressionIndex?.get(expr)?.symbol;
        return expr.k === 'name' && symbol?.kind === 'frame' && symbol.name === moving?.name;
    };
    const stepChecks: string[] = [];
    if (step && moving) {
        const before = moving.js;
        const absent = moving.optional ? `${before} == null` : `${before} === undefined`;
        const present = moving.optional ? `${before} != null` : `${before} !== undefined`;
        const inCreation =
            step.k === 'ruleChange'
                ? 'false'
                : !moving.optional
                  ? creationCondition(condition, step, selects(step, after, moving.type), readsMoving, compile)
                  : undefined;
        if (inCreation !== undefined) stepChecks.push(`    if (${absent}) return ${inCreation === 'false' ? 'true' : `!(${inCreation})`};`);
        const id = moving.model.fields.find(({ name }) => name === 'id')!;
        const differs = compiler.differs(fieldTy(env.model, id), `${before}.id`, `${after}.id`);
        stepChecks.push(`    if (${inCreation === undefined ? `${present} && ` : ''}${differs}) return true;`);
    }
    const ids = new Set(
        items.flatMap(({ first, second, targetCommand, pathCommands, repeatedEffect }) => [
            first.command,
            second.command,
            targetCommand,
            ...pathCommands,
            ...(repeatedEffect?.map(({ command }) => command) ?? []),
        ]),
    );
    const competing = Object.fromEntries(
        [...ids].map((id) => [id, (refusals.get(id) ?? []).filter((rule) => rule !== element.id).map((rule) => ruleClauseId(rule, 'never'))]),
    );
    const describedItems = items.map((item) => {
        const step = (value: typeof item.first) => {
            const aggregate = elementOf(env.model, value.command.slice(0, value.command.lastIndexOf(':')));
            const command = aggregate?.kind === 'aggregate' && aggregate.commands.find(({ id }) => id === value.command);
            return command && aggregate?.kind === 'aggregate' ? { ...value, eligibility: scenarioCommandSources(aggregate, command) } : value;
        };
        return { ...item, first: step(item.first), second: { ...item.second, ...step(item.second) } };
    });
    const descriptor = {
        id: ruleClauseId(element.id, clause.form),
        rule: element.id,
        ...(clause.form === 'allow' && { command: allowCommand(element, clause), mover: clause.participant }),
        form: step ? 'stepNever' : clause.form,
        ...(step?.k === 'ruleState' && { enters: step.selectors }),
        label: element.label,
        reading: clause.reading,
        binding: {
            familyKey: { participant: participants[0]!.name, field: 'id' },
            participants: rule.participants.map(({ name, aggregate, reference, optional, unique }) => ({
                name,
                aggregate,
                by: reference,
                optional,
                cardinality: !reference || unique ? 'one' : 'many',
                ...(reference && { referenceOptional: byName.get(name)?.model.fields.find(({ name }) => name === reference)?.cardinality === 'optional' }),
            })),
            ...(moving && {
                candidateOnCreation: {
                    participant: moving.name,
                    idField: 'id',
                    joinKeyAfter: moving.reference ?? 'id',
                    before: 'absent',
                    requiresOtherRequiredParticipants: true,
                    applies: step?.k === 'ruleState',
                },
            }),
        },
        observationPoints: step
            ? [{ at: 'participantCommit', participant: step.participant, includesCreation: true }]
            : clause.form === 'never'
              ? [{ at: 'initialization' }, { at: 'bindingCreation' }, { at: 'participantCommit' }]
              : clause.form === 'allow'
                ? []
                : [{ at: 'familyQuiescence', witnessed: true }],
        competing,
        adapter,
    };
    const whenLines: string[] = [];
    const commitGuard = `${when}CommitGuard`;
    // For a state prohibition, the leading conjuncts guard the final forbidden condition.
    const guardTerms = clause.form === 'never' && !step ? conjuncts(condition).slice(0, -1) : [];
    if (clause.form === 'never') {
        const guard = step
            ? conjuncts(condition)
                  .filter((term) => term !== step)
                  .map((term) => `(${compile(term).js})`)
                  .join(' && ') || 'true'
            : `!${predicate}(${params.join(', ')})`;
        const guardArgs = step ? args.slice(0, -1) : args;
        const creationGuard: string[] = [];
        if (step?.k === 'ruleState' && moving && !moving.optional) {
            const yes = creationCondition(condition, step, 'true', readsMoving, compile);
            const no = creationCondition(condition, step, 'true', readsMoving, compile, false);
            if (yes !== undefined && no !== undefined)
                creationGuard.push(`    if (${moving.js} === undefined) return (${yes}) ? true : (${no}) ? false : undefined;`);
        } else if (step?.k === 'ruleChange' && moving && !moving.optional && guard.includes(moving.js)) {
            creationGuard.push(`    if (${moving.js} === undefined) return undefined;`);
        }
        const used = [guard, ...creationGuard].join(' ');
        const parameters = guardArgs.map((arg, i) => (used.includes(params[i]!) ? arg : `_${arg}`));
        whenLines.push(`export function ${when}(${parameters.join(', ')}): boolean | undefined {`, ...creationGuard, `    return ${guard};`, '}');
    }
    if (guardTerms.length) {
        const guard = guardTerms.map((term) => `(${compile(term).js})`).join(' && ');
        const parameters = args.map((arg, i) => (guard.includes(params[i]!) ? arg : `_${arg}`));
        whenLines.push(`function ${commitGuard}(${parameters.join(', ')}): boolean {`, `    return ${guard};`, '}');
    }
    const name = ruleDescriptorName(element, clause.form);
    const descriptorDoc = env.jsdoc([`Binding and scenario metadata for rule ${element.id}.`], element.location);
    return {
        lines: [
            ...env.jsdoc([`Rule ${element.id} (stated, not tested): ${clause.reading}.`], element.location),
            `export function ${predicate}(${args.join(', ')}): boolean {`,
            ...stepChecks,
            `    return ${property};`,
            '}',
            ...whenLines,
            ...descriptorDoc,
            `export const ${name} = { ...$ruleDescriptors.${name}, ${clause.form === 'allow' ? 'while' : 'holds'}: ${predicate}${clause.form === 'never' ? `, when: ${when}` : ''}${guardTerms.length ? `, commitGuard: ${commitGuard}` : ''} } as const;`,
        ],
        data: [
            ...descriptorDoc,
            `export const ${name} = {`,
            ...Object.entries(descriptor).map(([key, value]) => `    ${key}: ${JSON.stringify(value)},`),
            '    "items": [',
            ...describedItems.map((item) => `        ${JSON.stringify(item)},`),
            '    ],',
            '} as const;',
        ].join('\n'),
    };
}
