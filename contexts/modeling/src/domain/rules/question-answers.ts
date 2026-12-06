import { commandId, ruleClauseId } from '../ids.js';
import { elementOf, policyList, type DomainModel, type PolicyElement } from '../model.js';
import type { Expr, RuleClause, RuleDecl, SourceModel } from '../source-model.js';
import { predicateShape } from './expressions.js';
import {
    edgeIdentity,
    orderIdentityContext,
    obligationIdentity,
    recordIdentity,
    successIdentity,
    transitionIdentity,
    tupleSet,
    type QuestionDelivery,
} from './question-identity.js';
import { deliveryPreview, previewRole, windowField, windowPreview, windowScope, windowTiming } from './question-preview.js';
import type { AskEvaluation, QuestionOccurrences } from './question-occurrences.js';
import { fieldOf, fieldsRead, logicalLeaves, necessaryChange, negate, reads, terms, truth, type Row, type Step } from './question-expressions.js';
import { policyEdge, type CommandStep, type QuestionFinding, type QuestionPath } from './question-paths.js';
import { GRID_LIMIT, type Truth } from './rule-grid.js';
import { questionScenarios, requirementsOf, type QuestionOrder, type QuestionScenario, type RecordState, type Success } from './question-scenario.js';

type Instance = QuestionScenario['target'];
interface RuleReference {
    id: string;
    clause: string;
    label: string;
    reading: string;
}
export interface RelatedQuestionRule extends RuleReference {
    kind: 'contradiction' | 'restatement' | 'unknownTerm' | 'partial' | 'siblingExclusion' | 'evaluationLimit' | 'noProjection';
    detail: string;
    term?: string;
}
interface Rule {
    declaration: RuleDecl;
    clause: RuleClause;
    body: Expr;
    reference: RuleReference;
    step?: Step;
}
export interface QuestionAnswer {
    source: 'rule' | 'behaviour';
    rule?: RuleReference;
    reading: string;
    decision: 'refused' | 'refusedWhen' | 'refusedOnChange' | 'accepted' | 'acceptedWhen' | 'availability' | 'required' | 'notApplicable';
    basis: 'evaluated' | 'stated';
    unknownTerms?: string[];
    assurance: 'stated, not tested';
    reach?: string[];
    witness?: 'no execution witness';
}

export interface Obligation {
    kind: 'equalValue' | 'commitTime' | 'skippedEffect' | 'repeatedEffect' | 'lostReaction';
    detail: string;
    subject: { participant?: string; aggregate: string; fields?: string[]; events?: string[]; commands?: string[] };
    closable: boolean;
    policies?: readonly [string, string];
    dischargedBy?: RuleReference;
    nearMisses?: RelatedQuestionRule[];
}

export interface QuestionResult {
    answer?: QuestionAnswer;
    obligations?: Obligation[];
    testCredit: 'refusal' | 'conditionalRefusal' | 'success' | 'bothSucceed' | 'none';
    openReason?: string;
    relatedRules?: RelatedQuestionRule[];
}

const noCredit = { testCredit: 'none' } as const;
const unique = <T>(values: Iterable<T>): T[] => [...new Set(values)];
const unknownText = (unknown: Expr[]) => unique(unknown.map(({ text }) => text));

interface QuestionReview {
    rules: { rule: RuleReference; result?: QuestionResult; coverage?: CoverageInputs }[];
    writes?: string;
    region?: string[];
    immediate?: string[];
}

function statesForReview(scenario: QuestionScenario, node: Instance, states: RecordState[]): string[] {
    return [...new Set(states.map(({ state, kind }) => stateLabel(scenario, node, state) + (kind ? ` (${kind})` : '')))].sort();
}

function stateLabel(scenario: QuestionScenario, node: Instance, state: string | undefined) {
    const aggregate = scenario.typedAggregate(node.aggregate);
    return aggregate?.states.find(({ name }) => name === state)?.label ?? state ?? 'present';
}

type Binding = Map<string, { node?: Instance; aggregate: string; key: string; optional: boolean }>;

function bindingOf(rule: Rule, scenario: QuestionScenario, includeTarget: boolean, requiredNodes?: Instance[]): Binding | undefined {
    const { family, instances, firstNode, secondNode, target } = scenario;
    const root = rule.declaration.participants[0]?.aggregate.target;
    if (!family || root?.id !== family || !firstNode || !secondNode) return undefined;
    const required = new Set(requiredNodes ?? [firstNode, secondNode, ...(includeTarget ? [target] : [])]);
    const binding: Binding = new Map();
    for (const [index, p] of rule.declaration.participants.entries()) {
        const aggregate = p.aggregate.target?.id;
        if (!aggregate) return undefined;
        const key = index === 0 ? 'id' : (p.join?.text ?? '');
        const candidates = instances.filter((node) => node.aggregate === aggregate && node.key === key);
        const relevant = candidates.filter((node) => required.has(node));
        if (relevant.length > 1) return undefined;
        const node = relevant[0] ?? (candidates.length === 1 ? candidates[0] : undefined);
        if (node) required.delete(node);
        binding.set(p.name, { aggregate, key, optional: p.optional, node });
    }
    return required.size ? undefined : binding;
}

function rowsOf(
    binding: Binding,
    records: (node: Instance) => RecordState[],
    scenario: Pick<QuestionScenario, 'allStates'>,
    omit?: Instance,
    requiredSiblings: readonly string[] = [],
): Row[] | undefined {
    let rows: Row[] = [new Map()];
    for (const [alias, { node, aggregate, optional }] of binding) {
        if (omit && node === omit) continue;
        const positions = node ? records(node) : scenario.allStates({ aggregate, key: '' });
        const candidates = [...positions, ...(!node && (optional || requiredSiblings.includes(alias)) ? [undefined] : [])];
        if (rows.length * candidates.length > GRID_LIMIT) return undefined;
        rows = rows.flatMap((row) => candidates.map((state) => new Map([...row, [alias, state]])));
    }
    return rows;
}

function answer(decision: QuestionAnswer['decision'], reading: string, rule?: RuleReference, reach?: string[], unknown?: Expr[]): QuestionAnswer {
    return {
        decision,
        reading,
        source: rule ? 'rule' : 'behaviour',
        ...(rule && { rule }),
        basis: unknown ? 'stated' : 'evaluated',
        ...(unknown && { unknownTerms: unknownText(unknown) }),
        assurance: 'stated, not tested',
        ...(reach?.length && { reach, witness: 'no execution witness' }),
    };
}

function answered(value: QuestionAnswer, testCredit: QuestionResult['testCredit'] = 'none'): QuestionResult {
    return { answer: value, testCredit };
}

type Action = { command: CommandStep; node: Instance };
interface CoverageInputs {
    necessaryChange?: (boolean | null)[];
    bears?: boolean;
}

function declaredWrites(scenario: QuestionScenario) {
    const commands = [scenario.first, scenario.second, ...scenario.reactions.map(({ command }) => command)];
    return JSON.stringify(
        commands.map(
            (command) =>
                command && [
                    command.id,
                    [
                        ...new Set(
                            scenario.effects(command).map(({ changes }) =>
                                JSON.stringify(
                                    changes
                                        .slice()
                                        .sort((a, b) => a.name.localeCompare(b.name))
                                        .map(({ name, value }) => [name, value && predicateShape(value)]),
                                ),
                            ),
                        ),
                    ].sort(),
                ],
        ),
    );
}
function readsWrite(term: Expr, binding: Binding, scenario: Pick<QuestionScenario, 'effects'>, actions: Action[], target?: Instance): boolean {
    return actions.some(
        ({ command, node }) =>
            (!target || target === node) &&
            [...binding].some(
                ([alias, participant]) =>
                    participant.node === node &&
                    scenario
                        .effects(command)
                        .some(({ changes, to }) => (to !== undefined && reads(term, alias, 'state')) || changes.some(({ name }) => reads(term, alias, name))),
            ),
    );
}

function relatedRule(rule: Rule, kind: RelatedQuestionRule['kind'], detail: string, term?: string): RelatedQuestionRule {
    return { ...rule.reference, kind, detail, ...(term !== undefined && { term }) };
}

function admission(
    rule: Rule,
    binding: Binding,
    scenario: QuestionScenario,
    source: SourceModel,
    review?: CoverageInputs,
    ask?: AskEvaluation,
): QuestionResult {
    const { secondNode, firstNode, first, second, attempts, lasting, statesAt } = scenario;
    if (!secondNode || !second || rule.clause.form === 'settled') return noCredit;
    const aliases = [...binding].filter(([, { node }]) => node === secondNode).map(([name]) => name);
    const step = rule.step;
    const allow = rule.clause.form === 'allow';
    if (rule.clause.form === 'allow') {
        if (!aliases.includes(rule.clause.participant) || rule.clause.command.target?.id !== second.id) return noCredit;
        if (firstNode === secondNode)
            return { ...noCredit, relatedRules: [relatedRule(rule, 'restatement', 'same-instance admission follows command availability')] };
    }
    if (!aliases.length || (step && !aliases.includes(step.participant))) return noCredit;
    const rows = rowsOf(binding, (node) => statesAt(lasting, node), scenario, secondNode);
    const limit = () => ({ ...noCredit, relatedRules: [relatedRule(rule, 'evaluationLimit', 'scenario exceeds the static evaluation limit')] });
    if (!rows) return limit();
    // Keep declared cross-instance never coverage even when a reaction can already prevent the attempt.
    const candidates = allow || step || attempts.length || firstNode === secondNode ? attempts : scenario.successes(second, scenario.allStates(secondNode));
    if (rows.length * candidates.length > GRID_LIMIT) return limit();
    const change = step?.k === 'ruleChange' ? step : undefined;
    const changes = change && candidates.map((attempt) => necessaryChange(source, secondNode, attempt, change.field));
    if (review && changes?.length) {
        const values = new Set(changes.map((value) => value ?? null));
        review.necessaryChange = ([false, null, true] as const).filter((value) => values.has(value));
    }
    if (change && candidates.length && candidates.every(({ effect }) => !effect.changes.some(({ name }) => name === change.field))) {
        return { ...noCredit, relatedRules: [relatedRule(rule, 'noProjection', `${second.command} does not write ${change.field}`)] };
    }
    const test = (attempt: Success, row: Row, changed?: Truth) => {
        const values = new Map(row);
        for (const alias of aliases) values.set(alias, step || allow ? attempt.before : attempt.after);
        return truth(rule, source, values, step ? { alias: step.participant, state: attempt.after, changed } : undefined);
    };
    const results = candidates.flatMap((attempt, index) => rows.map((row) => test(attempt, row, changes?.[index])));
    const root = rule.declaration.participants[0]?.name;
    const missingBinding = [...binding].some(([name, participant]) => name !== root && !participant.node && !participant.optional);
    const residual = (result: QuestionResult, immediate = false, immediateRows?: Row[], immediateAttempts: Success[] = []) => {
        if (ask) {
            const roles = participantRoles(binding, scenario.instances);
            const remaining = candidates.flatMap((attempt, index) =>
                rows.flatMap((row, rowIndex) => {
                    const { value } = results[index * rows.length + rowIndex]!;
                    return value === true && !missingBinding && changes?.[index] !== false
                        ? []
                        : [
                              [
                                  transitionIdentity(attempt),
                                  tupleSet([...row].map(([alias, record]) => [roles.get(alias), recordIdentity(record)])),
                                  value ?? null,
                              ],
                          ];
                }),
            );
            const guardChanges = immediate
                ? tupleSet(
                      [...new Set([...binding.values()].flatMap(({ node }) => (node ? [node] : [])))].flatMap((node) => {
                          const names = [...binding].filter(([, participant]) => participant.node === node).map(([name]) => name);
                          return scenario.laterSteps(node).flatMap(({ command, before, after }) => {
                              const stopsHolding =
                                  node === secondNode
                                      ? before &&
                                        immediateRows?.some((row) => {
                                            const at = (state: RecordState, value: Truth) =>
                                                scenario
                                                    .successes(second, [state])
                                                    .some(
                                                        (attempt) =>
                                                            test(attempt, row, change && necessaryChange(source, secondNode, attempt, change.field)).value ===
                                                            value,
                                                    );
                                            return at(before, true) && at(after, false);
                                        })
                                      : immediateAttempts.some((attempt) =>
                                            immediateRows?.some((row) => {
                                                const at = (state: RecordState | undefined) =>
                                                    test(
                                                        attempt,
                                                        new Map([...row, ...names.map((name) => [name, state] as const)]),
                                                        change && necessaryChange(source, secondNode, attempt, change.field),
                                                    ).value;
                                                return at(before) === true && at(after) === false;
                                            }),
                                        );
                              return stopsHolding ? [{ command: command.id, aggregate: node.aggregate, from: before?.state, to: after.state }] : [];
                          });
                      }),
                  )
                : [];
            ask.occurrences.setResidual(result, [
                {
                    shape: [allow, predicateShape(rule.body, roles), missingBinding, tupleSet(remaining), immediate],
                    predicate: { expression: rule.body, participants: participantAggregates(binding) },
                    missingBinding,
                    rule: rule.reference,
                    immediate,
                    immediateOnly: immediate && !missingBinding && results.every(({ value }) => value !== undefined),
                    guardChanges,
                },
            ]);
        }
        return result;
    };
    const partial = (detail: string) => ({
        ...noCredit,
        openReason: `${rule.reference.reading} (rule ${rule.reference.id}); ${detail}.`,
        relatedRules: [relatedRule(rule, 'partial', detail, step?.text)],
    });
    if (change && changes?.includes(false)) {
        const detail = 'the declared change is an identity';
        return residual(partial(detail));
    }
    const firstAction = first && firstNode ? { command: first, node: firstNode } : undefined;
    if (!missingBinding && results.length && results.every(({ value }) => value === true)) {
        if (review && firstAction) review.bears = readsWrite(rule.body, binding, scenario, [firstAction]);
        return answered(answer(allow ? 'accepted' : 'refused', rule.reference.reading, rule.reference), allow ? 'success' : 'refusal');
    }
    const unknown = unique(results.flatMap(({ value, unknown }) => (value === undefined ? unknown : [])));
    const bears = !!firstAction && unknown.length > 0 && unknown.every((term) => readsWrite(term, binding, scenario, [firstAction]));
    if (review && firstAction && unknown.length) {
        review.bears = bears;
    }
    if (!missingBinding && unknown.length && results.every(({ value }) => value !== false)) {
        if (change && changes?.includes(undefined) && candidates.every((attempt) => rows.every((row) => test(attempt, row, true).value === true))) {
            const result = answered(
                answer('refusedOnChange', `refused whenever it changes ${change.field}`, rule.reference, undefined, [change]),
                'conditionalRefusal',
            );
            const equal = candidates.filter((_, index) => changes[index] === undefined);
            const fields = unique(equal.flatMap(({ effect }) => effect.changes.map(({ name }) => name).filter((name) => name !== change.field)));
            const events = emittedEvents(equal.map(({ effect }) => effect));
            if (fields.length || events.length)
                result.obligations = [
                    {
                        kind: 'equalValue',
                        detail: `If ${second.command} leaves ${change.field} unchanged, should it still ${effectWords(fields, events)}?`,
                        subject: {
                            participant: change.participant,
                            aggregate: secondNode.aggregate,
                            fields: [change.field, ...fields],
                            events,
                            commands: [second.id],
                        },
                        closable: true,
                    },
                ];
            if (ask && result.obligations) {
                const { context, occurrences } = ask;
                const roles = participantRoles(binding, scenario.instances);
                occurrences.record(result.obligations[0], {
                    context,
                    ...obligationIdentity('equalValue', context, roles, [
                        predicateShape(rule.body, roles),
                        change.field,
                        tupleSet(equal.map((attempt) => successIdentity(attempt, change.field))),
                    ]),
                    ruleLabel: rule.reference.label,
                    originatingRules: [rule.reference.id],
                    predicate: { expression: rule.body, participants: participantAggregates(binding) },
                    transitions: tupleSet(equal.map(transitionIdentity)),
                });
            }
            return result;
        }
        if ((!change || !unknown.includes(change)) && bears) {
            const decision = allow ? 'acceptedWhen' : 'refusedWhen';
            return answered(
                answer(decision, `${allow ? 'accepted' : 'refused'} when ${rule.body.text}`, rule.reference, undefined, unknown),
                allow ? 'success' : 'conditionalRefusal',
            );
        }
    }
    const now = scenario.immediate;
    const immediateRows = rowsOf(binding, (node) => statesAt(now, node), scenario, secondNode);
    const immediateAttempts = scenario.successes(second, statesAt(now, secondNode));
    const immediate =
        immediateRows?.length &&
        immediateAttempts.length &&
        immediateRows.length * immediateAttempts.length <= GRID_LIMIT &&
        immediateAttempts.every((attempt) =>
            immediateRows.every((row) => test(attempt, row, change && necessaryChange(source, secondNode, attempt, change.field)).value === true),
        );
    const part =
        results.some(({ value }) => value === true) || ((allow || unknown.length > 0) && results.some(({ value }) => value === false))
            ? missingBinding
                ? 'covers only bindings where the additional participant exists'
                : 'covers only some lasting states or success outcomes'
            : immediate
              ? 'covers the immediate attempt; later commits can change the result'
              : undefined;
    const relatedRules = [
        ...(part ? [relatedRule(rule, 'partial', part, step?.text)] : []),
        ...unknown.map(({ text }) => relatedRule(rule, 'unknownTerm', `not evaluated statically: ${text}`, text)),
    ];
    const result = { ...(part ? partial(part) : noCredit), ...(relatedRules.length && { relatedRules }) };
    return part ? residual(result, !!immediate, immediateRows, immediateAttempts) : result;
}

type Effect = ReturnType<QuestionScenario['effects']>[number];
function emittedEvents(effects: Effect[]): string[] {
    return unique(
        effects.flatMap(({ emits }) => emits.flatMap(({ event, multiplicity }) => (multiplicity?.upper === 0 ? [] : [event.target?.id ?? event.text]))),
    );
}

function effectWords(fields: string[], events: string[]): string {
    return [fields.length && `write ${fields.join(', ')}`, events.length && `emit ${events.join(', ')}`].filter(Boolean).join(' and ');
}

function availability(scenario: QuestionScenario, source: SourceModel): QuestionAnswer | undefined {
    const { firstNode, secondNode, second, feasible, attempts, immediate, lasting } = scenario;
    if (!feasible || !secondNode || firstNode !== secondNode || !second) return undefined;
    if (!attempts.length) return answer('refused', 'refused by the state machine');
    const describe = (state: RecordState) => {
        const eligible = attempts.find(({ before }) => before?.state === state.state && before?.kind === state.kind);
        const label = stateLabel(scenario, secondNode, state.state) + (state.kind ? ` (${state.kind})` : '');
        if (!eligible) return `not available in ${label}`;
        const names = requirementsOf(source, eligible.command, secondNode.aggregate, state.kind).map(({ name }) => name);
        return `accepted in ${label}${names.length ? ` (requirements: ${names.join(', ')})` : ''}`;
    };
    const now = immediate.get(secondNode) ?? [];
    const later = (lasting.get(secondNode) ?? []).filter((state) => !now.some((record) => record.state === state.state && record.kind === state.kind));
    const list = (states: RecordState[]) => [...new Set(states.map(describe))].join(', ');
    return answer('availability', `immediately after: ${list(now)}${later.length ? `; after other commands: ${list(later)}` : ''}`);
}

function outcome(
    rule: Rule,
    binding: Binding,
    scenario: QuestionScenario,
    source: SourceModel,
    targets: RecordState[],
    reach: string[],
    statedTerms: Expr[],
    review?: CoverageInputs,
    ask?: AskEvaluation,
): QuestionResult {
    const { target, region, statesAt } = scenario;
    const targetAliases = [...binding].filter(([, { node }]) => node === target).map(([name]) => name);
    if (!targetAliases.length || rule.step || rule.clause.form === 'allow') return noCredit;
    const related = (kind: RelatedQuestionRule['kind'], detail: string, term?: string) => ({
        ...noCredit,
        relatedRules: [relatedRule(rule, kind, detail, term)],
    });
    const root = rule.declaration.participants[0]?.name;
    const requiredSiblings = [...binding].filter(([alias, { node, optional }]) => alias !== root && !node && !optional).map(([alias]) => alias);
    const rows = rowsOf(binding, (node) => statesAt(region, node), scenario, target, requiredSiblings);
    if (!rows || rows.length * targets.length > GRID_LIMIT) return related('evaluationLimit', 'scenario exceeds the static evaluation limit');
    const wanted = rule.clause.form === 'settled';
    const projected = rows.map((row) => {
        const evaluated = requiredSiblings.some((alias) => !row.get(alias))
            ? []
            : targets.map((state) => ({
                  state: state.state,
                  ...truth(rule, source, new Map([...row, ...targetAliases.map((alias) => [alias, state] as const)])),
              }));
        const compatible = evaluated.filter(({ value }) => value === wanted || value === undefined);
        return { allowed: evaluated.length ? reach.filter((state) => compatible.some((entry) => entry.state === state)) : reach, row, evaluated };
    });
    const evaluated = projected.flatMap(({ evaluated }) => evaluated);
    const unknown = unique(evaluated.flatMap(({ value, unknown }) => (value === undefined ? unknown : [])));
    if (unknown.length) {
        if (wanted && projected.some(({ allowed }) => !allowed.length)) {
            return related('siblingExclusion', 'rules out some combinations of sibling states in this region');
        }
        const { first, firstNode, second, secondNode, reactions } = scenario;
        const later = [...(second && secondNode ? [{ command: second, node: secondNode }] : []), ...reactions];
        const writes = [...(first && firstNode ? [{ command: first, node: firstNode }] : []), ...later];
        const bears = unknown.every((term) => readsWrite(term, binding, scenario, writes));
        if (review) {
            review.bears = bears;
        }
        const narrows = projected.every(({ allowed }) => allowed.length < reach.length);
        if (wanted && !requiredSiblings.length && bears && (narrows || unknown.some((term) => readsWrite(term, binding, scenario, later, target)))) {
            statedTerms.push(...unknown);
            return answered(answer('required', rule.reference.reading, rule.reference, reach, unknown), 'bothSucceed');
        }
        return { ...noCredit, relatedRules: unknown.map(({ text }) => relatedRule(rule, 'unknownTerm', `not evaluated statically: ${text}`, text)) };
    }
    const known = projected.flatMap(({ allowed, row }) => (allowed?.length && row ? [{ allowed, row }] : []));
    if (!known.length) {
        if (reach.length === 1 && projected.length) return related('contradiction', 'contradicts behaviour in every reachable case');
        return related('noProjection', 'no compatible target state in the both-succeeded region');
    }
    const siblingsExcluded =
        known.length < projected.length ? related('siblingExclusion', 'rules out some combinations of sibling states in this region') : noCredit;
    const missingParticipant = 'covers only bindings where the additional participant exists';
    if (reach.length === 1) {
        if (known.length < projected.length) return siblingsExcluded;
        return requiredSiblings.length ? related('partial', missingParticipant) : related('restatement', 'restates behaviour');
    }
    const property = rule.clause.form === 'settled' ? 'must be' : 'must always be';
    const subject = scenario.typedAggregate(target.aggregate)?.label ?? target.aggregate;
    const describe = (states: string[]) =>
        `${rule.clause.form === 'settled' ? 'the settled ' : ''}${subject} ${property} ${states.map((state) => stateLabel(scenario, target, state)).join(' or ')}`;
    const distinctStates = new Set(known.map(({ allowed }) => JSON.stringify(allowed)));
    const narrowed = known.every(({ allowed }) => allowed.length < reach.length);
    if (distinctStates.size === 1)
        return narrowed
            ? { ...siblingsExcluded, ...answered(answer('required', `if both succeed, ${describe(known[0].allowed)}`, rule.reference, reach), 'bothSucceed') }
            : known.length < projected.length
              ? siblingsExcluded
              : related('noProjection', 'excludes no reachable target state');
    const aliases = [...binding.keys()].filter((name) => !targetAliases.includes(name));
    const shape = (state: RecordState | undefined) => JSON.stringify([state?.state, state?.kind, !!state]);
    const cases = new Map<string, { when: string; allowed: Set<string> }>();
    const varying = aliases.filter((name) => new Set(known.map(({ row }) => shape(row.get(name)))).size > 1);
    const relevant = varying.filter((name) => {
        const groups = new Map<string, Set<string>>();
        for (const { row, allowed } of known) {
            const key = JSON.stringify(varying.filter((other) => other !== name).map((other) => shape(row.get(other))));
            const group = groups.get(key) ?? new Set();
            group.add(JSON.stringify(allowed));
            groups.set(key, group);
        }
        return [...groups.values()].some((group) => group.size > 1);
    });
    for (const { row, allowed } of known) {
        const key = JSON.stringify(relevant.map((name) => shape(row.get(name))));
        const when = relevant
            .map((name) => {
                const { aggregate } = binding.get(name)!;
                const record = row.get(name);
                const type = scenario.typedAggregate(aggregate);
                const display = type?.label ?? type?.name ?? name;
                const state = stateLabel(scenario, { aggregate, key: '' }, record?.state);
                return record ? `${display} is ${state}${record.kind ? ` (${record.kind})` : ''}` : `${display} is absent`;
            })
            .join(' and ');
        const entry = cases.get(key) ?? { when, allowed: new Set<string>() };
        allowed.forEach((state) => entry.allowed.add(state));
        cases.set(key, entry);
    }
    const readings = [...cases.values()];
    const reading = readings
        .map(
            ({ when, allowed }) =>
                `when ${when || 'the other states are unchanged'}: ${allowed.size < reach.length ? describe([...allowed]) : 'the rule leaves all reachable states'}`,
        )
        .join('\n');
    const result =
        narrowed && readings.every(({ allowed }) => allowed.size < reach.length)
            ? { ...siblingsExcluded, ...answered(answer('required', reading, rule.reference, reach), 'bothSucceed') }
            : {
                  openReason: reading,
                  ...related('partial', requiredSiblings.length ? missingParticipant : 'covers only some outcome cases'),
              };
    if (ask && !result.answer && known.some(({ allowed }) => allowed.length < reach.length)) {
        const roles = participantRoles(binding, scenario.instances);
        const remaining = projected.filter(({ allowed }) => allowed.length === reach.length);
        ask.occurrences.setResidual(result, [
            {
                shape: [
                    rule.clause.form,
                    predicateShape(rule.body, roles),
                    tupleSet(
                        remaining.map(({ allowed, row }) => [
                            tupleSet([...row].map(([alias, record]) => [roles.get(alias), recordIdentity(record)])),
                            [...allowed].sort(),
                        ]),
                    ),
                ],
                predicate: { expression: rule.body, participants: participantAggregates(binding) },
                uncoveredCases: tupleSet(
                    remaining.map(({ row }) =>
                        relevant.map((name) => ({
                            aggregate: binding.get(name)!.aggregate,
                            state: row.get(name)?.state,
                            absent: !row.get(name),
                        })),
                    ),
                ),
                rule: rule.reference,
                missingBinding: requiredSiblings.length > 0,
                immediate: false,
                immediateOnly: false,
                guardChanges: [],
            },
        ]);
    }
    return result;
}

type BoundRule = { rule: Rule; binding: Binding };
type CandidateObligation = Omit<Obligation, 'dischargedBy' | 'nearMisses'>;

function discharge(
    obligation: CandidateObligation,
    candidates: BoundRule[],
    matches: (candidate: BoundRule) => boolean,
    related: (candidate: BoundRule) => boolean,
): Obligation {
    const proven = obligation.closable ? candidates.find(matches) : undefined;
    const nearMisses = candidates.filter((candidate) => candidate !== proven && related(candidate));
    return {
        ...obligation,
        ...(proven && { dischargedBy: proven.rule.reference }),
        ...(nearMisses.length && {
            nearMisses: nearMisses.map(({ rule }) => relatedRule(rule, 'partial', `does not discharge the ${obligation.kind} obligation`)),
        }),
    };
}

function effectRoles(node: Instance, instances: Instance[]) {
    return participantRoles(new Map([['target', { ...node, node, optional: false }]]), instances);
}

// Compare rules in the same participant roles, independent of alias spelling.
export function participantRoles(binding: Binding, instances: Instance[]) {
    return new Map(
        [...binding].map(([alias, { node, aggregate, key, optional }]) => [alias, previewRole(aggregate, key, optional, node && instances.indexOf(node))]),
    );
}

function participantAggregates(binding: Binding) {
    return new Map([...binding].map(([alias, { aggregate }]) => [alias, aggregate]));
}

function commitObligations(
    statedTerms: Expr[],
    bound: BoundRule,
    candidates: BoundRule[],
    scenario: QuestionScenario,
    source: SourceModel,
    ask?: AskEvaluation,
): Obligation[] {
    const { first, firstNode, second, secondNode } = scenario;
    if (!statedTerms.length || !first || !second || !firstNode || !secondNode) return [];
    const rolesOf = (binding: Binding) => participantRoles(binding, scenario.instances);
    const roles = rolesOf(bound.binding);
    const signature = (roles: ReadonlyMap<string, string>) => JSON.stringify([...roles.values()].sort());
    const sameParticipants = signature(roles);
    const never = candidates.filter(({ rule, binding }) => rule.clause.form === 'never' && !rule.step && signature(rolesOf(binding)) === sameParticipants);
    const counterexamples = new Map(
        logicalLeaves(bound.rule.body).flatMap(({ expr, negated }) => (statedTerms.includes(expr) ? [[expr, negated] as const] : [])),
    );
    const counterexampleShapes = new Map([...counterexamples].map(([term, negated]) => [term, predicateShape(negated ? term : negate(term), roles)]));
    const expectedShapes = new Set(counterexampleShapes.values());
    const commitRows = rowsOf(bound.binding, scenario.commit, scenario);
    const aliasesByRole = new Map([...roles].map(([name, role]) => [role, name]));
    const committed = [...bound.binding].filter(([, { node }]) => node && (node === firstNode || node === secondNode));
    return statedTerms.flatMap((term) => {
        const byAlias = new Map([...bound.binding.keys()].map((alias) => [alias, fieldsRead(term, alias)]));
        const subjects = committed.filter(([alias]) => byAlias.get(alias)?.length);
        if (!subjects.length) return [];
        const [alias, { aggregate }] = subjects.find(([, { node }]) => node === scenario.target) ?? subjects[0];
        const fields = byAlias.get(alias);
        const byRole = new Map([...roles].map(([name, role]) => [role, byAlias.get(name)]));
        const expected = counterexampleShapes.get(term);
        // A row needs commit-time coverage if violating this term can make the settled rule false.
        const guardedRows = commitRows?.filter(
            (row) => truth(bound.rule, source, row, undefined, (expr) => (expr === term ? counterexamples.get(term) : undefined)).value !== true,
        );
        const obligation = discharge(
            {
                kind: 'commitTime',
                detail: `When ${second.command} commits before the follow-up steps run, what must hold for ${term.text}?`,
                subject: { participant: alias, aggregate, fields, commands: [first.id, second.id] },
                closable: true,
            },
            never,
            ({ rule, binding }) => {
                if (!expected || !guardedRows?.length) return false;
                const otherRoles = rolesOf(binding);
                const conjuncts = terms(rule.body).map((expr) => ({ expr, shape: predicateShape(expr, otherRoles) }));
                if (!conjuncts.some(({ shape }) => shape === expected)) return false;
                const matched = conjuncts.filter(({ shape }) => expectedShapes.has(shape));
                const assumed = new Set(matched.map(({ expr }) => expr));
                const otherViolations = [...counterexampleShapes].filter(
                    ([, shape]) => shape !== expected && matched.some((conjunct) => conjunct.shape === shape),
                );
                return guardedRows.every((row) => {
                    // A never requiring several violations must also cover cases where just this term fails.
                    const requiresUnrelatedViolation = otherViolations.some(([other]) => {
                        const violation = counterexamples.get(other)!;
                        if (truth({ ...bound.rule, body: other }, source, row).value === violation) return false;
                        return (
                            truth(bound.rule, source, row, undefined, (expr) =>
                                expr === term ? counterexamples.get(term) : expr === other ? !violation : undefined,
                            ).value !== true
                        );
                    });
                    if (requiresUnrelatedViolation) return false;
                    // Align the rows by participant role, since aliases and declaration order may differ.
                    const renamed: Row = new Map([...otherRoles].map(([name, role]) => [name, row.get(aliasesByRole.get(role)!)]));
                    return truth(rule, source, renamed, undefined, (expr) => (assumed.has(expr) ? true : undefined)).value === true;
                });
            },
            ({ rule, binding }) => [...rolesOf(binding)].some(([name, role]) => byRole.get(role)?.some((field) => reads(rule.body, name, field))),
        );
        if (ask) {
            const { context, occurrences } = ask;
            const predicate = counterexamples.get(term) ? negate(term) : term;
            const participants = participantAggregates(bound.binding);
            occurrences.record(obligation, {
                context,
                ruleLabel: bound.rule.reference.label,
                originatingRules: [bound.rule.reference.id],
                predicate: { expression: predicate, participants },
                ruleCondition: { expression: bound.rule.body, participants },
                windowRelation: {
                    kind: 'window',
                    scope: windowScope(context),
                    timing: windowTiming(scenario),
                    roles: [...roles.values()],
                    events: [],
                    fields: [...roles].flatMap(([name, role]) =>
                        [...(byAlias.get(name) ?? []), ...(reads(term, name, 'state') ? ['state'] : [])].map((field) => windowField(role, field)),
                    ),
                },
                transitions: tupleSet(scenario.causal.map(transitionIdentity)),
                ...obligationIdentity('commitTime', context, roles, [
                    predicateShape(predicate, roles),
                    predicateShape(bound.rule.body, roles),
                    tupleSet((guardedRows ?? []).map((row) => tupleSet([...row].map(([alias, record]) => [roles.get(alias), recordIdentity(record)])))),
                    tupleSet(scenario.causal.map(transitionIdentity)),
                ]),
            });
        }
        return [obligation];
    });
}

function equalityOn(expr: Expr, alias: string, field: string): boolean {
    return (
        expr.k === 'binary' &&
        expr.op === '==' &&
        ((fieldOf(expr.left, alias) === field && !reads(expr.right, alias, field)) || (fieldOf(expr.right, alias) === field && !reads(expr.left, alias, field)))
    );
}

function fixesEffects(
    bound: BoundRule,
    node: Instance,
    fields: string[],
    statePart: boolean,
    scenario: Pick<QuestionScenario, 'region' | 'statesAt' | 'allStates'>,
    source: SourceModel,
): boolean {
    if (!fields.length && !statePart) return false;
    const { rule, binding } = bound;
    if (rule.clause.form !== 'settled' || [...binding.values()].some((participant) => !participant.node && !participant.optional)) return false;
    const alias = [...binding].find(([, participant]) => participant.node === node)?.[0];
    if (!alias) return false;
    const rows = rowsOf(binding, (instance) => scenario.statesAt(scenario.region, instance), scenario, node);
    const actual = scenario.statesAt(scenario.region, node);
    const grid = scenario.allStates(node);
    if (!rows?.length || !actual.length || rows.length * (actual.length + grid.length) > GRID_LIMIT) return false;
    const leaves = logicalLeaves(rule.body)
        .filter(({ negated }) => !negated)
        .map(({ expr }) => expr);
    const evaluate = (row: Row, record: RecordState, assume?: (expr: Expr) => Truth) =>
        truth(rule, source, new Map([...row, [alias, record]]), undefined, assume).value;
    if (!rows.every((row) => actual.every((record) => evaluate(row, record) !== false))) return false;
    const requiresFields = fields.every((field) => {
        const equalities = leaves.filter((expr) => equalityOn(expr, alias, field));
        return equalities.some((expr) =>
            rows.every((row) => actual.every((record) => evaluate(row, record, (leaf) => (leaf === expr ? false : undefined)) === false)),
        );
    });
    if (!requiresFields || !statePart) return requiresFields;
    const states = unique(actual.map(({ state }) => state));
    // A state obligation needs a state restriction independent of any unproved value relation.
    return (
        states.length === 1 &&
        states[0] !== undefined &&
        grid.some(({ state }) => state !== states[0]) &&
        rows.every((row) => grid.every((record) => (evaluate(row, record) !== false) === (record.state === states[0])))
    );
}

function skippedObligation(
    kind: 'skippedEffect' | 'lostReaction' | 'externalLostReaction',
    command: CommandStep,
    node: Instance,
    effects: Effect[],
    statePart: boolean,
    candidates: BoundRule[],
    policies: PolicyElement[],
    scenario: Pick<QuestionScenario, 'region' | 'statesAt' | 'allStates'>,
    source: SourceModel,
    policy?: string,
    ask?: AskEvaluation & { model: DomainModel; delivery: QuestionDelivery; attempts: Success[]; enteredState?: string; originatingRules?: readonly string[] },
): Obligation[] {
    const fields = unique(effects.flatMap(({ changes }) => changes.map(({ name }) => name)));
    const events = emittedEvents(effects);
    const subscribers = events.filter((event) => policies.some(({ policy }) => policy.event === event));
    if (!fields.length && !statePart && !subscribers.length) return [];
    const obligationKind = kind === 'externalLostReaction' ? 'lostReaction' : kind;
    const describe = effectWords(fields, events);
    const obligation = discharge(
        {
            kind: obligationKind,
            detail:
                obligationKind === 'lostReaction'
                    ? `When ${policy} cannot run ${command.command} because a rule refuses it, what should happen${describe ? ` to its effects (${describe})` : ''}?`
                    : `When ${command.command} cannot run, what should happen${describe ? ` to its effects (${describe})` : ' to the final state'}?`,
            subject: { aggregate: command.aggregate, fields, events, commands: [command.id] },
            closable: !subscribers.length,
        },
        candidates,
        (candidate) => fixesEffects(candidate, node, fields, statePart, scenario, source),
        ({ rule, binding }) =>
            rule.clause.form === 'settled' &&
            [...binding].some(([alias, participant]) => participant.node === node && (reads(rule.body, alias) || reads(rule.body, alias, 'state'))),
    );
    if (ask) {
        const { context, occurrences, delivery, attempts, enteredState } = ask;
        occurrences.record(obligation, {
            context,
            originatingRules: ask.originatingRules,
            deliveries: [delivery],
            deliveryEffect: deliveryPreview(ask.model, policies, context, delivery, attempts, [kind === 'skippedEffect' ? 'local' : 'rule'], enteredState),
            transitions: tupleSet(attempts.map(transitionIdentity)),
            enteredState,
            ...obligationIdentity(kind, context, effectRoles(node, [node]), [
                delivery,
                tupleSet(attempts.map((attempt) => successIdentity(attempt))),
                statePart,
                enteredState ?? null,
                tupleSet(
                    policies
                        .filter(({ policy }) => subscribers.includes(policy.event))
                        .map(({ id, policy }) => [id, policy.event, policy.aggregate, policy.command]),
                ),
            ]),
        });
    }
    return [obligation];
}

function reachablePolicies(
    first: CommandStep,
    scenario: QuestionScenario,
    byEvent: ReadonlyMap<string, PolicyElement[]>,
    rootAttempts: Success[],
    model: DomainModel,
    ask?: AskEvaluation,
): { entry: PolicyElement; delivery?: QuestionDelivery }[] {
    const seen = new Set<string>();
    const seenDeliveries = new Set<string>();
    const result: { entry: PolicyElement; delivery?: QuestionDelivery }[] = [];
    const queue: { emitter: CommandStep; effects: Effect[]; attempts?: Success[] }[] = [
        { emitter: first, effects: rootAttempts.map(({ effect }) => effect), attempts: rootAttempts },
    ];
    for (const { emitter, effects, attempts } of queue) {
        for (const event of emittedEvents(effects)) {
            for (const entry of byEvent.get(event) ?? []) {
                const visited = seen.has(entry.id);
                if (visited && !ask) continue;
                const { aggregate, command } = entry.policy;
                const next = { id: commandId(aggregate, command), aggregate, command };
                if (ask) {
                    const emissions = attempts
                        ? attempts
                              .filter(({ effect }) => emittedEvents([effect]).includes(event))
                              .map(({ before, after, effect }) => ({
                                  ...emitter,
                                  from: before?.state,
                                  to: effect.to,
                                  kind: after.kind,
                                  outcome: effect.outcome,
                              }))
                        : effects.flatMap((effect) =>
                              emittedEvents([effect]).includes(event)
                                  ? effect.from.map((from) => ({ ...emitter, from, to: effect.to, kind: effect.kind, outcome: effect.outcome }))
                                  : [],
                          );
                    const delivery = edgeIdentity(policyEdge(model, entry, emitter, next, emissions));
                    const key = JSON.stringify(delivery);
                    if (!seenDeliveries.has(key)) {
                        seenDeliveries.add(key);
                        result.push({ entry, delivery });
                    }
                } else result.push({ entry });
                if (!visited) {
                    seen.add(entry.id);
                    queue.push({ emitter: next, effects: scenario.effects(next) });
                }
            }
        }
    }
    return result;
}

function repeatedObligations(
    scenario: QuestionScenario,
    byEvent: ReadonlyMap<string, PolicyElement[]>,
    rules: Rule[],
    source: SourceModel,
    model: DomainModel,
    ask?: AskEvaluation,
): Obligation[] {
    const { first, second, family } = scenario;
    if (!first || !second || !family) return [];
    const a = reachablePolicies(first, scenario, byEvent, scenario.firstSuccesses, model, ask);
    const b = reachablePolicies(second, scenario, byEvent, scenario.causal, model, ask);
    const seen = new Set<string>();
    const result: Obligation[] = [];
    const occurrences: Obligation[] = [];
    for (const { entry: left, delivery: leftDelivery } of a) {
        for (const { entry: right, delivery: rightDelivery } of b) {
            const { aggregate, command } = left.policy;
            if (left.id === right.id || aggregate !== right.policy.aggregate || command !== right.policy.command) continue;
            const id = commandId(aggregate, command);
            const fields = unique(scenario.effects({ id, aggregate, command }).flatMap(({ changes }) => changes.map(({ name }) => name)));
            const key = JSON.stringify([id, ...[left.id, right.id].sort()]);
            const alreadySeen = seen.has(key);
            if (alreadySeen && !ask) continue;
            seen.add(key);
            const valid = (field: string) =>
                field === 'id'
                    ? aggregate === family
                    : scenario
                          .typedAggregate(aggregate)
                          ?.fields.some((entry) => entry.name === field && entry.kind === 'references' && entry.target === family);
            const route = left.policy.binding.route;
            const rightRoute = right.policy.binding.route;
            const boundKey =
                route?.aggregate === family && rightRoute?.aggregate === family && route.targetField === rightRoute.targetField && valid(route.targetField)
                    ? route.targetField
                    : undefined;
            const node =
                boundKey === undefined
                    ? undefined
                    : (scenario.instances.find((instance) => instance.aggregate === aggregate && instance.key === boundKey) ?? { aggregate, key: boundKey });
            const candidates = rules.flatMap((rule) => {
                if (!node || rule.clause.form !== 'settled') return [];
                const binding = bindingOf(rule, { ...scenario, instances: unique([...scenario.instances, node]) }, false, [node]);
                return binding ? [{ rule, binding }] : [];
            });
            const obligation = discharge(
                {
                    kind: 'repeatedEffect',
                    policies: [left.id, right.id],
                    detail: `When ${left.id} and ${right.id} both run ${command}, what must the combined effect be?`,
                    subject: { aggregate, commands: [id], fields },
                    closable: boundKey !== undefined && fields.length > 0,
                },
                candidates,
                (candidate) => !!node && fixesEffects(candidate, node, fields, false, scenario, source),
                ({ rule, binding }) =>
                    [...binding].some(([alias, participant]) => participant.node === node && fields.some((field) => reads(rule.body, alias, field))),
            );
            if (!alreadySeen) result.push(obligation);
            if (ask && leftDelivery && rightDelivery) {
                const { context } = ask;
                const deliveries = [leftDelivery, rightDelivery];
                const attempts = scenario.successes({ id, aggregate, command }, scenario.allStates(node ?? { aggregate, key: '' }));
                ask.occurrences.record(obligation, {
                    context,
                    deliveries,
                    transitions: tupleSet(attempts.map(transitionIdentity)),
                    ...obligationIdentity(
                        'repeatedEffect',
                        context,
                        node && effectRoles(node, unique([...scenario.instances, node])),
                        [id, [...fields].sort(), tupleSet(attempts.map((attempt) => successIdentity(attempt)))],
                        deliveries,
                    ),
                });
                occurrences.push(obligation);
            }
        }
    }
    ask?.occurrences.merge(result, [occurrences]);
    return result;
}

function unionObligations(inputs: Obligation[][], occurrences?: QuestionOccurrences): Obligation[] {
    const unique = new Map<string, Obligation>();
    for (const obligation of inputs.flat()) {
        const key = JSON.stringify([obligation.kind, obligation.subject, obligation.detail, obligation.closable]);
        const prior = unique.get(key);
        if (!prior || (prior.dischargedBy && !obligation.dischargedBy)) unique.set(key, obligation);
    }
    const result = [...unique.values()];
    occurrences?.merge(result, inputs);
    return result;
}

function resultOf(results: QuestionResult[], fallback?: QuestionAnswer, openReason?: string, occurrences?: QuestionOccurrences): QuestionResult {
    const selected =
        results.find(({ answer }) => answer?.decision === 'refused' && answer.basis === 'evaluated') ??
        results.find(({ answer }) => answer?.basis === 'evaluated') ??
        results.find(({ answer }) => answer);
    const resolved = selected?.answer ?? fallback;
    const obligations = unionObligations(
        results.flatMap(({ answer, obligations }) => (answer && obligations ? [obligations] : [])),
        occurrences,
    );
    const partial = [...new Set(results.flatMap((entry) => (entry.openReason ? [entry.openReason] : [])))];
    const related = results.flatMap(({ relatedRules }) => relatedRules ?? []);
    return {
        testCredit: selected?.testCredit ?? 'none',
        ...(obligations.length && { obligations }),
        ...(resolved ? { answer: resolved } : partial.length || openReason ? { openReason: partial.join('\n') || openReason } : {}),
        ...(related.length && { relatedRules: related }),
    };
}

export interface RuleMatch {
    rule: string;
    clause: string;
    question: 'admission' | 'outcome';
    binding: Binding;
    result: QuestionResult;
    scenario: QuestionScenario;
}

function canRefuse(
    rule: Rule,
    binding: Binding,
    alias: string,
    attempt: Success,
    scenario: Pick<QuestionScenario, 'allStates' | 'effects'>,
    source: SourceModel,
    records: (node: Instance) => RecordState[],
): boolean {
    if (rule.clause.form !== 'never' || (rule.step && rule.step.participant !== alias)) return false;
    const node = binding.get(alias)?.node;
    if (!node) return false;
    const rows = rowsOf(binding, records, scenario, node);
    return (
        rows?.some((row) => {
            for (const [name, participant] of binding) if (participant.node === node) row.set(name, rule.step ? attempt.before : attempt.after);
            const step = rule.step;
            const changed = step?.k === 'ruleChange' ? necessaryChange(source, node, attempt, step.field) : undefined;
            const { value } = truth(rule, source, row, step ? { alias, state: attempt.after, changed } : undefined);
            if (value !== undefined) return value;
            const { command } = attempt;
            return (
                !!step || readsWrite(rule.body, binding, scenario, [{ command: { id: command.id, aggregate: node.aggregate, command: command.name }, node }])
            );
        }) ?? false
    );
}

function externalLostReactions(
    model: DomainModel,
    source: SourceModel,
    rules: Rule[],
    policies: PolicyElement[],
    scenarios: ReturnType<typeof questionScenarios>,
    occurrences?: QuestionOccurrences,
) {
    const emitted = new Set(
        model.elements.flatMap((aggregate) =>
            aggregate.kind === 'aggregate'
                ? aggregate.commands.flatMap(({ name }) =>
                      emittedEvents(scenarios.effects({ id: commandId(aggregate.id, name), aggregate: aggregate.id, command: name })),
                  )
                : [],
        ),
    );
    const { allStates, effects } = scenarios;
    const scenario = { allStates, effects, region: new Map(), statesAt: (_frame: QuestionScenario['region'], node: Instance) => allStates(node) };
    return policies.flatMap((entry) => {
        const { id, policy } = entry;
        const { aggregate, event, command } = policy;
        if (emitted.has(event) || elementOf(model, event)?.kind !== 'event') return [];
        const target = { id: commandId(aggregate, command), aggregate, command };
        const node = { aggregate, key: policy.binding.route?.targetField ?? '' };
        const bindings = rules.flatMap((rule) => {
            const binding: Binding = new Map(
                rule.declaration.participants.map((participant, index) => {
                    const target = participant.aggregate.target?.id ?? participant.aggregate.text;
                    const key = index === 0 ? 'id' : (participant.join?.text ?? '');
                    const bound = target === aggregate;
                    return [participant.name, { aggregate: target, key, optional: participant.optional, node: bound ? node : undefined }];
                }),
            );
            return [...binding.values()].some((participant) => participant.node === node) ? [{ rule, binding }] : [];
        });
        const refused = scenarios
            .successes(target, allStates(node))
            .filter((attempt) =>
                bindings.some(({ rule, binding }) =>
                    [...binding].some(
                        ([alias, participant]) => participant.node === node && canRefuse(rule, binding, alias, attempt, scenario, source, allStates),
                    ),
                ),
            );
        if (!refused.length) return [];
        const topic = [event, `${aggregate}.${command}`].sort().join('~');
        const obligations = skippedObligation(
            'externalLostReaction',
            target,
            node,
            refused.map(({ effect }) => effect),
            refused.some(({ before, after }) => before?.state !== after.state),
            bindings,
            policies,
            scenario,
            source,
            id,
            occurrences && {
                occurrences,
                model,
                context: { topic, first: event, second: target.id },
                delivery: edgeIdentity(policyEdge(model, entry, null, target, [])),
                attempts: refused,
            },
        );
        return obligations.map((obligation) => ({ topic, event, policy: id, obligation }));
    });
}

export function questionAnswers(
    model: DomainModel,
    source: SourceModel | undefined,
    invalidRules: ReadonlySet<string> = new Set(),
    occurrences?: QuestionOccurrences,
) {
    const rules = (source?.elements ?? []).flatMap((declaration): Rule[] => {
        if (declaration.kind !== 'rule' || invalidRules.has(declaration.id)) return [];
        const element = elementOf(model, declaration.id);
        if (element?.kind !== 'rule') return [];
        return declaration.clauses.flatMap((clause, index) => {
            const body = clause.form === 'allow' ? clause.guard : clause.body;
            const step = terms(body).find((expr): expr is Step => expr.k === 'ruleChange' || (expr.k === 'ruleState' && expr.operator === 'becomes'));
            const reference = {
                id: element.id,
                clause: ruleClauseId(element.id, clause.form),
                label: element.label ?? element.name,
                reading: element.rule.clauses[index]!.reading,
            };
            return [{ declaration, clause, body, reference, step }];
        });
    });
    const policies = policyList(model);
    const byEvent = new Map<string, PolicyElement[]>();
    for (const entry of policies) {
        const event = entry.policy.event;
        const existing = byEvent.get(event) ?? [];
        existing.push(entry);
        byEvent.set(event, existing);
    }
    const matched = new Set<string>();
    const scenarios = source && questionScenarios(model, source);
    function deliveryCases(finding: QuestionFinding, path: QuestionPath, scenario: QuestionScenario) {
        const deliveries = [...path.edges, finding.edge];
        return scenario.reactions.map(({ command, node }, index) => ({
            command,
            node,
            edge: deliveries[index],
            successes:
                deliveries[index] === finding.edge
                    ? [...scenario.successes(command, scenario.statesAt(scenario.region, node)), ...scenario.skipped]
                    : (scenario.pathAttempts[index] ?? []),
        }));
    }

    function recordFailurePreviews(ask: AskEvaluation, cases: ReturnType<typeof deliveryCases>, scenario: QuestionScenario, enteredState?: string) {
        return cases.flatMap(
            ({ command, node, edge, successes }) =>
                deliveryPreview(
                    model,
                    policies,
                    ask.context,
                    edgeIdentity(edge),
                    successes.length ? successes : scenario.successes(command, scenario.allStates(node)),
                    ['local', 'rule'],
                    edge === cases.at(-1)?.edge && scenario.skipped.length ? enteredState : undefined,
                ) ?? [],
        );
    }

    function evaluate(
        finding: QuestionFinding,
        path: QuestionPath,
        order: QuestionOrder,
        { review, observe }: { review?: Record<'admission' | 'outcome', QuestionReview>; observe?: (match: RuleMatch) => void } = {},
    ): { admission: QuestionResult; outcome: QuestionResult } {
        if (review) review.outcome.region = [];
        if (path.unresolvedReason && !observe) {
            const result = { ...noCredit, openReason: path.unresolvedReason };
            return { admission: result, outcome: result };
        }
        if (!source || !scenarios) return { admission: noCredit, outcome: noCredit };
        if (path.targetRelation.kind === 'unknown') {
            const reason = `The model cannot identify which ${finding.edge.target.aggregate.split('.').at(-1)} instance ${finding.edge.event.split('.').at(-1)} concerns for this order of actions.`;
            const admission = { ...noCredit, openReason: reason };
            const outcome = { ...noCredit, openReason: reason };
            if (occurrences) {
                const scenario = scenarios.evaluate(finding, path, order);
                const deliveries = recordFailurePreviews(
                    { occurrences, context: orderIdentityContext(finding, path, order) },
                    deliveryCases(finding, path, scenario),
                    scenario,
                );
                occurrences.setPreviews(finding.id, path.id, order, { deliveries });
            }
            return { admission, outcome };
        }
        const scenario = scenarios.evaluate(finding, path, order);
        const ask = occurrences && { occurrences, context: orderIdentityContext(finding, path, order) };
        const targets = scenario.both && path.targetRelation.kind === 'sameInstance' ? (scenario.region.get(scenario.target) ?? []) : [];
        if (review) {
            review.admission.writes = review.outcome.writes = declaredWrites(scenario);
            review.outcome.region = statesForReview(scenario, scenario.target, targets);
        }
        const applicable = rules.flatMap((rule) => {
            const binding = bindingOf(rule, scenario, false);
            if (!binding) return [];
            matched.add(rule.reference.id);
            return [{ rule, binding }];
        });
        const admissionInputs = review && applicable.map((): CoverageInputs => ({}));
        const admissions = scenario.feasible
            ? applicable.map(({ rule, binding }, index) => admission(rule, binding, scenario, source, admissionInputs?.[index], ask))
            : [];
        if (review) {
            review.admission.rules = applicable.map(({ rule }, index) => ({
                rule: rule.reference,
                result: admissions[index],
                coverage: admissionInputs?.[index],
            }));
            if (scenario.feasible && scenario.secondNode) {
                review.admission.immediate = statesForReview(scenario, scenario.secondNode, scenario.statesAt(scenario.immediate, scenario.secondNode));
                review.admission.region = statesForReview(scenario, scenario.secondNode, scenario.statesAt(scenario.lasting, scenario.secondNode));
            }
        }
        if (observe) {
            applicable.forEach(({ rule, binding }, index) => {
                const clause = rule.clause;
                if (
                    (clause.form === 'never' && (!rule.step || binding.get(rule.step.participant)?.node === scenario.secondNode)) ||
                    (clause.form === 'allow' &&
                        clause.command.target?.id === scenario.second?.id &&
                        binding.get(clause.participant)?.node === scenario.secondNode)
                ) {
                    const result = admissions[index] ?? { ...noCredit, openReason: `The model does not establish a successful first action for this path.` };
                    observe({ rule: rule.reference.id, clause: rule.reference.clause, question: 'admission', binding, result, scenario });
                }
            });
        }
        const observeOutcome = (rule: Rule, binding: Binding, result: QuestionResult) => {
            if (!observe || rule.step || rule.clause.form === 'allow') return;
            observe({ rule: rule.reference.id, clause: rule.reference.clause, question: 'outcome', binding, result, scenario });
        };
        const observeOpenOutcomes = (result: QuestionResult, except?: string) => {
            if (!observe) return;
            for (const { rule } of applicable) {
                if (rule.step || rule.reference.id === except) continue;
                const binding = bindingOf(rule, scenario, true);
                if (binding) observeOutcome(rule, binding, result);
            }
        };
        const ruleAnswered = admissions.some(({ answer }) => answer !== undefined);
        const difference =
            path.targetRelation.kind === 'possiblyDifferent'
                ? `These may be different ${finding.edge.target.aggregate.split('.').at(-1)} instances of the same ${path.targetRelation.root.split('.').at(-1)}.`
                : undefined;
        const behaviour = !ruleAnswered && !admissions.some(({ openReason }) => openReason) ? availability(scenario, source) : undefined;
        const { obligations: equalValue, ...decision } = resultOf(admissions, behaviour, difference, occurrences);
        if (occurrences)
            occurrences.setResidual(
                decision,
                admissions.flatMap((entry) => occurrences.residual(entry)),
            );
        if (decision.answer?.decision === 'refused' && decision.answer.basis === 'evaluated') {
            const resolved = decision.answer;
            const result = {
                ...noCredit,
                answer: answer('notApplicable', 'not applicable because admission is refused', resolved.rule),
                ...(equalValue && { obligations: equalValue }),
            };
            if (observe && resolved.rule) {
                const match = applicable.find(({ rule }) => rule.reference.id === resolved.rule?.id);
                if (match)
                    observe({
                        rule: match.rule.reference.id,
                        clause: match.rule.reference.clause,
                        question: 'outcome',
                        binding: match.binding,
                        result,
                        scenario,
                    });
            }
            observeOpenOutcomes({ ...noCredit, openReason: result.answer.reading }, resolved.rule?.id);
            return { admission: decision, outcome: result };
        }
        if (difference || !scenario.both) {
            const result = {
                ...noCredit,
                ...(equalValue && { obligations: equalValue }),
                openReason: difference ?? 'The model does not establish a both-succeeded region for this path.',
            };
            observeOpenOutcomes(result);
            if (ask) {
                const deliveries = recordFailurePreviews(ask, deliveryCases(finding, path, scenario), scenario);
                ask.occurrences.setPreviews(finding.id, path.id, order, { deliveries });
            }
            return { admission: decision, outcome: result };
        }
        const reach = [...new Set(targets.flatMap(({ state }) => (state ? [state] : [])))];
        const outcomes = applicable.flatMap(({ rule }) => {
            const binding = bindingOf(rule, scenario, true);
            if (!binding || rule.clause.form === 'allow') return [];
            const statedTerms: Expr[] = [];
            const coverage: CoverageInputs | undefined = review && {};
            const result = outcome(rule, binding, scenario, source, targets, reach, statedTerms, coverage, ask);
            observeOutcome(rule, binding, result);
            review?.outcome.rules.push({ rule: rule.reference, result, coverage });
            return [{ rule, binding, result, statedTerms }];
        });
        const directAlternative = path.kind === 'direct' && path.initiator.id !== finding.paths[0].initiator.id && scenario.firstNode !== scenario.secondNode;
        const unresolvedChange = applicable.some(({ rule }, index) => rule.step?.k === 'ruleChange' && !!admissions[index]?.openReason);
        const dataQuestion = unresolvedChange || outcomes.some(({ result }) => result.relatedRules?.some(({ kind }) => kind === 'unknownTerm'));
        const state = reach.length === 1 ? reach[0] : undefined;
        const subject = scenario.typedAggregate(scenario.target.aggregate)?.label ?? scenario.target.aggregate.split('.').at(-1);
        const targetState = stateLabel(scenario, scenario.target, state);
        const dependsOnRejection = state !== undefined && scenario.dependsOnRejection(state);
        const forced =
            state !== undefined && !directAlternative && !dataQuestion
                ? answer('required', `behaviour: ${subject} is left only ${targetState}`, undefined, reach)
                : undefined;
        const result = resultOf(
            outcomes.map(({ result }) => result),
            forced,
            undefined,
            occurrences,
        );
        if (ask)
            ask.occurrences.setResidual(
                result,
                outcomes.flatMap(({ result }) => ask.occurrences.residual(result)),
            );
        const boundFor = (node: Instance) =>
            rules.flatMap((rule) => {
                const binding = bindingOf(rule, scenario, false, [node]);
                return binding ? [{ rule, binding }] : [];
            });
        const obligations = [
            ...(equalValue ? [equalValue] : []),
            ...(result.obligations ? [result.obligations] : []),
            ...outcomes.flatMap((entry) => (entry.result.answer ? [commitObligations(entry.statedTerms, entry, applicable, scenario, source, ask)] : [])),
            ...(dependsOnRejection
                ? [
                      skippedObligation(
                          'skippedEffect',
                          finding.edge.target,
                          scenario.target,
                          scenario.skipped.map(({ effect }) => effect),
                          scenario.losesState(state),
                          boundFor(scenario.target),
                          policies,
                          scenario,
                          source,
                          undefined,
                          ask && { ...ask, model, delivery: edgeIdentity(finding.edge), attempts: scenario.skipped, enteredState: state },
                      ),
                  ]
                : []),
            repeatedObligations(scenario, byEvent, rules, source, model, ask),
        ];
        const cases = deliveryCases(finding, path, scenario);
        for (const { command, node, edge, successes } of cases) {
            const candidates = boundFor(node);
            const records = (instance: Instance) => scenario.statesAt(scenario.region, instance);
            const originatingRules = new Set<string>();
            const refused = successes.filter((attempt) =>
                candidates.some(({ rule, binding }) => {
                    const refuses = [...binding].some(
                        ([alias, participant]) => participant.node === node && canRefuse(rule, binding, alias, attempt, scenario, source, records),
                    );
                    if (refuses && ask) originatingRules.add(rule.reference.id);
                    return refuses;
                }),
            );
            if (refused.length)
                obligations.push(
                    skippedObligation(
                        'lostReaction',
                        command,
                        node,
                        refused.map(({ effect }) => effect),
                        refused.some(({ before, after }) => before?.state !== after.state),
                        candidates,
                        policies,
                        scenario,
                        source,
                        edge.policy,
                        ask && { ...ask, model, delivery: edgeIdentity(edge), attempts: refused, originatingRules: [...originatingRules] },
                    ),
                );
        }
        const combined = unionObligations(obligations, occurrences);
        if (combined.length) result.obligations = combined;
        if (ask) {
            const outcomeOpen =
                !result.answer || ask.occurrences.obligations(result.obligations).some(({ obligation }) => obligation.closable && !obligation.dischargedBy);
            const admissionOpen = !decision.answer;
            const deliveryPreviews = recordFailurePreviews(ask, cases, scenario, dependsOnRejection ? state : undefined);
            const conditional = admissions.some(({ answer }) => answer?.decision === 'refusedWhen' || answer?.decision === 'refusedOnChange');
            const window = outcomeOpen || admissionOpen ? windowPreview(model, policies, finding, path, order, scenario, ask.context, conditional) : undefined;
            ask.occurrences.setPreviews(finding.id, path.id, order, { window, deliveries: deliveryPreviews });
        }
        return { admission: decision, outcome: result };
    }
    return {
        evaluate,
        externalReactions: () => (source && scenarios ? externalLostReactions(model, source, rules, policies, scenarios, occurrences) : []),
        unmatched: () => rules.filter(({ reference }) => !matched.has(reference.id)).map(({ reference }) => reference),
    };
}
