import type { RuleSink } from '../diagnostics.js';
import {
    commandsOf,
    commonFields,
    fieldsOf,
    includedFields,
    invariantsOf,
    kindFields,
    kindsOf,
    statesOf,
    type AggregateDecl,
    type CommandDecl,
    type Declared,
    type Expr,
    type FieldDecl,
    type FunctionDecl,
    type InvariantDecl,
    type KindDecl,
    type OutcomeDecl,
    type RequirementDecl,
    type Site,
    type SourceModel,
    type StateDecl,
} from '../source-model.js';
import { cardinality } from '../types.js';
import { contradiction, minimize, ProofBudget, withinBudget, type Condition } from './condition-proof.js';
import { commandWitness, type WitnessInput } from './command-witness.js';
import { sameField } from './completeness.js';
import { brief, ExpressionProof, holds, type Bindings, type Value } from './expression-proof.js';
import type { ExpressionFact } from './expressions.js';

type DecisionRule = 'M064' | 'M067' | 'M068' | 'M069';
type Test = { expr: Expr; condition: Condition; name: string };
type Invariant = { declaration: InvariantDecl; owner: AggregateDecl | KindDecl | StateDecl };
type Result = { outcome?: OutcomeDecl; target?: StateDecl };
type Source = { state?: StateDecl; kind?: KindDecl; requirements: RequirementDecl[]; results: Result[] };
type SourceScope = { states: boolean; kinds: boolean };
type RedundantRule = RequirementDecl | OutcomeDecl;
type Report = (code: DecisionRule, at: Site, subject: string, reason: string, redundantRule?: RedundantRule) => void;

interface EarlierFindings {
    invalidSite: (site: Site) => boolean;
    empty: (aggregate: AggregateDecl, kind?: KindDecl, state?: StateDecl) => boolean;
    constant: (expr: Expr, value: boolean) => boolean;
}

interface Finding {
    code: DecisionRule;
    at: Site;
    subject: string;
    reason: string;
    source: Source;
    redundantRule?: RedundantRule;
}

interface ResultFinding {
    code: 'M065' | 'M066';
    at: Site;
    rule: Test;
    assignments: readonly string[];
    reason: string;
    source: Source;
    result: Result;
}

interface CommandSource {
    command: CommandDecl;
    source: Source;
}

interface StateCommands {
    incoming: { producer: CommandSource; result: Result }[];
    outgoing: CommandSource[];
}

function commandSources(agg: AggregateDecl, command: CommandDecl): Source[] {
    const kinds = kindsOf(agg);
    const stateful = statesOf(agg).length > 0;
    return (kinds.length ? kinds : [undefined]).flatMap((kind) => {
        if (command.ofKind && command.ofKind !== kind?.name) return [];
        const on = kind?.cases.find((c) => c.command.text === command.name);
        const requirements = [...command.requirements, ...(on?.requirements ?? [])];
        const byState = new Map<StateDecl | undefined, Result[]>();
        const add = (state: StateDecl | undefined, result: Result) => {
            const results = byState.get(state) ?? [];
            if (!results.some((r) => r.outcome === result.outcome && r.target === result.target)) results.push(result);
            byState.set(state, results);
        };
        const named = [...command.outcomes, ...(on?.outcomes ?? [])];
        if (named.length) {
            for (const outcome of named) {
                const target = outcome.to.target;
                if (!target) continue;
                if (command.factory) add(undefined, { outcome, target });
                else for (const { target: state } of outcome.from) if (state) add(state, { outcome, target });
            }
        } else {
            for (const transition of command.transitions) {
                for (const { target } of transition.to) {
                    if (!target) continue;
                    if (command.factory) add(undefined, { target });
                    else for (const { target: state } of transition.from) if (state) add(state, { target });
                }
            }
            if (!stateful && !command.transitions.length) add(undefined, {});
        }
        return [...byState].map(([state, results]) => ({ state, kind, requirements, results }));
    });
}

function invariants(agg: AggregateDecl, kind?: KindDecl, state?: StateDecl): Invariant[] {
    return [agg, kind, state].flatMap((owner) => (owner ? invariantsOf(owner.members).map((declaration) => ({ owner, declaration })) : []));
}

function invariantName({ declaration, owner }: Invariant): string {
    const from = owner.kind === 'aggregate' ? '' : ` of ${owner.kind} '${owner.name}'`;
    return `invariant '${declaration.name}'${from}`;
}

function commandInputs(command: CommandDecl, { state, kind }: Source, fields: readonly FieldDecl[], proof: ExpressionProof) {
    const params = new Map<string, Value>();
    const beforeFields = new Map<string, { field: FieldDecl; value: Value }>();
    const input: WitnessInput[] = [];
    for (const param of command.params) {
        const slot = proof.commandInput(param);
        proof.bindMember(params, param, slot.value);
        input.push({ label: param.name, ...slot });
    }
    const decision = new Map(params);
    const invariantBindings = new Map<string, Value>();
    if (!command.factory) {
        for (const field of [...fields, ...fieldsOf(state?.members ?? [])]) {
            const slot = proof.commandInput(field);
            const { value } = slot;
            beforeFields.set(field.name, { field, value });
            proof.bindMember(decision, field, value);
            proof.bindMember(invariantBindings, field, value);
            input.push({ label: `before.${field.name}`, ...slot });
        }
        const before = proof.commandFrame(new Map([...beforeFields].map(([name, { value }]) => [name, value])), state, kind);
        decision.set('this', before);
        invariantBindings.set('this', before);
        params.set('before', before);
    }
    return { params, beforeFields, input, decision, invariantBindings };
}

function sourceLabel({ state, kind }: Source, scope?: SourceScope): string {
    return [kind && (scope?.kinds ?? true) && `kind '${kind.name}'`, state && (scope?.states ?? true) && `source state '${state.name}'`]
        .filter(Boolean)
        .join(' and ');
}

function covers(source: Source, rule: RedundantRule): boolean {
    return 'from' in rule ? source.results.some(({ outcome }) => outcome === rule) : source.requirements.includes(rule);
}

function resultScope(findings: readonly ResultFinding[]): string {
    const results = new Map<Source, Set<StateDecl | undefined>>();
    for (const { source, result } of findings) {
        const targets = results.get(source) ?? new Set();
        targets.add(result.target);
        results.set(source, targets);
    }
    const labels: string[] = [];
    for (const [source, targets] of results) {
        const label = sourceLabel(source);
        const allTargets = new Set(source.results.map(({ target }) => target));
        const targetNames = targets.size < allTargets.size ? [...targets].flatMap((target) => (target ? [`'${target.name}'`] : [])) : [];
        if (targetNames.length) labels.push([label, `target state ${targetNames.join(' or ')}`].filter(Boolean).join(' and '));
        else if (label) labels.push(label);
    }
    return labels.length ? ` in ${labels.join(' or ')}` : '';
}

function reportResultFindings(command: CommandDecl, sources: readonly Source[], findings: readonly ResultFinding[], rules: RuleSink): void {
    const groups = new Map<string, ResultFinding[]>();
    for (const finding of findings) {
        const { code, rule, assignments } = finding;
        const { file, start } = rule.expr.at;
        const identity = code === 'M066' ? rule.expr.text : [file, start];
        const key = JSON.stringify([code, identity, assignments]);
        const group = groups.get(key) ?? [];
        group.push(finding);
        groups.set(key, group);
    }
    const combinations = sources.reduce((count, { results }) => count + results.length, 0);
    for (const group of groups.values()) {
        const { code, at, rule } = group[0]!;
        const outcomes = [...new Set(group.flatMap(({ result }) => (result.outcome ? [`'${result.outcome.name}'`] : [])))];
        const result = outcomes.length
            ? `${outcomes.length === 1 ? 'an outcome' : 'outcomes'} ${outcomes.join(' and ')}`
            : group.length === 1
              ? 'a result'
              : 'results';
        const byReason = new Map<string, ResultFinding[]>();
        for (const finding of group) {
            const matching = byReason.get(finding.reason) ?? [];
            matching.push(finding);
            byReason.set(finding.reason, matching);
        }
        const whole = group.length === combinations;
        const details = [...byReason].map(([reason, matching]) => (whole ? '' : resultScope(matching)) + reason).filter(Boolean);
        rules.error(code, `Command '${command.name}' has ${result} that can never satisfy ${rule.name}${details.join(' or')}.`, at);
    }
}

const asRule = (name: string, expr: Expr): string => `${name} (${brief(expr)})`;
const explain = (reasons: readonly string[], prefix: string) => (reasons.length ? ` ${prefix} ${reasons.join(' and ')}` : '');

function reasonFor(premises: readonly Condition[], test: Condition, refutation: readonly string[], budget = new ProofBudget()): string[] {
    const reported = new Set(refutation);
    const cited = premises.filter(({ reason }) => reason !== undefined && reported.has(reason));
    const necessary = withinBudget(() =>
        minimize([test], cited.length < premises.length && contradiction([...cited, test], budget) ? cited : premises, budget),
    );
    return [...new Set(necessary?.flatMap(({ reason }) => reason ?? []) ?? cited.flatMap(({ reason }) => reason ?? []))];
}

interface Selector {
    name: string;
    test?: Test;
    condition?: Condition;
    dead: boolean;
}

function checkChoiceWitnesses(
    selectors: readonly Selector[],
    input: readonly WitnessInput[],
    premises: readonly Condition[],
    proof: ExpressionProof,
    commandAt: Site,
    exampleText: (values: readonly string[]) => string,
    report: Report,
): void {
    const context = proof.withAssumptions(premises);
    withinBudget(() => {
        const overlapBudget = new ProofBudget();
        const witnessBudget = new ProofBudget();
        const covered = new Set<string>();
        for (const [i, left] of selectors.entries()) {
            if (!left.condition || left.dead) continue;
            for (let j = i + 1; j < selectors.length; j++) {
                overlapBudget.spend();
                const right = selectors[j]!;
                if (!right.condition || right.dead || covered.has(`${i}:${j}`)) continue;
                const path = [...context, left.condition, right.condition];
                if (contradiction(path, overlapBudget)) continue;
                const example = commandWitness(input, path, witnessBudget);
                if (!example) continue;
                const selected = [i, j];
                withinBudget(() => {
                    for (const [index, { condition }] of selectors.entries()) {
                        overlapBudget.spend();
                        if (index !== i && index !== j && condition && example.passes(condition)) selected.push(index);
                    }
                });
                selected.sort((a, b) => a - b);
                const texts = selected.flatMap((index) => selectors[index]!.test?.name ?? []);
                const used = selected.flatMap((index) => selectors[index]!.condition ?? []);
                const names = selected.map((index) => `'${selectors[index]!.name}'`);
                const selection = names.length === 2 ? `both ${names.join(' and ')}` : names.join(', ');
                report(
                    'M068',
                    right.test?.expr.at ?? left.test?.expr.at ?? commandAt,
                    `has overlapping outcomes ${names.join(' and ')}`,
                    `. ${exampleText(example.describe([...premises, ...used]))} selects ${selection}${explain(texts, 'under')}`,
                );
                for (const [offset, index] of selected.entries()) {
                    for (let k = offset + 1; k < selected.length; k++) {
                        overlapBudget.spend();
                        covered.add(`${index}:${selected[k]}`);
                    }
                }
            }
        }
    });

    // Check choice boundaries here. The per-selector proofs handle selectors that never hold.
    if (selectors.every(({ dead }) => dead)) return;
    const none = [...premises];
    for (const { condition } of selectors) {
        if (!condition) return;
        none.push({ ...condition, holds: false });
    }
    withinBudget(() => {
        const path = proof.withAssumptions(none);
        if (contradiction(path, new ProofBudget())) return;
        const example = commandWitness(input, path);
        if (!example) return;
        const texts = selectors.flatMap(({ test }) => test?.name ?? []);
        report('M069', commandAt, 'has a gap in its outcomes', `. ${exampleText(example.describe(none))} selects no outcome${explain(texts, 'under')}`);
    });
}

function checkSource(
    agg: AggregateDecl,
    command: CommandDecl,
    source: Source,
    scope: SourceScope,
    fields: readonly FieldDecl[],
    proof: ExpressionProof,
    earlier: EarlierFindings,
    findings: Finding[],
    resultFindings: ResultFinding[],
): void {
    const { kind, state, requirements, results } = source;
    if (earlier.empty(agg, kind, state) && !command.factory) return;
    const beforeInvariants = command.factory ? [] : invariants(agg, kind, state);
    if (beforeInvariants.some(({ declaration }) => earlier.invalidSite(declaration.at))) return;
    const afterInvariants = results.map(({ target }) => invariants(agg, kind, target));
    if (
        !requirements.some(({ expr }) => expr) &&
        !results.some(({ outcome, target }, i) => {
            const contract = outcome ?? command;
            return (
                outcome?.select?.expr || contract.ensures || (afterInvariants[i]!.length && (command.factory || target !== state || contract.changes.length))
            );
        })
    )
        return;

    const { params, beforeFields, input, decision, invariantBindings } = commandInputs(command, source, fields, proof);
    const test = (expr: Expr, env: Bindings, name: string): Test => ({
        expr,
        name,
        condition: holds(proof.truth(proof.lower(expr, env).value, name, new ProofBudget()), true, name),
    });
    const invariantTests = (rules: readonly Invariant[], env: Bindings) =>
        rules.flatMap((rule) => {
            const expr = rule.declaration.expr;
            return expr ? [test(expr, env, asRule(invariantName(rule), expr))] : [];
        });
    const premises = invariantTests(beforeInvariants, invariantBindings).map(({ condition }) => condition);
    let open = beforeInvariants.some(({ declaration }) => !declaration.expr);
    const refute = (path: readonly Condition[], condition?: Condition) =>
        withinBudget(() => proof.refute(condition ? [...path, condition] : path, new ProofBudget()));
    const premisesSurvive = () => withinBudget(() => proof.refute(premises, new ProofBudget()) === undefined);
    const report: Report = (code, at, subject, reason, redundantRule) => {
        findings.push({ code, at, subject, reason, source, redundantRule });
    };
    const cite = (path: readonly Condition[], condition: Condition, reasons: readonly string[]) => reasonFor(proof.withAssumptions(path), condition, reasons);
    const exampleText = (values: readonly string[]) =>
        [...values, state && scope.states && `before.state = '${state.name}'`, kind && scope.kinds && !command.factory && `before.kind = '${kind.name}'`]
            .filter(Boolean)
            .join(', ') || 'The empty input';

    for (const requirement of requirements) {
        const { expr, name, exprAt } = requirement;
        if (!expr) {
            open = true;
            continue;
        }
        const written = asRule(`requirement '${name}'`, expr);
        const { condition } = test(expr, decision, written);
        const conflict = refute(premises, condition);
        if (conflict) {
            if (!earlier.constant(expr, false) && !refute(premises)) {
                const why = cite(premises, condition, conflict);
                const rejected = { ...condition, holds: false };
                const path = [...premises, rejected];
                const example =
                    open || proof.hasOpaqueOperations ? undefined : withinBudget(() => commandWitness(input, proof.withAssumptions(path))?.describe(path));
                const witness = example ? `. ${exampleText(example)} reaches '${name}' and is refused` : '';
                report('M064', exprAt, `always refuses at ${written}`, explain(why, 'because it conflicts with') + witness);
            }
            return;
        }
        const rejected = { ...condition, holds: false };
        const redundant = expr.k !== 'bool' && refute(premises, rejected);
        if (redundant && !earlier.constant(expr, true) && premisesSurvive()) {
            report('M067', exprAt, `never refuses at ${written}`, explain(cite(premises, rejected, redundant), 'because it is ensured by'), requirement);
        }
        premises.push(condition);
    }

    const choices = results.map(({ outcome }) => {
        const expr = outcome?.select?.expr;
        return expr && test(expr, decision, asRule(`select of '${outcome.name}'`, expr));
    });
    const dead = choices.map((choice, i) => {
        const result = results[i]!;
        if (!choice || !result.outcome) return false;
        const reasons = refute(premises, choice.condition);
        if (!reasons) return false;
        if (!earlier.constant(choice.expr, false) && premisesSurvive()) {
            report(
                'M067',
                choice.expr.at,
                `can never select outcome '${result.outcome.name}' with ${choice.name}`,
                explain(cite(premises, choice.condition, reasons), 'because it conflicts with'),
                result.outcome,
            );
        }
        return true;
    });

    if (!open && !proof.hasOpaqueOperations && choices.some(Boolean)) {
        const selectors = results.flatMap(({ outcome }, i): Selector[] =>
            outcome
                ? [{ name: outcome.name, test: choices[i], condition: choices[i]?.condition ?? (outcome.select ? undefined : holds(true)), dead: dead[i]! }]
                : [],
        );
        checkChoiceWitnesses(selectors, input, premises, proof, command.nameAt, exampleText, report);
    }

    for (const [i, result] of results.entries()) {
        const { target, outcome } = result;
        if (dead[i] || earlier.empty(agg, kind, target) || afterInvariants[i]!.some(({ declaration }) => earlier.invalidSite(declaration.at))) continue;
        const contract = outcome ?? command;
        const checkInvariants = command.factory || target !== state || contract.changes.length > 0;
        const targetInvariants = checkInvariants ? afterInvariants[i]! : [];
        if (!targetInvariants.some(({ declaration }) => declaration.expr) && !contract.ensures) continue;
        // The generated constructor checks that only the returned outcome selects before its postconditions run.
        const path = [...premises];
        for (const [index, choice] of choices.entries()) {
            if (choice && index !== i) path.push({ ...choice.condition, holds: false, reason: `${choice.name} being false` });
        }
        const selected = choices[i];
        if (selected) path.push(selected.condition);
        const changes = new Map(contract.changes.map((change) => [change.name, change]));
        const transfers = new Map<FieldDecl, { value: Value; reason: string; assignment?: string }>();
        const targetFields = [...fields, ...fieldsOf(target?.members ?? [])];
        for (const field of targetFields) {
            const change = changes.get(field.name);
            const before = beforeFields.get(field.name);
            if (change?.value) {
                const assignment = `${field.name} = ${change.value.text}`;
                transfers.set(field, {
                    value: proof.lower(change.value, params).value,
                    reason: `changes ${brief({ text: assignment })}`,
                    assignment,
                });
            } else if (!change && before && sameField(field, before.field)) {
                transfers.set(field, { value: before.value, reason: `'${field.name}' staying unchanged` });
            }
        }

        const lowerResult = (active: ReadonlySet<FieldDecl>): Test[] => {
            const afterFields = new Map<string, Value>();
            const bindings = new Map<string, Value>();
            for (const field of targetFields) {
                const value = (active.has(field) && transfers.get(field)?.value) || proof.unsetField(field);
                afterFields.set(field.name, value);
                proof.bindMember(bindings, field, value);
            }
            const after = proof.commandFrame(afterFields, target, kind);
            bindings.set('this', after);
            const tests = invariantTests(targetInvariants, bindings);
            const ensures = contract.ensures;
            if (ensures) tests.push(test(ensures, new Map([...params, ['after', after]]), `ensures ${brief(ensures)}`));
            return tests;
        };
        const allTransfers = new Set(transfers.keys());
        const tests = lowerResult(allTransfers);
        const preceding: number[] = [];
        for (const [index, current] of tests.entries()) {
            const context = [...path, ...preceding.map((prior) => tests[prior]!.condition)];
            const conflict = refute(context, current.condition);
            if (!conflict) {
                preceding.push(index);
                continue;
            }
            // A broken rule cannot be a premise for a later one. A later rule can have its own contradiction.
            if (refute(path)) break;
            if (earlier.constant(current.expr, false)) continue;
            const active = new Set(allTransfers);
            const explaining = new ProofBudget();
            let support = cite(context, current.condition, conflict);
            withinBudget(() => {
                for (const field of active) {
                    explaining.spend(targetFields.length + index + 1);
                    const reduced = new Set([...active].filter((member) => member !== field));
                    const trial = lowerResult(reduced);
                    const previous = [...path, ...preceding.map((prior) => trial[prior]!.condition)];
                    const condition = trial[index]!.condition;
                    const reasons = proof.refute([...previous, condition], explaining);
                    if (!reasons) continue;
                    active.delete(field);
                    support = reasonFor(proof.withAssumptions(previous), condition, reasons, explaining);
                }
            });
            const reasons = [...active].map((field) => transfers.get(field)!.reason).concat(support);
            const assignments = [...active].flatMap((field) => transfers.get(field)!.assignment ?? []).sort();
            const ensures = current.expr === contract.ensures;
            resultFindings.push({
                code: ensures ? 'M066' : 'M065',
                at: ensures ? current.expr.at : (outcome?.nameAt ?? command.nameAt),
                rule: current,
                assignments,
                reason: explain(reasons, 'because it conflicts with'),
                source,
                result,
            });
        }
    }
}

function stuckValue(
    aggregate: AggregateDecl,
    kind: KindDecl | undefined,
    target: StateDecl,
    fields: readonly FieldDecl[],
    producer: CommandSource,
    result: Result,
    consumers: readonly CommandSource[],
    proof: ExpressionProof,
    budget: ProofBudget,
): { values: string[]; refusing: string[] } | undefined {
    const { command, source } = producer;
    const contract = result.outcome ?? command;
    if (contract.changes.some(({ value }) => !value) || (!result.outcome && source.results.length > 1)) return undefined;
    const changes = new Map(contract.changes.map((change) => [change.name, change.value]));
    const beforeRules = source.state ? invariants(aggregate, kind, source.state) : [];
    const afterRules = invariants(aggregate, kind, target);
    if ([...beforeRules, ...afterRules].some(({ declaration }) => !declaration.expr)) return undefined;

    const test = (expr: Expr, env: Bindings, reason: string, expected = true) => holds(proof.truth(proof.lower(expr, env).value, reason), expected, reason);
    const { params, beforeFields, input: inputs, decision, invariantBindings } = commandInputs(command, source, fields, proof);
    const premises = beforeRules.map((rule) => test(rule.declaration.expr!, invariantBindings, invariantName(rule)));
    for (const req of source.requirements) {
        if (!req.expr) return undefined;
        premises.push(test(req.expr, decision, req.name));
    }
    for (const choice of source.results) {
        const select = choice.outcome?.select;
        if (!select && source.results.length === 1) continue;
        if (!select?.expr) return undefined;
        premises.push(test(select.expr, decision, choice.outcome!.name, choice === result));
    }

    const afterFields = new Map<string, Value>();
    const afterEnv = new Map<string, Value>();
    const transfers: Condition[] = [];
    for (const field of [...fields, ...fieldsOf(target.members)]) {
        const change = changes.get(field.name);
        const carried = beforeFields.get(field.name);
        const value = change ? proof.lower(change, params).value : carried && sameField(field, carried.field) ? carried.value : undefined;
        if (!value && cardinality(field.multiplicity) !== 'optional') return undefined;
        const input = proof.commandInput(field, result);
        inputs.push({ ...input, label: `after.${field.name}` });
        afterFields.set(field.name, input.value);
        proof.bindMember(afterEnv, field, input.value);
        transfers.push(holds(proof.commandTransfer(input, value, field.name)));
    }
    const after = proof.commandFrame(afterFields, target, kind);
    afterEnv.set('this', after);
    for (const rule of afterRules) premises.push(test(rule.declaration.expr!, afterEnv, invariantName(rule)));
    if (contract.ensures) premises.push(test(contract.ensures, new Map([...params, ['after', after]]), 'ensures'));
    if (proof.hasOpaqueOperations) return undefined;
    const producerAssumptions = proof.withAssumptions([]);
    let seenAssumptions = producerAssumptions.length;
    const acceptance = consumers.map((consumer) => {
        budget.spend();
        const env = new Map(afterEnv);
        for (const param of consumer.command.params) proof.bindMember(env, param, proof.commandInput(param, consumer).value);
        const requires = consumer.source.requirements.map((req) => test(req.expr!, env, `${consumer.command.name}.${req.name}`));
        // Keep each consumer's parameter constraints with its own acceptance test.
        const conditions = proof.withAssumptions(requires, seenAssumptions);
        seenAssumptions += conditions.length - requires.length;
        return { conditions, requires };
    });
    if (proof.hasOpaqueOperations) return undefined;

    const visible: Condition[] = [];
    const witness = commandWitness(inputs, [...producerAssumptions, ...premises, ...transfers], budget, {
        boundaries: acceptance.flatMap(({ conditions }) => conditions),
        accept: (refute) => {
            visible.length = 0;
            for (const { conditions, requires } of acceptance) {
                const reasons = refute(conditions);
                if (!reasons) return false;
                const cited = requires.filter(({ reason }) => reasons.includes(reason!));
                if (!cited.length) return false;
                visible.push(...cited);
            }
            return true;
        },
    });
    if (!witness) return undefined;
    const describe = (conditions: readonly Condition[]) =>
        witness
            .describe(conditions)
            .filter((value) => value.startsWith('after.'))
            .map((value) => value.slice('after.'.length));
    const values = describe(visible);
    return { values: values.length ? values : describe(transfers), refusing: visible.map(({ reason }) => reason!) };
}

function checkStuckValues(
    aggregate: AggregateDecl,
    common: readonly FieldDecl[],
    sources: readonly CommandSource[],
    facts: ReadonlyMap<Expr, ExpressionFact>,
    functions: ReadonlyMap<Declared, FunctionDecl>,
    rules: RuleSink,
): void {
    const lifecycles = new Map<KindDecl | undefined, Map<StateDecl, StateCommands>>();
    for (const entry of sources) {
        const { source } = entry;
        const states = lifecycles.get(source.kind) ?? new Map<StateDecl, StateCommands>();
        lifecycles.set(source.kind, states);
        const bucket = (state: StateDecl): StateCommands => {
            const known = states.get(state) ?? { incoming: [], outgoing: [] };
            states.set(state, known);
            return known;
        };
        if (source.state) bucket(source.state).outgoing.push(entry);
        for (const result of source.results) if (result.target) bucket(result.target).incoming.push({ producer: entry, result });
    }
    for (const [kind, states] of lifecycles) {
        const fields = [...common, ...(kind ? kindFields(kind) : [])];
        for (const [state, { incoming, outgoing }] of states) {
            if (!incoming.length || !outgoing.length) continue;
            withinBudget(() => {
                const budget = new ProofBudget();
                budget.spend(outgoing.length);
                for (const { source } of outgoing) {
                    budget.spend(source.requirements.length);
                    if (!source.requirements.length || source.requirements.some(({ expr }) => !expr)) return;
                }
                for (const { producer, result } of incoming) {
                    budget.spend();
                    const proof = new ExpressionProof(facts, functions, { command: true, budget });
                    const found = stuckValue(aggregate, kind, state, fields, producer, result, outgoing, proof, budget);
                    if (!found?.values.length) continue;
                    const owner = `'${aggregate.context}.${aggregate.name}'${kind ? ` (kind '${kind.name}')` : ''}`;
                    const outcome = result.outcome ? ` via outcome '${result.outcome.name}'` : '';
                    rules.warning(
                        'M070',
                        `In state '${state.name}' of ${owner}, command '${producer.command.name}' can produce ${found.values.join(', ')}${outcome}. Every command refuses this value, regardless of its arguments (${found.refusing.join(', ')}).`,
                        state.nameAt,
                        'What happens next for this value? Add a command that accepts it or model the end as its own state.',
                    );
                    return;
                }
            });
        }
    }
}

/** Check each pre-state and kind independently, then combine reports for the same written rule. */
export function checkCommandConditions(
    model: SourceModel,
    facts: ReadonlyMap<Expr, ExpressionFact>,
    functions: ReadonlyMap<Declared, FunctionDecl>,
    rules: RuleSink,
    earlier: EarlierFindings,
    warnOnStuckValues: boolean,
): void {
    for (const agg of model.elements) {
        if (agg.kind !== 'aggregate') continue;
        const common = [...includedFields(agg).map(({ field }) => field), ...commonFields(agg)];
        // An invalid command can be missing from the resolved sources. The warning needs the complete set.
        const checkValues = warnOnStuckValues && statesOf(agg).length > 0 && !earlier.invalidSite(agg.at);
        const allSources: CommandSource[] = [];
        for (const command of commandsOf(agg)) {
            if (earlier.invalidSite(command.at)) continue;
            const sources = commandSources(agg, command);
            if (checkValues) for (const source of sources) allSources.push({ command, source });
            const scope = {
                states: new Set(sources.map(({ state }) => state)).size > 1,
                kinds: new Set(sources.map(({ kind }) => kind)).size > 1,
            };
            const findings: Finding[] = [];
            const resultFindings: ResultFinding[] = [];
            for (const source of sources) {
                if (
                    source.requirements.some(({ at }) => earlier.invalidSite(at)) ||
                    source.results.some(({ outcome }) => outcome && earlier.invalidSite(outcome.at))
                )
                    continue;
                const proof = new ExpressionProof(facts, functions, { command: true });
                const fields = [...common, ...(source.kind ? kindFields(source.kind) : [])];
                withinBudget(() => checkSource(agg, command, source, scope, fields, proof, earlier, findings, resultFindings));
            }
            const groups = new Map<string, Finding[]>();
            for (const finding of findings) {
                const { code, at, subject } = finding;
                const key = JSON.stringify([code, at.file, at.start, subject]);
                const group = groups.get(key) ?? [];
                group.push(finding);
                groups.set(key, group);
            }
            for (const group of groups.values()) {
                const { code, at, subject, reason, redundantRule } = group[0]!;
                const reported = new Set(group.map((finding) => finding.source));
                if (redundantRule) {
                    if (sources.some((source) => covers(source, redundantRule) && !reported.has(source))) continue;
                    const detail = group.every((finding) => finding.reason === reason) ? reason : '';
                    rules.warning(code, `Command '${command.name}' ${subject}${detail}.`, at);
                    continue;
                }
                const whole = reported.size === sources.length;
                const reasons = new Map<string, Set<string>>();
                for (const finding of group) {
                    const labels = reasons.get(finding.reason) ?? new Set();
                    const label = sourceLabel(finding.source, scope);
                    if (label) labels.add(label);
                    reasons.set(finding.reason, labels);
                }
                const details =
                    whole && reasons.size === 1
                        ? [reason]
                        : [...reasons].map(([why, labels]) => `${labels.size ? ` in ${[...labels].join(' or ')}` : ''}${why}`);
                const message = `Command '${command.name}' ${subject}${details.join(`. It also ${subject}`)}.`;
                if (code === 'M064') rules.error(code, message, at);
                else rules.warning(code, message, at);
            }
            if (resultFindings.length) reportResultFindings(command, sources, resultFindings, rules);
        }
        if (checkValues) checkStuckValues(agg, common, allSources, facts, functions, rules);
    }
}
