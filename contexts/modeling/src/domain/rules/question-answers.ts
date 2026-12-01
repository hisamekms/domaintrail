import { ruleClauseId } from '../ids.js';
import { elementOf, type DomainModel } from '../model.js';
import { lookup, statesOf, type Expr, type RuleClause, type RuleDecl, type SourceModel } from '../source-model.js';
import type { QuestionFinding, QuestionPath } from './question-paths.js';
import { GRID_LIMIT, gridTruth, type Position, type Truth } from './rule-grid.js';
import {
    equalLiteral,
    literal,
    questionScenarios,
    requirementsOf,
    type Literal,
    type QuestionOrder,
    type QuestionScenario,
    type RecordState,
    type Success,
} from './question-scenario.js';

type Instance = QuestionScenario['target'];
type Step = Extract<Expr, { k: 'ruleChange' | 'ruleState' }>;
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
    clause: Exclude<RuleClause, { form: 'allow' }>;
    reference: RuleReference;
    step?: Step;
}
export interface QuestionAnswer {
    source: 'rule' | 'behaviour';
    rule?: RuleReference;
    reading: string;
    decision: 'refused' | 'availability' | 'required' | 'notApplicable';
    assurance: 'stated, not tested';
    reach?: string[];
    witness?: 'no execution witness';
}

export interface QuestionResult {
    answer?: QuestionAnswer;
    openReason?: string;
    relatedRules?: RelatedQuestionRule[];
}

interface QuestionReview {
    rules: { rule: RuleReference; result?: QuestionResult }[];
    region?: string[];
    immediate?: string[];
}

function statesForReview(scenario: QuestionScenario, node: Instance, states: RecordState[]): string[] {
    return [...new Set(states.map(({ state, kind }) => stateLabel(scenario, node, state) + (kind ? ` (${kind})` : '')))].sort();
}

const terms = (expr: Expr): Expr[] => (expr.k === 'binary' && expr.op === 'and' ? [...terms(expr.left), ...terms(expr.right)] : [expr]);

function stateLabel(scenario: QuestionScenario, node: Instance, state: string | undefined) {
    const aggregate = scenario.typedAggregate(node.aggregate);
    return aggregate?.states.find(({ name }) => name === state)?.label ?? state ?? 'present';
}

function fieldOf(expr: Expr, frame: string) {
    return expr.k === 'member' && expr.receiver.k === 'name' && expr.receiver.name === frame ? expr.member : undefined;
}

function fixedField(expr: Expr, field: string, context: string, source: SourceModel, unqualified: boolean) {
    if (expr.k === 'not' && (fieldOf(expr.operand, 'before') === field || (unqualified && expr.operand.k === 'name' && expr.operand.name === field)))
        return false;
    if (fieldOf(expr, 'before') === field || (unqualified && expr.k === 'name' && expr.name === field)) return true;
    if (expr.k !== 'binary' || expr.op !== '==') return undefined;
    for (const [left, right] of [
        [expr.left, expr.right],
        [expr.right, expr.left],
    ]) {
        if (fieldOf(left, 'before') === field || (unqualified && left.k === 'name' && left.name === field)) return literal(right, context, source);
    }
    return undefined;
}

// The source spans and the written parentheses can differ in the two lambdas.
function predicateShape(expr: Expr) {
    return JSON.stringify(expr, (key, value: unknown) =>
        key === 'at' || key.endsWith('At') || key === 'text' || key === 'source' || key === 'stateMatches' ? undefined : value,
    );
}

function necessaryChange(source: SourceModel, node: Instance, attempt: Success, field: string): Truth {
    if (!attempt.before) return false;
    const change = attempt.effect.changes.find(({ name }) => name === field);
    if (!change) return false;
    const value = change.value;
    if (!value) return undefined;
    if (fieldOf(value, 'before') === field) return false;
    const aggregate = node.aggregate;
    const context = aggregate.slice(0, aggregate.lastIndexOf('.'));
    const requirements = requirementsOf(source, attempt.command, aggregate, attempt.before.kind).flatMap(({ expr }) => (expr ? terms(expr) : []));
    const fieldIsUnshadowed = !attempt.command.params.some(({ name }) => name === field);
    const assigned = literal(value, context, source);
    if (assigned !== undefined) {
        const decl = lookup(source, aggregate);
        const invariants = decl?.kind === 'aggregate' ? (statesOf(decl).find(({ name }) => name === attempt.before?.state)?.members ?? []) : [];
        const stateFacts = invariants.flatMap((item) => (item.kind === 'invariant' && item.expr ? terms(item.expr) : []));
        const known =
            attempt.before.facts.get(field) ??
            requirements.map((expr) => fixedField(expr, field, context, source, fieldIsUnshadowed)).find((v) => v !== undefined) ??
            stateFacts.map((expr) => fixedField(expr, field, context, source, true)).find((v) => v !== undefined);
        return known === undefined ? undefined : !equalLiteral(assigned, known);
    }
    if (value.k === 'list' && value.items.length === 2 && value.items[0].spread && fieldOf(value.items[0].value, 'before') === field && !value.items[1].spread)
        return true;
    if (
        value.k === 'binary' &&
        (value.op === '+' || value.op === '-') &&
        fieldOf(value.left, 'before') === field &&
        value.right.k === 'int' &&
        value.right.value !== 0
    )
        return true;
    if (value.k === 'listMethod' && fieldOf(value.collection, 'before') === field) {
        const predicate = value.body?.k === 'not' ? value.body.operand : undefined;
        if (
            value.method === 'filter' &&
            predicate &&
            requirements.some(
                (expr) =>
                    expr.k === 'quantifier' &&
                    expr.quantifier === 'any' &&
                    expr.param === value.param &&
                    (fieldOf(expr.collection, 'before') === field || (fieldIsUnshadowed && expr.collection.k === 'name' && expr.collection.name === field)) &&
                    predicateShape(expr.body) === predicateShape(predicate),
            )
        )
            return true;
        if (value.method === 'map' && value.body?.k === 'name' && value.body.name === value.param) return false;
    }
    return undefined;
}

type Binding = Map<string, { node?: Instance; aggregate: string; optional: boolean }>;

function bindingOf(rule: Rule, scenario: QuestionScenario, includeTarget: boolean): Binding | undefined {
    const { family, instances, firstNode, secondNode, target } = scenario;
    const root = rule.declaration.participants[0]?.aggregate.target;
    if (!family || root?.id !== family || !firstNode || !secondNode) return undefined;
    const required = new Set([firstNode, secondNode, ...(includeTarget ? [target] : [])]);
    const binding: Binding = new Map();
    for (const [index, p] of rule.declaration.participants.entries()) {
        const aggregate = p.aggregate.target?.id;
        if (!aggregate) return undefined;
        const key = index === 0 ? 'id' : p.join?.text;
        const candidates = instances.filter((node) => node.aggregate === aggregate && node.key === key);
        const relevant = candidates.filter((node) => required.has(node));
        if (relevant.length > 1) return undefined;
        const node = relevant[0] ?? (candidates.length === 1 ? candidates[0] : undefined);
        if (node) required.delete(node);
        binding.set(p.name, { aggregate, optional: p.optional, node });
    }
    return required.size ? undefined : binding;
}

type Row = Map<string, RecordState | undefined>;

function rowsOf(
    binding: Binding,
    records: (node: Instance) => RecordState[],
    scenario: QuestionScenario,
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

function truth(rule: Rule, source: SourceModel, row: Row, after?: { alias: string; state: RecordState; changed?: Truth }): { value: Truth; unknown: string } {
    const positions = new Map<string, Position>([...row].map(([alias, before]) => [alias, { before, after: alias === after?.alias ? after.state : before }]));
    const read = (expr: Expr) => (expr.k === 'name' && row.has(expr.name) ? expr.name : undefined);
    const scalar = (expr: Expr): Literal | undefined => {
        if (expr.k === 'member' && expr.receiver.k === 'name' && row.has(expr.receiver.name)) return row.get(expr.receiver.name)?.facts.get(expr.member);
        return literal(expr, rule.declaration.context, source);
    };
    let unknown: string | undefined;
    const evaluate = (expr: Expr): Truth => {
        const value = scalar(expr);
        if (typeof value === 'boolean') return value;
        if (expr === rule.step && expr.k === 'ruleChange' && after?.alias === expr.participant) {
            if (after.changed === undefined) unknown ??= expr.text;
            return after.changed;
        }
        if (expr.k === 'binary' && ['==', '!=', '<', '<=', '>', '>='].includes(expr.op)) {
            const left = scalar(expr.left);
            const right = scalar(expr.right);
            if (left !== undefined && right !== undefined) {
                if (expr.op === '==' || expr.op === '!=') return equalLiteral(left, right) === (expr.op === '==');
                if (typeof left === 'number' && typeof right === 'number') {
                    if (expr.op === '<') return left < right;
                    if (expr.op === '<=') return left <= right;
                    if (expr.op === '>') return left > right;
                    return left >= right;
                }
            }
        }
        const result = gridTruth(expr, positions, evaluate, read);
        if (result === undefined) unknown ??= expr.text;
        return result;
    };
    return { value: evaluate(rule.clause.body), unknown: unknown ?? rule.clause.body.text };
}

function answer(decision: QuestionAnswer['decision'], reading: string, rule?: RuleReference, reach?: string[]): QuestionAnswer {
    return {
        decision,
        reading,
        source: rule ? 'rule' : 'behaviour',
        ...(rule && { rule }),
        assurance: 'stated, not tested',
        ...(reach && { reach, witness: 'no execution witness' }),
    };
}

function relatedRule(rule: Rule, kind: RelatedQuestionRule['kind'], detail: string, term?: string): RelatedQuestionRule {
    return { ...rule.reference, kind, detail, ...(term !== undefined && { term }) };
}

function admission(rule: Rule, binding: Binding, scenario: QuestionScenario, source: SourceModel): QuestionResult {
    const { secondNode, firstNode, second, attempts, lasting, statesAt } = scenario;
    if (!secondNode || !second || rule.clause.form !== 'never') return {};
    const aliases = [...binding].filter(([, { node }]) => node === secondNode).map(([name]) => name);
    const step = rule.step;
    if (!aliases.length || (step && !aliases.includes(step.participant))) return {};
    const rows = rowsOf(binding, (node) => statesAt(lasting, node), scenario, secondNode);
    const limit = () => ({ relatedRules: [relatedRule(rule, 'evaluationLimit', 'scenario exceeds the static evaluation limit')] });
    if (!rows) return limit();
    // For a cross-instance attempt, the first command's reactions may already
    // have disabled the second. The rule can still exclude its declared success.
    const candidates = step || attempts.length || firstNode === secondNode ? attempts : scenario.successes(second, scenario.allStates(secondNode));
    if (step?.k === 'ruleChange' && candidates.length && candidates.every(({ effect }) => !effect.changes.some(({ name }) => name === step.field))) {
        return { relatedRules: [relatedRule(rule, 'noProjection', `${second.command} does not write ${step.field}`)] };
    }
    if (rows.length * candidates.length > GRID_LIMIT) return limit();
    const test = (attempt: Success, row: Row, changed?: Truth) => {
        for (const alias of aliases) row.set(alias, step ? attempt.before : attempt.after);
        return truth(
            rule,
            source,
            row,
            step
                ? {
                      alias: step.participant,
                      state: attempt.after,
                      ...(step.k === 'ruleChange' && { changed: changed ?? necessaryChange(source, secondNode, attempt, step.field) }),
                  }
                : undefined,
        );
    };
    const results = candidates.flatMap((attempt) => rows.map((row) => test(attempt, row)));
    const root = rule.declaration.participants[0]?.name;
    const missingBinding = [...binding].some(([name, participant]) => name !== root && !participant.node && !participant.optional);
    if (!missingBinding && results.length && results.every(({ value }) => value === true))
        return { answer: answer('refused', rule.reference.reading, rule.reference) };
    const conditional = results.find(({ value }) => value === true);
    const unknown = results.find(({ value }) => value === undefined);
    const coveredChange =
        step?.k === 'ruleChange' &&
        candidates.some(
            (attempt) => attempt.effect.changes.some(({ name }) => name === step.field) && rows.some((row) => test(attempt, row, true).value === true),
        );
    const now = scenario.immediate;
    const immediateRows = rowsOf(binding, (node) => statesAt(now, node), scenario, secondNode);
    const immediateAttempts = scenario.successes(second, statesAt(now, secondNode));
    const immediate =
        immediateRows?.length &&
        immediateAttempts.length &&
        immediateRows.length * immediateAttempts.length <= GRID_LIMIT &&
        immediateAttempts.every((attempt) => immediateRows.every((row) => test(attempt, row).value === true));
    const part =
        coveredChange && !conditional
            ? 'a success that leaves the value equal is not excluded'
            : conditional
              ? missingBinding
                  ? 'covers only bindings where the additional participant exists'
                  : 'covers only some lasting states or success outcomes'
              : immediate
                ? 'covers the immediate attempt; later commits can change the result'
                : undefined;
    const openReason = part ? `${rule.reference.reading} (rule ${rule.reference.id}); ${part}.` : undefined;
    const related = [
        ...(part ? [relatedRule(rule, 'partial', part, step?.text)] : []),
        ...(unknown && (!part || unknown.unknown !== step?.text)
            ? [relatedRule(rule, 'unknownTerm', `not evaluated statically: ${unknown.unknown}`, unknown.unknown)]
            : []),
    ];
    return {
        ...(openReason && { openReason }),
        ...(related.length && { relatedRules: related }),
    };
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

function outcome(rule: Rule, binding: Binding, scenario: QuestionScenario, source: SourceModel, targets: RecordState[], reach: string[]): QuestionResult {
    const { target, region, statesAt } = scenario;
    const targetAliases = [...binding].filter(([, { node }]) => node === target).map(([name]) => name);
    if (!targetAliases.length || rule.step) return {};
    const related = (kind: RelatedQuestionRule['kind'], detail: string, term?: string) => ({ relatedRules: [relatedRule(rule, kind, detail, term)] });
    const root = rule.declaration.participants[0]?.name;
    const requiredSiblings = [...binding].filter(([alias, { node, optional }]) => alias !== root && !node && !optional).map(([alias]) => alias);
    const rows = rowsOf(binding, (node) => statesAt(region, node), scenario, target, requiredSiblings);
    if (!rows || rows.length * targets.length > GRID_LIMIT) return related('evaluationLimit', 'scenario exceeds the static evaluation limit');
    const projected = rows.map((row) => {
        if (requiredSiblings.some((alias) => !row.get(alias))) return { allowed: reach, row };
        const allowed = new Set<string>();
        for (const state of targets) {
            const result = truth(rule, source, new Map([...row, ...targetAliases.map((alias) => [alias, state] as const)]));
            if (result.value === undefined) return { unknown: result.unknown };
            if (result.value === (rule.clause.form === 'settled') && state.state) allowed.add(state.state);
        }
        return { allowed: reach.filter((state) => allowed.has(state)), row };
    });
    const unknown = projected.find((entry) => entry.unknown !== undefined)?.unknown;
    if (unknown !== undefined) return related('unknownTerm', `not evaluated statically: ${unknown}`, unknown);
    const known = projected.flatMap(({ allowed, row }) => (allowed?.length && row ? [{ allowed, row }] : []));
    if (!known.length) {
        if (reach.length === 1 && projected.length) return related('contradiction', 'contradicts behaviour in every reachable case');
        return related('noProjection', 'no compatible target state in the both-succeeded region');
    }
    const siblingsExcluded = known.length < projected.length ? related('siblingExclusion', 'rules out some combinations of sibling states in this region') : {};
    const missingParticipant = 'covers only bindings where the additional participant exists';
    if (reach.length === 1) {
        if (known.length < projected.length) return siblingsExcluded;
        return requiredSiblings.length ? related('partial', missingParticipant) : related('restatement', 'restates behaviour');
    }
    const property = rule.clause.form === 'settled' ? 'must be' : 'must always be';
    const subject = scenario.typedAggregate(target.aggregate)?.label ?? target.aggregate;
    const describe = (states: string[]) =>
        `${rule.clause.form === 'settled' ? 'the settled ' : ''}${subject} ${property} ${states.map((state) => stateLabel(scenario, target, state)).join(' or ')}`;
    const unique = new Set(known.map(({ allowed }) => JSON.stringify(allowed)));
    const narrowed = known.every(({ allowed }) => allowed.length < reach.length);
    if (unique.size === 1)
        return narrowed
            ? { answer: answer('required', `if both succeed, ${describe(known[0].allowed)}`, rule.reference, reach), ...siblingsExcluded }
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
    return narrowed && readings.every(({ allowed }) => allowed.size < reach.length)
        ? { answer: answer('required', reading, rule.reference, reach), ...siblingsExcluded }
        : {
              openReason: reading,
              ...related('partial', requiredSiblings.length ? missingParticipant : 'covers only some outcome cases'),
          };
}

function resultOf(results: QuestionResult[], fallback?: QuestionAnswer, openReason?: string): QuestionResult {
    const selected = fallback ?? results.find((entry) => entry.answer)?.answer;
    const partial = [...new Set(results.flatMap((entry) => (entry.openReason ? [entry.openReason] : [])))];
    const related = results.flatMap(({ relatedRules }) => relatedRules ?? []);
    return {
        ...(selected ? { answer: selected } : partial.length || openReason ? { openReason: partial.join('\n') || openReason } : {}),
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

export function questionAnswers(model: DomainModel, source: SourceModel | undefined, invalidRules: ReadonlySet<string> = new Set()) {
    const rules = (source?.elements ?? []).flatMap((declaration): Rule[] => {
        if (declaration.kind !== 'rule' || invalidRules.has(declaration.id)) return [];
        const element = elementOf(model, declaration.id);
        if (element?.kind !== 'rule') return [];
        return declaration.clauses.flatMap((clause, index) => {
            if (clause.form === 'allow') return [];
            const step = terms(clause.body).find((expr): expr is Step => expr.k === 'ruleChange' || (expr.k === 'ruleState' && expr.operator === 'becomes'));
            const reference = {
                id: element.id,
                clause: ruleClauseId(element.id, clause.form),
                label: element.label ?? element.name,
                reading: element.rule.clauses[index]!.reading,
            };
            return [{ declaration, clause, reference, step }];
        });
    });
    const matched = new Set<string>();
    const scenarios = source && questionScenarios(model, source);
    function evaluate(
        finding: QuestionFinding,
        path: QuestionPath,
        order: QuestionOrder,
        { review, observe }: { review?: Record<'admission' | 'outcome', QuestionReview>; observe?: (match: RuleMatch) => void } = {},
    ): { admission: QuestionResult; outcome: QuestionResult } {
        if (review) review.outcome.region = [];
        if (path.unresolvedReason && !observe) {
            const result = { openReason: path.unresolvedReason };
            return { admission: result, outcome: result };
        }
        if (!source || !scenarios) return { admission: {}, outcome: {} };
        if (path.targetRelation.kind === 'unknown') {
            const reason = `The model cannot identify which ${finding.edge.target.aggregate.split('.').at(-1)} instance ${finding.edge.event.split('.').at(-1)} concerns for this order of actions.`;
            return { admission: { openReason: reason }, outcome: { openReason: reason } };
        }
        const scenario = scenarios(finding, path, order);
        const targets = scenario.both && path.targetRelation.kind === 'sameInstance' ? (scenario.region.get(scenario.target) ?? []) : [];
        if (review) review.outcome.region = statesForReview(scenario, scenario.target, targets);
        const applicable = rules.flatMap((rule) => {
            const binding = bindingOf(rule, scenario, false);
            if (!binding) return [];
            matched.add(rule.reference.id);
            return [{ rule, binding }];
        });
        const admissions = scenario.feasible ? applicable.map(({ rule, binding }) => admission(rule, binding, scenario, source)) : [];
        if (review) {
            review.admission.rules = applicable.map(({ rule }, index) => ({ rule: rule.reference, result: admissions[index] }));
            if (scenario.feasible && scenario.secondNode) {
                review.admission.immediate = statesForReview(scenario, scenario.secondNode, scenario.statesAt(scenario.immediate, scenario.secondNode));
                review.admission.region = statesForReview(scenario, scenario.secondNode, scenario.statesAt(scenario.lasting, scenario.secondNode));
            }
        }
        if (observe) {
            applicable.forEach(({ rule, binding }, index) => {
                if (rule.clause.form === 'never' && (!rule.step || binding.get(rule.step.participant)?.node === scenario.secondNode)) {
                    const result = admissions[index] ?? { openReason: `The model does not establish a successful first action for this path.` };
                    observe({ rule: rule.reference.id, clause: rule.reference.clause, question: 'admission', binding, result, scenario });
                }
            });
        }
        const observeOutcome = (rule: Rule, binding: Binding, result: QuestionResult) => {
            if (!observe || rule.step) return;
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
        const refusal = admissions.find((item) => item.answer)?.answer;
        const difference =
            path.targetRelation.kind === 'possiblyDifferent'
                ? `These may be different ${finding.edge.target.aggregate.split('.').at(-1)} instances of the same ${path.targetRelation.root.split('.').at(-1)}.`
                : undefined;
        const behaviour = !refusal && !admissions.some(({ openReason }) => openReason) ? availability(scenario, source) : undefined;
        const decision = resultOf(admissions, behaviour, difference);
        if (decision.answer?.decision === 'refused') {
            const resolved = decision.answer;
            const result = { answer: answer('notApplicable', 'not applicable because admission is refused', resolved.rule) };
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
            observeOpenOutcomes({ openReason: result.answer.reading }, resolved.rule?.id);
            return { admission: decision, outcome: result };
        }
        if (difference || !scenario.both) {
            const result = { openReason: difference ?? 'The model does not establish a both-succeeded region for this path.' };
            observeOpenOutcomes(result);
            return { admission: decision, outcome: result };
        }
        const reach = [...new Set(targets.flatMap(({ state }) => (state ? [state] : [])))];
        const outcomes = applicable.flatMap(({ rule }) => {
            const binding = bindingOf(rule, scenario, true);
            if (!binding) return [];
            const result = outcome(rule, binding, scenario, source, targets, reach);
            observeOutcome(rule, binding, result);
            review?.outcome.rules.push({ rule: rule.reference, result });
            return [result];
        });
        const directAlternative = path.kind === 'direct' && path.initiator.id !== finding.paths[0].initiator.id && scenario.firstNode !== scenario.secondNode;
        const unresolvedChange = applicable.some(({ rule }, index) => rule.step?.k === 'ruleChange' && !!admissions[index]?.openReason);
        const dataQuestion = unresolvedChange || outcomes.some(({ relatedRules }) => relatedRules?.some(({ kind }) => kind === 'unknownTerm'));
        const state = reach.length === 1 ? reach[0] : undefined;
        const subject = scenario.typedAggregate(scenario.target.aggregate)?.label ?? scenario.target.aggregate.split('.').at(-1);
        const targetState = stateLabel(scenario, scenario.target, state);
        const dependsOnRejection = state !== undefined && scenario.dependsOnRejection(state);
        const reaction = scenario.typedAggregate(scenario.target.aggregate)?.commands.find(({ name }) => name === finding.edge.target.command);
        const openReason = dependsOnRejection
            ? `Behaviour leaves ${subject} only in ${targetState} because ${reaction?.label ?? finding.edge.target.command} does not run — is that intended?`
            : undefined;
        const forced =
            state !== undefined && !dependsOnRejection && !directAlternative && !dataQuestion
                ? answer('required', `behaviour: ${subject} is left only ${targetState}`, undefined, reach)
                : undefined;
        if (openReason) outcomes.unshift({ openReason });
        return { admission: decision, outcome: resultOf(outcomes, forced) };
    }
    return { evaluate, unmatched: () => rules.filter(({ reference }) => !matched.has(reference.id)).map(({ reference }) => reference) };
}
