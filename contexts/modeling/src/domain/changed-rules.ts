import { commandPromises } from './command-promises.js';
import {
    comparisonKey,
    DeclarationExpression,
    DeclarationReference,
    recordRuleComparison,
    type Bounds,
    type CallerComparison,
    type Compatibility,
    type Content,
    type Declaration,
    type DeclarationDiff,
    type DeclarationPair,
    type Emit,
    type FieldShape,
    type RulePartComparison,
} from './declaration-diff.js';
import { changeId, emitsId } from './ids.js';
import type { RuleComparison, ruleComparator } from './rules/rule-comparison.js';
import type { Site } from './source-model.js';

type ChangeKind = DeclarationDiff['entries'][number]['kind'];
type RuleKind = 'function' | 'invariant' | 'requires' | 'ensures' | 'select' | 'changes' | 'emits';
const ruleDetails = ['label', 'description', 'parameters', 'result', 'externalReason', 'error'] as const;
type RuleDetail = (typeof ruleDetails)[number];

interface ChangedRule {
    id: string;
    at: Site;
    beforeId?: string;
    rule: RuleKind;
    kind: ChangeKind;
    compatibility: Compatibility;
    before?: string;
    after?: string;
    detailChanges: readonly RuleDetail[];
    comparison: RuleComparison;
    callers: CallerComparison[];
    promisesLess?: boolean;
}

type CountedKind = 'command' | 'invariant' | 'requires' | 'ensures' | 'select' | 'changes';
type DeclarationSummary = {
    id: string;
    at: Site;
    declaration: 'aggregate' | 'command';
    kind: 'added' | 'removed';
    counts: Partial<Record<CountedKind, number>>;
};

export interface ChangedRules {
    entries: (ChangedRule | DeclarationSummary)[];
    otherDeclarations: number;
    incomplete: boolean;
}

type RuleVersion = { id: string; expression?: DeclarationExpression; text?: string };
type LocatedRule = RuleVersion & { at: Site };
type RulePair = {
    before?: RuleVersion;
    after?: RuleVersion;
    edit?: ChangedRule;
    functionKey?: string;
    rule: string;
    comparison?: RuleComparison;
    grouped?: boolean;
    bindingOnly?: boolean;
};
export type RuleClauseCaller = {
    identity: string;
    id: string;
    expression: DeclarationExpression;
    subject?: { participant: string; command: DeclarationReference };
};

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function rulePair(
    rule: RuleKind,
    before: LocatedRule | undefined,
    after: LocatedRule | undefined,
    change?: { kind: ChangeKind; compatibility: Compatibility },
    detailChanges: readonly RuleDetail[] = [],
): RulePair {
    return {
        before,
        after,
        rule,
        edit: change && {
            id: (after ?? before!).id,
            at: (after ?? before!).at,
            beforeId: before?.id,
            rule,
            kind: change.kind,
            compatibility: change.compatibility,
            before: before?.text,
            after: after?.text,
            detailChanges,
            callers: [],
            comparison: { kind: 'not-compared', reason: 'missing-expression' },
        },
    };
}

function multiplicityText({ form, lower, upper }: Bounds) {
    return form === 'list' ? `[${lower}..${upper ?? '*'}]` : lower === 0 ? '?' : '';
}

function typeText({ type, multiplicity }: FieldShape) {
    return `${type instanceof DeclarationReference ? type.id : type}${multiplicityText(multiplicity)}`;
}

function ruleVersion(declaration: Declaration, change: DeclarationPair['change']): LocatedRule {
    const { id, at, declarationKind, content } = declaration;
    const { expression, label, description, error, externalReason, result, parameters } = content;
    const hasEdit = (...items: (keyof Content)[]) => change?.changes.some(({ item }) => items.includes(item));
    const whole = change?.kind === 'added' || change?.kind === 'removed';
    let signature: string | undefined;
    if (declarationKind === 'function' && result && (whole || hasEdit('parameters', 'result'))) {
        const params = (parameters ?? []).map(({ name, label, description, ...shape }) => {
            const doc = description === undefined ? '' : `/// ${description.replaceAll('\n', '\n/// ')}\n`;
            const displayLabel = label === undefined ? '' : ` ${JSON.stringify(label)}`;
            return `${doc}${name}: ${typeText(shape)}${displayLabel}`;
        });
        signature = `(${params.join(', ')}): ${typeText(result)}`;
    }
    const text = [
        (hasEdit('description') || !expression) && typeof description === 'string' ? `/// ${description}` : undefined,
        (hasEdit('label') || !expression) && label !== undefined ? JSON.stringify(label) : undefined,
        signature && expression ? `${signature} { ${expression.text} }` : expression?.text,
        (whole || hasEdit('externalReason') || !expression) && externalReason !== undefined ? `@externalCheck(${JSON.stringify(externalReason)})` : undefined,
        (whole || hasEdit('error') || !expression) && error ? `else ${error.id}` : undefined,
    ]
        .filter((part) => part !== undefined)
        .join(' ');
    return { id, at, expression, text: text || undefined };
}

function detailedRules(pair: DeclarationPair, promises: ReturnType<typeof commandPromises> | undefined): { rules: RulePair[]; other: boolean } {
    const { before, after, change } = pair;
    const declaration = after ?? before!;
    const { declarationKind } = declaration;
    if (declarationKind === 'function' || declarationKind === 'invariant' || declarationKind === 'requires' || declarationKind === 'ensures') {
        // A reference can resolve to a different declaration even though the rule text stayed the same.
        const details = ruleDetails.filter((detail) => change?.changes.some(({ item }) => item === detail));
        const rule = rulePair(declarationKind, before && ruleVersion(before, change), after && ruleVersion(after, change), change, details);
        if (rule.edit && declarationKind === 'ensures' && before && !after && promises?.removedPostcondition(before)) rule.edit.promisesLess = true;
        rule.bindingOnly =
            declarationKind !== 'function' &&
            change?.kind === 'changed' &&
            change.changes.every(({ item, before, after }) => item === 'expression' && before === after);
        if (declarationKind === 'function') rule.functionKey = declaration.identity;
        return { rules: [rule], other: false };
    }
    if (declarationKind !== 'command' && declarationKind !== 'transition') return { rules: [], other: !!change };

    const rules: RulePair[] = [];
    const covered = new Set<string>();
    const selection = (side: Declaration | undefined): LocatedRule | undefined => {
        const value = side?.content.selection;
        if (!side || value === undefined) return undefined;
        const expression = value instanceof DeclarationExpression ? value : undefined;
        const reason = side.content.externalReason;
        const text = expression ? expression.text : JSON.stringify(value);
        return {
            id: side.id,
            at: side.selectionAt ?? side.at,
            expression,
            text: reason === undefined ? text : `${text} @externalCheck(${JSON.stringify(reason)})`,
        };
    };
    const externalChanged = before?.content.externalReason !== after?.content.externalReason;
    const selectionChanged = comparisonKey(before?.content.selection) !== comparisonKey(after?.content.selection) || externalChanged;
    const oldSelection = selection(before);
    const newSelection = selection(after);
    const partChange = (hasBefore: boolean, hasAfter: boolean): { kind: ChangeKind; compatibility: Compatibility } => ({
        kind: hasBefore && hasAfter ? 'changed' : hasBefore ? 'removed' : 'added',
        // The owner's class may be about a structural edit such as narrowing the transition's source set.
        compatibility: 'unknown',
    });
    if (oldSelection || newSelection) {
        rules.push(
            rulePair(
                'select',
                oldSelection,
                newSelection,
                selectionChanged ? partChange(!!oldSelection, !!newSelection) : undefined,
                externalChanged ? ['externalReason'] : [],
            ),
        );
        covered.add('selection');
        covered.add('externalReason');
    }

    const writes = (side: Declaration | undefined) => new Map([...(side?.content.writes ?? [])].map(({ field, expression }) => [field, expression]));
    const oldWrites = writes(before);
    const newWrites = writes(after);
    const assignedValue = (side: Declaration, field: string, expression: DeclarationExpression): LocatedRule => ({
        id: changeId(side.id, field),
        at: side.writeSites?.get(field) ?? side.at,
        text: expression.text,
        expression,
    });
    let otherWriteChanged = false;
    for (const field of new Set([...oldWrites.keys(), ...newWrites.keys()])) {
        const old = oldWrites.get(field);
        const next = newWrites.get(field);
        if (!old && !next) {
            if (oldWrites.has(field) !== newWrites.has(field)) otherWriteChanged = true;
            continue;
        }
        const valueChanged = comparisonKey(old) !== comparisonKey(next);
        const rule = rulePair(
            'changes',
            old && assignedValue(before!, field, old),
            next && assignedValue(after!, field, next),
            valueChanged ? partChange(!!old, !!next) : undefined,
        );
        if (rule.edit && old && !next && newWrites.has(field) && promises?.removedValue(pair, field, old)) rule.edit.promisesLess = true;
        rules.push(rule);
    }
    if (!otherWriteChanged) covered.add('writes');
    if (before && after && change?.changes.some(({ item }) => item === 'emits')) {
        const emissions = changedEmissions(before, after, promises?.retained(pair) ?? false);
        rules.push(...emissions.rules);
        if (emissions.covered) covered.add('emits');
    }
    return { rules, other: !!change && (change.kind !== 'changed' || change.changes.some(({ item }) => !covered.has(item))) };
}

function changedEmissions(before: Declaration, after: Declaration, retained: boolean) {
    const index = (side: Declaration) => {
        const entries = new Map<string, Emit[]>();
        for (const emit of side.content.emits ?? []) {
            const { event, from, to } = emit;
            const key = comparisonKey({ event, from: from ?? null, to: to ?? null });
            if (!entries.has(key)) entries.set(key, []);
            entries.get(key)!.push(emit);
        }
        return entries;
    };
    const version = (side: Declaration, { event, multiplicity, from, to }: Emit): LocatedRule => {
        const states = (refs: Set<DeclarationReference> | undefined) => [...(refs ?? [])].map(({ id }) => id.split('#').at(-1)!).sort();
        const sources = states(from);
        const targets = states(to);
        const pattern = [sources.join(' | '), '->', targets.join(' | ')].filter(Boolean).join(' ');
        const when = from || to ? ` when ${pattern}` : '';
        return {
            id: emitsId(side.id, event.id, from || to ? { from: sources, to: targets } : undefined),
            at: side.at,
            text: `emits ${event.id}${multiplicityText(multiplicity)}${when}`,
        };
    };
    const old = index(before);
    const next = index(after);
    const rules: RulePair[] = [];
    let covered = true;
    for (const key of new Set([...old.keys(), ...next.keys()])) {
        const previous = old.get(key) ?? [];
        const current = next.get(key) ?? [];
        if (comparisonKey(new Set(previous)) === comparisonKey(new Set(current))) continue;
        if (previous.length > 1 || current.length > 1) {
            covered = false;
            continue;
        }
        const a = previous.at(0);
        const b = current.at(0);
        const rule = rulePair('emits', a && version(before, a), b && version(after, b), {
            kind: a && b ? 'changed' : a ? 'removed' : 'added',
            compatibility: 'unknown',
        });
        const newBounds = b?.multiplicity;
        if (
            retained &&
            a &&
            (a.event.identity || b?.event.identity) &&
            ((newBounds?.lower ?? 0) < a.multiplicity.lower || (newBounds && (newBounds.upper ?? Infinity) > (a.multiplicity.upper ?? Infinity)))
        )
            rule.edit!.promisesLess = true;
        rules.push(rule);
    }
    return { rules, covered };
}

function callersByFunction(rules: RulePair[], side: 'before' | 'after') {
    const callers = new Map<string, RulePair[]>();
    for (const rule of rules) {
        for (const callee of rule[side]?.expression?.callees ?? []) {
            const list = callers.get(callee) ?? [];
            list.push(rule);
            callers.set(callee, list);
        }
    }
    return callers;
}

function collectCallers(functionKey: string, graph: Map<string, RulePair[]>, callers: Set<RulePair>) {
    const visit = new Set([functionKey]);
    for (const key of visit) {
        for (const caller of graph.get(key) ?? []) {
            if ((!caller.edit || caller.bindingOnly) && caller.before && caller.after) callers.add(caller);
            if (caller.functionKey) visit.add(caller.functionKey);
        }
    }
}

function countRules({ declarationKind, content }: Declaration, { declaration, counts }: DeclarationSummary) {
    const add = (kind: CountedKind, count = 1) => {
        if (count) counts[kind] = (counts[kind] ?? 0) + count;
    };
    if (declarationKind === 'command' && declaration === 'aggregate') add('command');
    if (declarationKind === 'invariant' || declarationKind === 'requires' || declarationKind === 'ensures') add(declarationKind);
    if (content.selection !== undefined) add('select');
    if (content.writes) add('changes', [...content.writes].filter(({ expression }) => expression !== undefined).length);
}

const changeOrder = { changed: 0, renamed: 0, removed: 1, added: 2 };

export function changedRules(
    declarations: DeclarationPair[],
    oldClauses: RuleClauseCaller[],
    newClauses: RuleClauseCaller[],
    reliable: boolean,
    compare: ReturnType<typeof ruleComparator>,
) {
    const summaries = new Map<string, DeclarationSummary>();
    for (const { before, after, change } of declarations) {
        if (change?.kind !== 'added' && change?.kind !== 'removed') continue;
        const { id, at, identity, declarationKind } = (after ?? before)!;
        if (declarationKind === 'aggregate' || declarationKind === 'command') {
            summaries.set(identity, { id, at, declaration: declarationKind, kind: change.kind, counts: {} });
        }
    }
    const rules: RulePair[] = [];
    const owners = new Map<RulePair, DeclarationPair>();
    const byDeclaration = new Map<DeclarationPair, RulePair[]>();
    const compareRule = (rule: RulePair) => (rule.comparison ??= compare(rule.before?.expression?.source, rule.after?.expression?.source, rule.rule));
    const usedSummaries = new Set<DeclarationSummary>();
    const promises = reliable ? commandPromises(declarations) : undefined;
    let otherDeclarations = 0;
    for (const declaration of declarations) {
        const { before, after, change } = declaration;
        let grouped = false;
        if (change?.kind === 'added' || change?.kind === 'removed') {
            const side = (after ?? before)!;
            const summary = [...side.owners, side.identity].map((key) => summaries.get(key)).find((item) => item?.kind === change.kind);
            if (summary) {
                usedSummaries.add(summary);
                countRules(side, summary);
                grouped = true;
            }
        }
        const detail = detailedRules(declaration, promises);
        byDeclaration.set(declaration, detail.rules);
        rules.push(...detail.rules);
        for (const rule of detail.rules) {
            rule.grouped = grouped;
            owners.set(rule, declaration);
        }
        if (!grouped && detail.other) otherDeclarations++;
    }
    // Allocate the shared proof budget to explicit edits before following any callers.
    for (const [declaration, detail] of byDeclaration) {
        if (!declaration.change) continue;
        const direct = detail.find(({ rule }) => rule !== 'select' && rule !== 'changes' && rule !== 'emits');
        if (direct) recordRuleComparison(declaration, compareRule(direct));
        else {
            const parts = detail.flatMap((rule): RulePartComparison[] => {
                if (!rule.edit || (rule.rule !== 'select' && rule.rule !== 'changes')) return [];
                return [{ id: rule.edit.id, rule: rule.rule, comparison: compareRule(rule) }];
            });
            if (parts.length) recordRuleComparison(declaration, { kind: 'parts', rules: parts });
        }
        for (const rule of detail) {
            if (!rule.edit) continue;
            if (rule.edit.promisesLess) (declaration.change.weakenedRules ??= []).push(rule.edit.id);
            if (rule.rule === 'emits') continue;
            rule.edit.comparison = compareRule(rule);
            rule.edit.compatibility = direct ? declaration.change.compatibility : 'unknown';
        }
    }
    const functions = rules.filter(({ functionKey, edit }) => functionKey && edit);
    const shownAsCaller = new Set<RulePair>();
    const affectedCallers = new Map<DeclarationPair, Declaration[]>();
    if (functions.length) {
        const clauses = new Map(oldClauses.map((clause) => [clause.identity, clause]));
        for (const after of newClauses) {
            const before = clauses.get(after.identity);
            if (
                before &&
                (before.expression.text === after.expression.text || comparisonKey(before.expression) === comparisonKey(after.expression)) &&
                comparisonKey(before.subject) === comparisonKey(after.subject)
            )
                rules.push({ before, after, rule: 'clause' });
        }
        const before = callersByFunction(rules, 'before');
        const after = callersByFunction(rules, 'after');
        for (const functionRule of functions) {
            const callers = new Set<RulePair>();
            collectCallers(functionRule.functionKey!, before, callers);
            collectCallers(functionRule.functionKey!, after, callers);
            for (const caller of callers) if (caller.bindingOnly) shownAsCaller.add(caller);
            const affected: Declaration[] = [];
            const evidence = [...callers]
                .sort((a, b) => order(a.after!.id, b.after!.id))
                .map((rule) => {
                    const comparison = compareRule(rule);
                    const declaration = owners.get(rule)?.after;
                    if (declaration && !(comparison.kind === 'same' && !comparison.domain)) affected.push(declaration);
                    return { id: rule.after!.id, rule: rule.rule, comparison };
                });
            functionRule.edit!.callers = evidence;
            const declaration = owners.get(functionRule);
            if (declaration && affected.length) affectedCallers.set(declaration, affected);
            const entry = declaration?.change;
            if (evidence.length && entry?.comparison && entry.comparison.kind !== 'parts') entry.comparison = { ...entry.comparison, callers: evidence };
        }
    }
    const entries: ChangedRules['entries'] = rules.flatMap((rule) => (!rule.grouped && rule.edit && !shownAsCaller.has(rule) ? [rule.edit] : []));
    for (const summary of usedSummaries) {
        if (Object.keys(summary.counts).length) entries.push(summary);
        else otherDeclarations++;
    }
    const entryKind = (entry: ChangedRules['entries'][number]) => ('rule' in entry ? entry.rule : entry.declaration);
    entries.sort((a, b) => changeOrder[a.kind] - changeOrder[b.kind] || order(a.id, b.id) || order(entryKind(a), entryKind(b)) || order(a.kind, b.kind));
    const report: ChangedRules = { entries, otherDeclarations, incomplete: !reliable };
    return { report, affectedCallers };
}
