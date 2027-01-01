import {
    comparisonKey,
    DeclarationExpression,
    DeclarationReference,
    type Compatibility,
    type Content,
    type Declaration,
    type DeclarationDiff,
    type DeclarationPair,
    type FieldShape,
} from './declaration-diff.js';
import { changeId } from './ids.js';
import type { Site } from './source-model.js';

type ChangeKind = DeclarationDiff['entries'][number]['kind'];
type RuleKind = 'function' | 'invariant' | 'requires' | 'ensures' | 'select' | 'changes';

interface ChangedRule {
    id: string;
    at: Site;
    beforeId?: string;
    rule: RuleKind;
    kind: ChangeKind;
    compatibility: Compatibility;
    before?: string;
    after?: string;
    callers: string[];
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
type RulePair = { before?: RuleVersion; after?: RuleVersion; edit?: ChangedRule; functionKey?: string };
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
): RulePair {
    return {
        before,
        after,
        edit: change && {
            id: (after ?? before!).id,
            at: (after ?? before!).at,
            beforeId: before?.id,
            rule,
            kind: change.kind,
            compatibility: change.compatibility,
            before: before?.text,
            after: after?.text,
            callers: [],
        },
    };
}

function typeText({ type, multiplicity: { form, lower, upper } }: FieldShape) {
    const suffix = form === 'list' ? `[${lower}..${upper ?? '*'}]` : lower === 0 ? '?' : '';
    return `${type instanceof DeclarationReference ? type.id : type}${suffix}`;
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

function detailedRules({ before, after, change }: DeclarationPair): { rules: RulePair[]; other: boolean } {
    const declaration = after ?? before!;
    const { declarationKind } = declaration;
    if (declarationKind === 'function' || declarationKind === 'invariant' || declarationKind === 'requires' || declarationKind === 'ensures') {
        // A reference can resolve to a different declaration even though the rule text stayed the same.
        const onlyBindingChanged = change?.kind === 'changed' && change.changes.every(({ item, before, after }) => item === 'expression' && before === after);
        const rule = rulePair(
            declarationKind,
            before && ruleVersion(before, change),
            after && ruleVersion(after, change),
            onlyBindingChanged ? undefined : change,
        );
        if (declarationKind === 'function') rule.functionKey = declaration.identity;
        return { rules: [rule], other: onlyBindingChanged };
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
    const selectionChanged =
        comparisonKey(before?.content.selection) !== comparisonKey(after?.content.selection) ||
        before?.content.externalReason !== after?.content.externalReason;
    const oldSelection = selection(before);
    const newSelection = selection(after);
    const partChange = (hasBefore: boolean, hasAfter: boolean): { kind: ChangeKind; compatibility: Compatibility } => ({
        kind: hasBefore && hasAfter ? 'changed' : hasBefore ? 'removed' : 'added',
        // The owner's class may be about a structural edit such as narrowing the transition's source set.
        compatibility: 'unknown',
    });
    if (oldSelection || newSelection) {
        const textChanged = selectionChanged && oldSelection?.text !== newSelection?.text;
        rules.push(rulePair('select', oldSelection, newSelection, textChanged ? partChange(!!oldSelection, !!newSelection) : undefined));
        if (!selectionChanged || textChanged) {
            covered.add('selection');
            covered.add('externalReason');
        }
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
        const textChanged = valueChanged && old?.text !== next?.text;
        if (valueChanged && !textChanged) otherWriteChanged = true;
        rules.push(
            rulePair(
                'changes',
                old && assignedValue(before!, field, old),
                next && assignedValue(after!, field, next),
                textChanged ? partChange(!!old, !!next) : undefined,
            ),
        );
    }
    if (!otherWriteChanged) covered.add('writes');
    return { rules, other: !!change && (change.kind !== 'changed' || change.changes.some(({ item }) => !covered.has(item))) };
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

function collectCallers(functionKey: string, graph: Map<string, RulePair[]>, ids: Set<string>) {
    const visit = new Set([functionKey]);
    for (const key of visit) {
        for (const caller of graph.get(key) ?? []) {
            if (!caller.edit && caller.before && caller.after) ids.add(caller.after.id);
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

export function changedRules(declarations: DeclarationPair[], oldClauses: RuleClauseCaller[], newClauses: RuleClauseCaller[], reliable: boolean): ChangedRules {
    const summaries = new Map<string, DeclarationSummary>();
    for (const { before, after, change } of declarations) {
        if (change?.kind !== 'added' && change?.kind !== 'removed') continue;
        const { id, at, identity, declarationKind } = (after ?? before)!;
        if (declarationKind === 'aggregate' || declarationKind === 'command') {
            summaries.set(identity, { id, at, declaration: declarationKind, kind: change.kind, counts: {} });
        }
    }
    const rules: RulePair[] = [];
    const usedSummaries = new Set<DeclarationSummary>();
    let otherDeclarations = 0;
    for (const declaration of declarations) {
        const { before, after, change } = declaration;
        if (change?.kind === 'added' || change?.kind === 'removed') {
            const side = (after ?? before)!;
            const summary = [...side.owners, side.identity].map((key) => summaries.get(key)).find((item) => item?.kind === change.kind);
            if (summary) {
                usedSummaries.add(summary);
                countRules(side, summary);
                continue;
            }
        }
        const detail = detailedRules(declaration);
        rules.push(...detail.rules);
        if (detail.other) otherDeclarations++;
    }
    const functions = rules.filter(({ functionKey, edit }) => functionKey && edit);
    if (functions.length) {
        const clauses = new Map(oldClauses.map((clause) => [clause.identity, clause]));
        for (const after of newClauses) {
            const before = clauses.get(after.identity);
            if (
                before &&
                (before.expression.text === after.expression.text || comparisonKey(before.expression) === comparisonKey(after.expression)) &&
                comparisonKey(before.subject) === comparisonKey(after.subject)
            )
                rules.push({ before, after });
        }
        const before = callersByFunction(rules, 'before');
        const after = callersByFunction(rules, 'after');
        for (const { functionKey, edit } of functions) {
            const ids = new Set<string>();
            collectCallers(functionKey!, before, ids);
            collectCallers(functionKey!, after, ids);
            edit!.callers = [...ids].sort(order);
        }
    }
    const entries: ChangedRules['entries'] = rules.flatMap(({ edit }) => edit ?? []);
    for (const summary of usedSummaries) {
        if (Object.keys(summary.counts).length) entries.push(summary);
        else otherDeclarations++;
    }
    const entryKind = (entry: ChangedRules['entries'][number]) => ('rule' in entry ? entry.rule : entry.declaration);
    entries.sort((a, b) => changeOrder[a.kind] - changeOrder[b.kind] || order(a.id, b.id) || order(entryKind(a), entryKind(b)) || order(a.kind, b.kind));
    return { entries, otherDeclarations, incomplete: !reliable };
}
