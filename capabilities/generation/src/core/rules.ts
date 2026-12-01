import {
    applicableOutcomes,
    commandKinds,
    elementOf,
    exprModelIndex,
    kindCase,
    outcomesOfCommand,
    ruleClauseId,
    ruleObservations,
    validStatesFor,
    type DomainModel,
    type ElementOf,
    type ExprModel,
    type FunctionModel,
    type RuleClauseModel,
    type SemanticIR,
    type SourceModel,
} from '@domaintrail/modeling';
import { aggregateBinding, conjuncts, ExprCompiler, exprChildren, fieldTy, negate, quote, sourcePairs, type CheckEnv } from './checks.js';
import { KIND_TAG, ruleDescriptorName, rulePredicateName, STATE_TAG } from './naming.js';

type Rule = ElementOf<'rule'>;
type GeneratedClause = RuleClauseModel & { form: 'never' | 'settled' };

export const generatedClause = (rule: Rule): GeneratedClause | undefined =>
    rule.rule.clauses.find((clause): clause is GeneratedClause => clause.form !== 'allow');
type Atom = Extract<ExprModel, { k: 'ruleState' | 'ruleChange' }>;
type Items = NonNullable<ReturnType<ReturnType<typeof ruleObservations>['get']>>;

const adapter = {
    observations: {
        independentOfCommandResult: true,
        commit: ['command', 'outcome', 'instanceIds'],
        refusedAttempt: ['command', 'error', 'instanceIds'],
    },
    quiescence: {
        scope: 'family',
        track: ['pending', 'inFlight'],
        causality: ['reactions', 'compensation'],
        globalDrain: false,
        applicationSelectedEscape: 'unsupportedScope',
    },
    correlations: 'allMatches',
    cases: ['preDrain', 'duplicateDelivery'],
    optionalHook: 'betweenReadAndCommit',
    reportSeparately: ['serial', 'overlapping'],
} as const;

const isStep = (expr: ExprModel): expr is Atom => expr.k === 'ruleChange' || (expr.k === 'ruleState' && expr.enters);

export function ruleGeneration(model: DomainModel, ir: SemanticIR, source?: SourceModel) {
    const rules = model.elements.flatMap((element) => {
        if (element.kind !== 'rule') return [];
        const clause = generatedClause(element);
        return clause ? [{ rule: element, clause }] : [];
    });
    if (!rules.length) return { items: new Map<string, Items>(), commands: new Map<string, Map<Rule, GeneratedClause>>() };
    if (!source) throw new Error('generateTypeScript needs the Source Model (options.source) to describe rules');
    const items = ruleObservations(model, source);
    const expressions = exprModelIndex(ir, model);
    const functions = new Map<string, FunctionModel>(model.contexts.flatMap(({ name, functions }) => functions.map((fn) => [`${name}.${fn.name}`, fn])));
    const commands = new Map<string, Map<Rule, GeneratedClause>>();
    for (const { rule, clause } of rules) {
        const step = conjuncts(clause.body).find(isStep);
        const ids = new Set<string>();
        for (const participant of rule.rule.participants) {
            const aggregate = elementOf(model, participant.aggregate);
            if (aggregate?.kind !== 'aggregate') continue;
            const stateFields = new Map(aggregate.states.map(({ name, fields }) => [name, new Set(fields.map(({ name }) => name))]));
            const states = new Set<string>();
            const fields = new Set(participant.reference ? [participant.reference] : []);
            const visited = new Set<string>();
            function collect(expr: ExprModel, alias: string, kind: 'frame' | 'parameter') {
                const readsParticipant = (candidate: ExprModel) => {
                    const symbol = expressions.get(candidate)?.symbol;
                    return symbol?.kind === kind && symbol.name === alias;
                };
                if (expr.k === 'ruleState' && !expr.byKind && expr.participant === participant.name) expr.selectors.forEach((state) => states.add(state));
                if (expr.k === 'member' && readsParticipant(expr.receiver)) fields.add(expr.member);
                if (expr.k === 'match' && readsParticipant(expr.subject)) {
                    for (const { variant, bindings } of expr.cases) {
                        if (stateFields.has(variant)) states.add(variant);
                        bindings.forEach((field) => fields.add(field));
                    }
                }
                if (expr.k === 'call') {
                    const id = expressions.get(expr)?.symbol?.id;
                    const fn = id && functions.get(id);
                    if (fn) {
                        expr.args.forEach((arg, index) => {
                            const param = fn.params[index];
                            const key = `${id}:${index}`;
                            if (!param || !readsParticipant(arg) || visited.has(key)) return;
                            visited.add(key);
                            collect(fn.expr, param.name, 'parameter');
                        });
                    }
                }
                exprChildren(expr).forEach((child) => collect(child, alias, kind));
            }
            collect(clause.body, participant.name, 'frame');
            for (const command of aggregate.commands) {
                const outcomes = [
                    ...outcomesOfCommand({ ...command, outcomes: [] }),
                    ...commandKinds(aggregate, command).flatMap((kind) => applicableOutcomes(aggregate, command, kind)),
                ];
                if (
                    command.factory ||
                    step?.participant === participant.name ||
                    outcomes.some(
                        ({ from, to, changes }) =>
                            changes.some((field) => fields.has(field)) ||
                            from.some(
                                (state) =>
                                    state !== to &&
                                    (states.has(state) ||
                                        states.has(to) ||
                                        [...fields].some((field) => !!stateFields.get(state)?.has(field) !== !!stateFields.get(to)?.has(field))),
                            ),
                    )
                )
                    ids.add(command.id);
            }
        }
        for (const item of items.get(ruleClauseId(rule.id, clause.form)) ?? []) {
            [item.first.command, item.second.command, item.targetCommand, ...item.pathCommands].forEach((id) => ids.add(id));
        }
        for (const id of ids) {
            const concerned = commands.get(id) ?? new Map<Rule, GeneratedClause>();
            concerned.set(rule, clause);
            commands.set(id, concerned);
        }
    }
    return { items, commands };
}

export function usesRuleTags(expr: ExprModel): boolean {
    return expr.k === 'ruleState' || exprChildren(expr).some(usesRuleTags);
}

/** A type guard keeps TypeScript narrowing aligned with the DSL's state and kind tests. */
export const ruleTagGuard = [
    'type $RuleTagged<T, K extends string, V> = T extends { [P in K]: V } ? T : never;',
    'function $ruleTag<K extends string, T extends { [P in K]: string }, V extends T[K]>(record: T | undefined, key: K, ...values: readonly V[]): record is $RuleTagged<T, K, V> {',
    '    return record !== undefined && values.some((value) => value === record[key]);',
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
    return proves(body, true);
}

/** The predicate assumes the supplied records form one candidate binding. */
export function emitRule(env: CheckEnv, element: Rule, clause: GeneratedClause, items: Items = []) {
    const { rule } = element;
    const step = conjuncts(clause.body).find(isStep);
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
    const body = compile(clause.body);
    const predicate = rulePredicateName(element);
    const property = clause.form === 'never' ? negate(body) : body.js;
    const stepChecks: string[] = [];
    if (step && moving) {
        const before = moving.js;
        const inCreation =
            step.k === 'ruleChange'
                ? 'false'
                : !moving.optional
                  ? creationCondition(
                        clause.body,
                        step,
                        selects(step, after, moving.type),
                        (expr) => {
                            const symbol = expressionIndex?.get(expr)?.symbol;
                            return expr.k === 'name' && symbol?.kind === 'frame' && symbol.name === moving.name;
                        },
                        compile,
                    )
                  : undefined;
        if (inCreation !== undefined) stepChecks.push(`    if (${before} === undefined) return ${inCreation === 'false' ? 'true' : `!(${inCreation})`};`);
        const id = moving.model.fields.find(({ name }) => name === 'id')!;
        const differs = compiler.differs(fieldTy(env.model, id), `${before}.id`, `${after}.id`);
        stepChecks.push(`    if (${inCreation === undefined ? `${before} !== undefined && ` : ''}${differs}) return true;`);
    }
    const descriptor = {
        id: element.id,
        form: step ? 'stepNever' : clause.form,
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
              : [{ at: 'familyQuiescence', witnessed: true }],
        reactionSources: Object.fromEntries(
            [...new Set(items.flatMap(({ targetCommand, pathCommands }) => [targetCommand, ...pathCommands.slice(1)]))].flatMap((id) => {
                const agg = elementOf(env.model, id.slice(0, id.lastIndexOf(':')));
                if (agg?.kind !== 'aggregate') return [];
                const cmd = agg.commands.find((command) => command.id === id);
                if (!cmd || cmd.factory) return [];
                const sources = commandKinds(agg, cmd).flatMap((kind) => {
                    const tags = {
                        ...(kind !== '*' && { kind }),
                        ...((cmd.requires.length || (!cmd.legacy && kindCase(agg, kind, cmd.name)?.requires.length)) && { requires: true }),
                    };
                    if (!agg.states.length) return [tags];
                    const branches = cmd.legacy ? outcomesOfCommand(cmd, true) : applicableOutcomes(agg, cmd, kind);
                    return [...new Set(branches.flatMap(({ from }) => from))].map((state) => ({ ...tags, state }));
                });
                return [[id, sources] as const];
            }),
        ),
        adapter,
    };
    const name = ruleDescriptorName(element);
    const descriptorDoc = env.jsdoc([`Binding and scenario metadata for rule ${element.id}.`], element.location);
    return {
        lines: [
            ...env.jsdoc([`Rule ${element.id} (stated, not tested): ${clause.reading}.`], element.location),
            `export function ${predicate}(${args.join(', ')}): boolean {`,
            ...stepChecks,
            `    return ${property};`,
            '}',
            ...descriptorDoc,
            `export const ${name} = { ...$ruleDescriptors.${name}, holds: ${predicate} } as const;`,
        ],
        data: [
            ...descriptorDoc,
            `export const ${name} = {`,
            ...Object.entries(descriptor).map(([key, value]) => `    ${key}: ${JSON.stringify(value)},`),
            '    "items": [',
            ...items.map((item) => `        ${JSON.stringify(item)},`),
            '    ],',
            '} as const;',
        ].join('\n'),
    };
}
