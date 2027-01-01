import type { Diagnostic } from '@domaintrail/kernel';
import type { RuleSink } from '../diagnostics.js';
import { lifecyclesOf } from '../lifecycle.js';
import {
    commonFields,
    fieldsOf,
    includedFields,
    invariantsOf,
    kindFields,
    kindsOf,
    primitiveInvariants,
    statesOf,
    type AggregateDecl,
    type Declared,
    type Expr,
    type InvariantDecl,
    type KindDecl,
    type Site,
    type SourceModel,
    type StateDecl,
} from '../source-model.js';
import { isBool } from '../types.js';
import { ProofLimit, type Condition, type ProofBudget } from './condition-proof.js';
import { ExpressionProof, brief, holds, type InvariantGroup, type Visit } from './expression-proof.js';
import { childExprs, predicateShape, type ExpressionFact } from './expressions.js';

const expressionsOf = (members: readonly InvariantDecl[]): Expr[] => members.flatMap(({ expr }) => expr ?? []);

function aggregateGroups(agg: AggregateDecl): InvariantGroup[] {
    const own = expressionsOf(invariantsOf(agg.members));
    const fields = [...includedFields(agg).map((x) => x.field), ...commonFields(agg)];
    const common = { name: agg.name, at: agg.nameAt, own, inherited: [], fields, aggregate: agg };
    const stateGroup = (state: StateDecl): InvariantGroup => ({
        ...common,
        name: `${agg.name}.${state.name}`,
        at: state.nameAt,
        state,
        own: expressionsOf(invariantsOf(state.members)),
        inherited: own,
        fields: [...fields, ...fieldsOf(state.members)],
    });
    const kindGroup = (kind: KindDecl): InvariantGroup => ({
        ...common,
        name: `${agg.name}.${kind.name}`,
        at: kind.nameAt,
        kind,
        own: expressionsOf(invariantsOf(kind.members)),
        inherited: own,
        fields: [...fields, ...kindFields(kind)],
    });
    const states = statesOf(agg);
    const kinds = kindsOf(agg);
    const combined: InvariantGroup[] = [];
    if (states.length && kinds.length) {
        const valid = new Map(lifecyclesOf(agg, true).map((l) => [l.kind, new Set(l.validStates)]));
        for (const kind of kinds) {
            const base = kindGroup(kind);
            if (!base.own.length) continue;
            for (const state of states) {
                if (!valid.get(kind.name)?.has(state.name)) continue;
                const other = stateGroup(state);
                if (!other.own.length) continue;
                combined.push({
                    ...base,
                    name: `${agg.name}.${kind.name} in state ${state.name}`,
                    state,
                    inherited: [...own, ...other.own],
                    fields: [...base.fields, ...fieldsOf(state.members)],
                    combined: true,
                });
            }
        }
    }
    return [common, ...states.map(stateGroup), ...kinds.map(kindGroup), ...combined];
}

function invariantGroups(model: SourceModel): InvariantGroup[] {
    return model.elements.flatMap((el): InvariantGroup[] => {
        const { name, nameAt: at } = el;
        if (el.kind === 'id' || el.kind === 'primitive')
            return [{ name, at, own: primitiveInvariants(el).flatMap(({ expr }) => expr ?? []), inherited: [], fields: [], primitive: el }];
        if (el.kind === 'aggregate') return aggregateGroups(el);
        if (el.kind === 'valueObject' || el.kind === 'entity') {
            return [
                {
                    name,
                    at,
                    own: expressionsOf(invariantsOf(el.members)),
                    inherited: [],
                    fields: [...includedFields(el).map((x) => x.field), ...fieldsOf(el.members)],
                },
            ];
        }
        if (el.kind === 'union')
            return el.variants.map((v) => ({
                name: `${name}.${v.name}`,
                at: v.nameAt,
                own: expressionsOf(invariantsOf(v.members)),
                inherited: [],
                fields: fieldsOf(v.members),
            }));
        return [];
    });
}

interface Finding {
    at: Site;
    message: string;
    code: 'M061' | 'M062' | 'M063';
}

const explain = (reasons: readonly string[], fallback: string) => {
    const unique = [...new Set(reasons)];
    if (!unique.length) return fallback;
    return unique.length <= 4 ? unique.join(' and ') : `${unique.slice(0, 4).join(', ')} and the remaining conditions`;
};

const comparison = (a: Site['start'], b: Site['start']): number => a.line - b.line || a.column - b.column;
const touches = (a: Pick<Site, 'file' | 'start' | 'end'>, b: Site): boolean =>
    a.file === b.file && comparison(a.start, b.end) < 0 && comparison(b.start, a.end) < 0;

/** A warning should never invite removal of a guard that supplies the type checker's narrowing. */
function neededGuards(root: Visit, facts: ReadonlyMap<Expr, ExpressionFact>, budget: ProofBudget): Set<Expr> {
    const needed = new Set<Expr>();

    function presence(test: Visit, truth: boolean, candidates: Map<number, Expr>): void {
        budget.spend();
        const { expr, children } = test;
        if (expr.k === 'exists' && truth) {
            let operand: Visit | undefined = children[0]?.visit;
            while (operand) {
                if (!candidates.has(operand.value.id)) candidates.set(operand.value.id, expr);
                operand = operand.expr.k === 'member' && operand.expr.optional ? operand.children[0]?.visit : undefined;
            }
        } else if (expr.k === 'not' && children[0]) {
            presence(children[0].visit, !truth, candidates);
        } else if (expr.k === 'binary' && children[0] && children[1]) {
            if ((expr.op === 'and' && truth) || (expr.op === 'or' && !truth) || (expr.op === 'implies' && !truth)) {
                presence(children[0].visit, expr.op !== 'or', candidates);
                presence(children[1].visit, truth, candidates);
            }
        }
    }

    function reads(node: Visit, candidates: ReadonlyMap<number, Expr>, needsValue = true): void {
        budget.spend();
        const type = facts.get(node.expr)?.type;
        if (needsValue && type && type.k !== 'opt' && (node.expr.k === 'name' || node.expr.k === 'member')) {
            const guard = candidates.get(node.value.id);
            if (guard) needed.add(guard);
        }
        const { expr } = node;
        if (expr.k === 'exists') return;
        const optionalEquality = expr.k === 'binary' && (expr.op === '==' || expr.op === '!=');
        for (const { visit } of node.children) reads(visit, candidates, !optionalEquality);
    }

    function inspect(visit: Visit, known: ReadonlySet<number>): void {
        budget.spend();
        const { expr, children } = visit;
        const test = (expr.k === 'conditional' || (expr.k === 'binary' && ['and', 'or', 'implies'].includes(expr.op))) && children[0]?.visit;
        for (const edge of children) {
            if (!test || !edge.when) {
                inspect(edge.visit, known);
                continue;
            }
            const candidates = new Map<number, Expr>();
            presence(test, edge.when.holds, candidates);
            for (const key of known) candidates.delete(key);
            if (candidates.size) reads(edge.visit, candidates);
            inspect(edge.visit, new Set([...known, ...candidates.keys()]));
        }
    }
    inspect(root, new Set());
    return needed;
}

function constantFindings(
    proof: ExpressionProof,
    root: Visit,
    facts: ReadonlyMap<Expr, ExpressionFact>,
    extra: readonly Condition[],
    legacyFirst: (expr: Expr) => boolean,
): Finding[] {
    const findings: Finding[] = [];
    const needed = neededGuards(root, facts, proof.budget);
    const contexts: Condition[] = [];
    const skipped = (node: Visit): boolean =>
        node.expr.k === 'bool' ||
        (node.expr.k === 'call' && !node.expr.args.length) ||
        legacyFirst(node.expr) ||
        needed.has(node.expr) ||
        (node.expr.k === 'not' && node.children.some(({ visit }) => needed.has(visit.expr)));
    const check = (node: Visit): { value: boolean; reasons: readonly string[] } | undefined => {
        const { expr, value } = node;
        const formula = proof.truth(value, brief(expr));
        const impossibleTrue = proof.refute([...extra, ...contexts, holds(formula)]);
        const impossibleFalse = proof.refute([...extra, ...contexts, holds(formula, false)]);
        if (!!impossibleTrue === !!impossibleFalse) return undefined;
        return impossibleTrue ? { value: false, reasons: impossibleTrue } : { value: true, reasons: impossibleFalse! };
    };
    function walk(node: Visit): void {
        proof.budget.spend();
        const { expr, children } = node;
        if (legacyFirst(expr)) return;
        const type = facts.get(expr)?.type;
        if (type && isBool(type) && !skipped(node)) {
            const fixed = check(node);
            if (fixed) {
                let at = expr.at;
                if (expr.k === 'binary' && (expr.op === 'and' || expr.op === 'or' || expr.op === 'implies')) {
                    // The right operand is where the earlier test's facts first meet the second test.
                    // If the left alone settles the result, point at it instead.
                    const left = children[0]?.visit;
                    const right = children[1]?.visit;
                    const first = left && check(left);
                    if (first && first.value === (expr.op === 'or') && !skipped(left)) at = left.expr.at;
                    else if (right && !skipped(right)) at = right.expr.at;
                }
                const reasons = fixed.reasons.filter((reason) => reason !== brief(expr));
                const why = explain(
                    reasons,
                    expr.k === 'binary' && predicateShape(expr.left) === predicateShape(expr.right)
                        ? `both operands are ${brief(expr.left)}`
                        : expr.k === 'range'
                          ? `the bounds ${brief(expr.lower)} and ${brief(expr.upper)} leave no other result`
                          : 'the comparisons exclude the other result',
                );
                findings.push({
                    code: 'M062',
                    at,
                    message: `Condition ${brief(expr)} is always ${fixed.value} because ${reasons.length ? `the opposite result conflicts with ${why}` : why}.`,
                });
                return;
            }
        }
        for (const { visit, when, invariants } of children) {
            const prior = contexts.length;
            if (when) contexts.push(when);
            if (invariants) contexts.push(...invariants);
            walk(visit);
            contexts.length = prior;
        }
    }
    walk(root);
    return findings;
}

function withinBudget<T>(run: () => T): T | undefined {
    try {
        return run();
    } catch (error) {
        if (!(error instanceof ProofLimit)) throw error;
        return undefined;
    }
}

/** Checks each expression independently and each declaration's invariants as a conjunction. */
export function checkConditions(model: SourceModel, facts: ReadonlyMap<Expr, ExpressionFact>, rules: RuleSink): void {
    const errorsByFile = new Map<string, Diagnostic[]>();
    const firstByFile = new Map<string, Diagnostic[]>();
    for (const d of rules.items) {
        const map =
            d.severity === 'error'
                ? errorsByFile
                : d.code === 'M009' && d.message.startsWith("This branch of 'first' is unreachable")
                  ? firstByFile
                  : undefined;
        if (!map) continue;
        const diagnostics = map.get(d.file) ?? [];
        diagnostics.push(d);
        map.set(d.file, diagnostics);
    }
    const invalid = (expr: Expr) => !facts.get(expr)?.type || (errorsByFile.get(expr.at.file)?.some((d) => touches(d, expr.at)) ?? false);
    const legacyFirst = (expr: Expr) =>
        firstByFile.get(expr.at.file)?.some((d) => comparison(d.start, expr.at.start) <= 0 && comparison(d.end, expr.at.end) >= 0) ?? false;
    // The lowering must also avoid following an ill-typed callee or primitive constraint.
    const validFacts = new Map(facts);
    const children = new Set<Expr>();
    for (const expr of facts.keys()) for (const child of childExprs(expr)) children.add(child);
    const roots = [...facts.keys()].filter((expr) => !children.has(expr));
    for (const root of roots) if (invalid(root)) validFacts.delete(root);

    const findings: Finding[] = [];
    const functions = new Map(model.fragments.flatMap((fragment) => fragment.functions).map((f) => [f, f] as const));
    const grouped = new Set<Expr>();
    for (const group of invariantGroups(model)) {
        for (const expr of group.own) grouped.add(expr);
        if (!group.own.length || [...group.own, ...group.inherited].some(invalid)) continue;
        const empty = withinBudget(() => {
            const proof = new ExpressionProof(validFacts, functions);
            const env = proof.groupBindings(group);
            const constraint = (expr: Expr) => holds(proof.truth(proof.lower(expr, env).value, brief(expr)), true, brief(expr));
            const inherited = group.inherited.map(constraint);
            const own = group.own.map(constraint);
            if (proof.refute(inherited)) return true;
            const reasons = proof.refute([...inherited, ...own]);
            if (!reasons) return false;
            const cause = group.own.findLast((expr) => reasons.includes(brief(expr)));
            findings.push({
                code: 'M061',
                at: cause?.at ?? group.at,
                message: `The constraints of '${group.name}' admit no value. The contradiction follows from ${explain(reasons, 'its invariants')}.`,
            });
            return true;
        });
        if (empty !== false || group.combined) continue;
        for (const expr of group.own) {
            const found = withinBudget(() => {
                const proof = new ExpressionProof(validFacts, functions);
                const env = proof.groupBindings(group);
                const inherited = group.inherited.map((x) => holds(proof.truth(proof.lower(x, env).value, brief(x)), true, `enclosing invariant ${brief(x)}`));
                return constantFindings(proof, proof.lower(expr, env), facts, inherited, legacyFirst);
            });
            if (found) findings.push(...found);
        }
    }
    for (const expr of roots) {
        if (grouped.has(expr) || invalid(expr)) continue;
        const found = withinBudget(() => {
            const scope = facts.get(expr)?.scope;
            const selfFields = scope?.command ? new Set(scope.fields) : undefined;
            const proof = new ExpressionProof(validFacts, functions, selfFields);
            return constantFindings(proof, proof.lower(expr), facts, [], legacyFirst);
        });
        if (found) findings.push(...found);
    }

    const reads = new Set<Declared>();
    for (const { symbol } of facts.values()) if (symbol?.kind === 'parameter' && symbol.declaration) reads.add(symbol.declaration);
    for (const { functions } of model.fragments)
        for (const f of functions)
            if (!invalid(f.expr))
                for (const p of f.params)
                    if (!reads.has(p)) findings.push({ code: 'M063', at: p.nameAt, message: `Function '${f.name}' never reads parameter '${p.name}'.` });

    const failed = new Set<Site>();
    for (const { code, at, message } of findings) {
        if (code === 'M061') {
            if (failed.has(at)) continue;
            failed.add(at);
            rules.error(code, message, at);
        } else rules.warning(code, message, at);
    }
}
