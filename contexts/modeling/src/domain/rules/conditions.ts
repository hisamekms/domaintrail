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
    type FunctionDecl,
    type InvariantDecl,
    type KindDecl,
    type Site,
    type SourceModel,
    type StateDecl,
} from '../source-model.js';
import { isBool } from '../types.js';
import { checkCommandConditions } from './command-conditions.js';
import { contradiction, minimize, ProofBudget, withinBudget, type Condition } from './condition-proof.js';
import { guardFacts, nonZeroKey, pathOf } from './expression-guards.js';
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

const isLogical = (expr: Expr): boolean => expr.k === 'binary' && (expr.op === 'and' || expr.op === 'or' || expr.op === 'implies');

/** A warning should never invite removal of a guard that the type checker uses. */
function neededGuards(root: Visit, facts: ReadonlyMap<Expr, ExpressionFact>, budget: ProofBudget): Set<Expr> {
    const needed = new Set<Expr>();
    const values = new Map<Expr, number>();
    let presence = false;
    let division = false;
    let incomplete = false;
    const step = () => budget.spend();
    // A syntactic guard applies only to reads of the same binding, including inside lambdas and match cases.
    const guardKey = (key: string, value: number): string => `${value}:${key}`;
    function index(node: Visit): void {
        const { expr, value, children } = node;
        values.set(expr, value.id);
        if (expr.k === 'exists') presence = true;
        if (expr.k === 'binary' && expr.op === '/') division = true;
        if (node.incomplete) incomplete = true;
        for (const { visit } of children) index(visit);
    }

    function reads(node: Visit, candidates: ReadonlyMap<string, Expr>, needsValue = true): void {
        step();
        const { expr, value, children } = node;
        const type = facts.get(expr)?.type;
        if (needsValue && type && type.k !== 'opt') {
            const path = pathOf(expr);
            const guard = path && candidates.get(guardKey(path, value.id));
            if (guard) needed.add(guard);
        }
        if (expr.k === 'exists') return;
        if (expr.k === 'binary' && expr.op === '/') {
            const divisor = children[1]?.visit;
            if (divisor && divisor.expr.k !== 'int' && divisor.expr.k !== 'decimal') {
                const guard = candidates.get(guardKey(nonZeroKey(divisor.expr), divisor.value.id));
                if (guard) needed.add(guard);
            }
        }
        const optionalEquality = expr.k === 'binary' && (expr.op === '==' || expr.op === '!=');
        for (const { visit } of children) reads(visit, candidates, !optionalEquality);
    }

    function inspect(node: Visit, known: ReadonlySet<string>): void {
        step();
        const test = (node.expr.k === 'conditional' || isLogical(node.expr)) && node.children[0]?.visit;
        for (const edge of node.children) {
            if (!test || !edge.when) {
                inspect(edge.visit, known);
                continue;
            }
            const candidates = new Map<string, Expr>();
            for (const guard of guardFacts(test.expr, edge.when.holds, step)) {
                const value = values.get(guard.operand);
                if (value === undefined) continue;
                const key = guardKey(guard.key, value);
                if (!known.has(key) && !candidates.has(key)) candidates.set(key, guard.test);
            }
            if (candidates.size) reads(edge.visit, candidates);
            inspect(edge.visit, candidates.size ? new Set([...known, ...candidates.keys()]) : known);
        }
    }

    // Protect the Boolean structure that carries a required fact while still checking each of its other operands.
    function protect({ expr, children }: Visit, conservative: boolean): boolean {
        const protectedChildren = children.map(({ visit }) => protect(visit, conservative));
        const structure = expr.k === 'not' || isLogical(expr);
        if (structure && protectedChildren.some(Boolean)) needed.add(expr);
        if (conservative && !structure) {
            // An incomplete scan cannot certify removal of a potential guard.
            const potential =
                ((presence || incomplete) && expr.k === 'exists') ||
                ((division || incomplete) && expr.k === 'binary' && (guardFacts(expr, true).length || guardFacts(expr, false).length));
            if (potential) needed.add(expr);
        }
        return needed.has(expr);
    }

    index(root);
    if (incomplete) protect(root, true);
    else if (presence || division) {
        const complete = withinBudget(() => {
            inspect(root, new Set());
            return true;
        });
        if (!complete || needed.size) protect(root, !complete);
    }
    return needed;
}

interface Constant {
    value: boolean;
    reasons: readonly string[];
}

function fixedValue(proof: ExpressionProof, { expr, value }: Visit, context: readonly Condition[], explanationBudget?: ProofBudget): Constant | undefined {
    const formula = proof.truth(value, brief(expr), explanationBudget ?? new ProofBudget());
    const refute = (truth: boolean) => {
        const run = () => ({ reasons: proof.refute([...context, holds(formula, truth)], explanationBudget ?? new ProofBudget()) });
        return explanationBudget ? run() : withinBudget(run);
    };
    const impossibleTrue = refute(true);
    const impossibleFalse = refute(false);
    if (!!impossibleTrue?.reasons === !!impossibleFalse?.reasons) return undefined;
    if ((!impossibleTrue || !impossibleFalse) && context.length && withinBudget(() => proof.refute(context, new ProofBudget()))) return undefined;
    return impossibleTrue?.reasons ? { value: false, reasons: impossibleTrue.reasons } : { value: true, reasons: impossibleFalse!.reasons! };
}

const along = ({ when, invariants }: Visit['children'][number], context: readonly Condition[]): readonly Condition[] =>
    when || invariants ? [...context, ...(when ? [when] : []), ...(invariants ?? [])] : context;

/** Confirm which optional inputs are already known present when the test reads them. */
function typedPresence(proof: ExpressionProof, root: Visit, context: readonly Condition[], budget: ProofBudget): Condition[] {
    const present = new Map<number, Condition>();
    function read(node: Visit): void {
        budget.spend();
        if (!present.has(node.value.id)) {
            const formula = proof.narrowedPresence(node, budget);
            if (formula !== undefined && formula !== true && proof.refute([...context, holds(formula, false)], budget))
                present.set(node.value.id, holds(formula));
        }
        const { k } = node.expr;
        const children = k === 'quantifier' || k === 'listMethod' || k === 'unique' ? node.children.slice(0, 1) : node.children;
        for (const { visit, when } of children) if (!when) read(visit);
    }
    read(root);
    return [...present.values()];
}

function expressionParts(node: Visit, op: 'and' | 'or', budget: ProofBudget): Visit[] {
    const parts: Visit[] = [];
    function collect(visit: Visit) {
        budget.spend();
        if (visit.expr.k === 'binary' && visit.expr.op === op) {
            for (const { visit: child } of visit.children) collect(child);
        } else parts.push(visit);
    }
    collect(node);
    return parts;
}

interface ConstantSubject {
    node: Visit;
    fixed: Constant;
    at: Site;
    text: string;
    chain?: { connector: 'and' | 'or'; parts: readonly Visit[]; tests: readonly Condition[] };
}

/** Select the earliest settling part, keeping only the span needed for its proof. */
function constantSubject(
    proof: ExpressionProof,
    node: Visit,
    fixed: Constant,
    context: readonly Condition[],
    skipped: (visit: Visit) => boolean,
    budget: ProofBudget,
    preceding: readonly Condition[] = [],
): ConstantSubject {
    const { expr, children } = node;
    const bare = { node, fixed, at: expr.at, text: expr.text };
    const inner = children[0]?.visit;
    if (expr.k === 'not' && inner && !skipped(inner)) {
        budget.spend();
        return constantSubject(proof, inner, { ...fixed, value: !fixed.value }, context, skipped, budget, preceding);
    }
    const op = expr.k === 'binary' ? expr.op : undefined;
    const connector = op === 'and' && !fixed.value ? 'and' : op === 'or' && fixed.value ? 'or' : undefined;
    if (!connector) return bare;

    const parts = expressionParts(node, connector, budget);
    const pass = connector === 'and';
    const candidates = parts.map((part) => withinBudget(() => holds(proof.truth(part.value, brief(part.expr), new ProofBudget(512)), pass)));
    const path = [...context, ...preceding];
    // A proof about one operand can survive an inconclusive search of the prefix that reaches it.
    for (const [i, part] of parts.entries()) {
        const test = candidates[i];
        if (!test) continue;
        if (part.expr.k === 'bool' || !skipped(part)) {
            const reasons = withinBudget(() => {
                const probe = new ProofBudget(512);
                return contradiction([test], probe) ?? proof.refute([...context, test], probe);
            });
            if (reasons) {
                const unreachable = withinBudget(() => proof.refute(path, new ProofBudget())) || withinBudget(() => proof.unreachable(path, new ProofBudget()));
                if (unreachable) break;
                return constantSubject(proof, part, { value: fixed.value, reasons }, context, skipped, budget, path.slice(context.length));
            }
        }
        path.push(test);
    }
    const tests = candidates.filter((test) => test !== undefined);
    if (tests.length !== parts.length) return bare;
    const refute = (from: number, to: number) => proof.refute([...context, ...tests.slice(from, to)], budget);
    // A prefix that settles the chain prevents later operands from being evaluated. Find the
    // earliest such prefix, then discard as much of its beginning as the proof permits.
    let start = 0;
    let end = parts.length - 1;
    while (start < end) {
        const middle = Math.floor((start + end) / 2);
        if (refute(0, middle + 1)) end = middle;
        else start = middle + 1;
    }
    start = 0;
    let last = end;
    while (start < last) {
        const middle = Math.ceil((start + last) / 2);
        if (refute(middle, end + 1)) start = middle;
        else last = middle - 1;
    }
    const reasons = refute(start, end + 1);
    const before = [...preceding, ...tests.slice(0, start)];
    const selectedPath = [...context, ...before];
    if (!reasons || (preceding.length && proof.refute(selectedPath, budget)) || proof.unreachable(selectedPath, budget)) {
        return { ...bare, chain: { connector, parts, tests } };
    }
    const narrowed = { value: fixed.value, reasons };
    const first = parts[start]!;
    if (start === end) {
        return skipped(first) && first.expr.k !== 'bool'
            ? { ...bare, chain: { connector, parts, tests } }
            : constantSubject(proof, first, narrowed, context, skipped, budget, before);
    }
    const selected = parts.slice(start, end + 1);
    const at = { ...first.expr.at, end: parts[end]!.expr.at.end };
    const whole = comparison(at.start, bare.at.start) === 0 && comparison(at.end, bare.at.end) === 0;
    return {
        node,
        fixed: narrowed,
        at,
        text: whole ? bare.text : selected.map((part) => part.expr.text).join(connector === 'and' ? ' && ' : ' || '),
        chain: { connector, parts: selected, tests: tests.slice(start, end + 1) },
    };
}

function supportingFacts(
    proof: ExpressionProof,
    fixed: Constant,
    context: readonly Condition[],
    typing: readonly Condition[],
    tests: readonly Condition[],
    budget: ProofBudget,
) {
    const available = proof.withAssumptions(context);
    if (!available.length) return [];
    const reported = new Set(fixed.reasons);
    const used = available.filter(({ reason }) => reason !== undefined && reported.has(reason));
    const required = [...typing, ...tests];
    // Check the solver's reported causes before discarding the other facts.
    const facts = used.length < available.length && contradiction([...required, ...used], budget) ? used : available;
    return minimize(required, facts, budget);
}

function factText(condition: Condition): string {
    const branch = condition.branch;
    return branch
        ? `the ${branch.earlier ? 'earlier' : 'preceding'} test ${branch.test} being ${condition.holds}`
        : (condition.reason ?? 'the branch condition');
}

function explainConstant(proof: ExpressionProof, subject: ConstantSubject, context: readonly Condition[], budget: ProofBudget): string {
    const { node, fixed, chain } = subject;
    const { expr, value } = node;
    if (expr.k === 'bool') return `the literal gives ${fixed.value}`;
    const tests = chain?.tests ?? [holds(proof.truth(value, brief(expr), budget), !fixed.value)];
    const typing = context.length ? typedPresence(proof, node, context, budget) : [];
    const facts = supportingFacts(proof, fixed, context, typing, tests, budget);
    const evidence = facts.map(factText).join(' and ');

    if (chain) {
        // A guard inside a short-circuit operand is not a typing assumption for the whole expression.
        // Keep the actual written parts, including negation, instead of describing the solver's negated query.
        const relevant = new Set(minimize([...typing, ...facts], tests, budget));
        const causes = chain.parts.filter((_, i) => relevant.has(tests[i]!));
        const names = causes.map((part) => brief(part.expr));
        if (names.length > 1) {
            const combined =
                chain.connector === 'and'
                    ? `${names.join(' and ')} cannot ${names.length === 2 ? 'both' : 'all'} hold`
                    : `${names.join(' or ')} ${evidence ? 'must hold' : 'always holds'}`;
            return `${combined}${evidence ? ` given ${evidence}` : ''}`;
        }
    }

    const inner = node.expr;
    const result = fixed.value;
    if (
        inner.k === 'match' &&
        node.children.length > 1 &&
        node.children.slice(1).every((edge) => fixedValue(proof, edge.visit, along(edge, context), budget)?.value === result)
    )
        return `every case gives ${result}${evidence ? ` given ${evidence}` : ''}`;

    const singleFact = facts.length === 1 ? facts[0] : undefined;
    const branch = singleFact?.branch;
    if (branch) {
        if (branch.earlier && !fixed.value && !singleFact.holds) return `${branch.test} comes first and already covers it`;
        if (singleFact.holds && fixed.value) return `the preceding test ${branch.test} already ensures it`;
        return `${branch.test} is ${singleFact.holds} here, so this test ${fixed.value ? 'must' : 'cannot'} hold`;
    }
    if (evidence) return fixed.value ? `${evidence} ${facts.length === 1 ? 'already ensures' : 'together ensure'} it` : `it conflicts with ${evidence}`;
    if (inner.k === 'binary' && predicateShape(inner.left) === predicateShape(inner.right)) return `both operands are ${brief(inner.left)}`;
    if (inner.k === 'range') return `the bounds ${brief(inner.lower)} and ${brief(inner.upper)} leave no other result`;
    if (inner.k === 'conditional' && inner.ifTrue.k === 'bool' && inner.ifFalse.k === 'bool' && inner.ifTrue.value === inner.ifFalse.value)
        return `both branches give ${result}`;
    if (inner.k === 'binary' && !isLogical(inner) && inner.op !== '??') return `${brief(inner.left)} and ${brief(inner.right)} always compare this way`;
    const partsInProof = [...new Set(fixed.reasons.filter((reason) => reason.startsWith("'") && reason !== brief(expr)))];
    if (inner.k === 'call') {
        const tests = partsInProof.length ? ` because ${partsInProof.join(' and ')} ${partsInProof.length === 1 ? 'fixes' : 'fix'} its result` : '';
        return `'${inner.name}' returns ${result} for these arguments${tests}`;
    }
    return partsInProof.length ? `${partsInProof.join(' and ')} ${partsInProof.length === 1 ? 'fixes' : 'fix'} the result` : `${brief(inner)} gives ${result}`;
}

function constantFindings(
    proof: ExpressionProof,
    root: Visit,
    facts: ReadonlyMap<Expr, ExpressionFact>,
    extra: readonly Condition[],
    legacyFirst: (expr: Expr) => boolean,
): Finding[] {
    const findings: Finding[] = [];
    const needed = neededGuards(root, facts, new ProofBudget());
    const skipped = ({ expr }: Visit): boolean => expr.k === 'bool' || proof.isConstantCall(expr) || legacyFirst(expr) || needed.has(expr);

    function walkEdge(node: Visit, edge: Visit['children'][number], context: readonly Condition[]): void {
        const child = edge.visit.expr;
        const op = node.expr.k === 'binary' ? node.expr.op : undefined;
        const settlingLiteral = child.k === 'bool' && (child.value ? op === 'or' : op === 'and');
        walk(edge.visit, along(edge, context), settlingLiteral);
    }

    function walkBefore(node: Visit, target: Visit, context: readonly Condition[]): void {
        if (node === target) return;
        for (const edge of node.children) {
            const next = along(edge, context);
            const { start, end } = edge.visit.expr.at;
            if (comparison(start, target.expr.at.start) <= 0 && comparison(target.expr.at.end, end) <= 0) {
                walkBefore(edge.visit, target, next);
                return;
            }
            walkEdge(node, edge, context);
        }
    }

    function walk(node: Visit, context: readonly Condition[], settlingLiteral = false): void {
        const { expr, children } = node;
        if (legacyFirst(expr)) return;
        const type = facts.get(expr)?.type;
        if (type && isBool(type) && (settlingLiteral || !skipped(node))) {
            const fixed = withinBudget(() => fixedValue(proof, node, context));
            if (fixed && !withinBudget(() => proof.unreachable(context, new ProofBudget()))) {
                const subject = withinBudget(() => constantSubject(proof, node, fixed, context, skipped, new ProofBudget())) ?? {
                    node,
                    fixed,
                    at: expr.at,
                    text: expr.text,
                };
                if (subject.node.expr.k === 'conditional') {
                    // A constant test or branch is more specific than the conditional's overall result.
                    const before = findings.length;
                    for (const edge of subject.node.children) walkEdge(subject.node, edge, context);
                    if (findings.length > before) return;
                }
                if (subject.node.expr.k === 'bool') walkBefore(node, subject.node, context);
                const why =
                    withinBudget(() => explainConstant(proof, subject, context, new ProofBudget())) ??
                    `the opposite result conflicts with ${explain(subject.fixed.reasons, 'the conditions here')}`;
                findings.push({
                    code: 'M062',
                    at: subject.at,
                    message: `Condition ${brief(subject)} is always ${subject.fixed.value} here. ${why.charAt(0).toUpperCase() + why.slice(1)}.`,
                });
                return;
            }
        }
        for (const edge of children) walkEdge(node, edge, context);
    }
    walk(root, extra);
    return findings;
}

function invariantFinding(
    group: InvariantGroup,
    facts: ReadonlyMap<Expr, ExpressionFact>,
    functions: ReadonlyMap<Declared, FunctionDecl>,
    sourceOrder: boolean,
): Finding | 'inherited' | undefined {
    const proof = new ExpressionProof(facts, functions, { sourceOrder });
    const env = proof.groupBindings(group);
    const budget = () => (sourceOrder ? undefined : new ProofBudget());
    const constraint = (expr: Expr) => holds(proof.truth(proof.lower(expr, env).value, brief(expr), budget()), true, brief(expr));
    const inherited = group.inherited.map(constraint);
    const own = group.own.map(constraint);
    const refuteInherited = () => proof.refute(inherited, budget());
    if (sourceOrder ? refuteInherited() : withinBudget(refuteInherited)) return 'inherited';
    const tests = [...inherited, ...own];
    const reasons = proof.refute(tests, budget());
    if (!reasons) return undefined;

    // The original proof determines existing diagnostics. For newly proved failures, use
    // a separate budget to verify and minimize the fast search's evidence in declaration order.
    const evidence = sourceOrder
        ? undefined
        : withinBudget(() => {
              const budget = new ProofBudget();
              const available = proof.withAssumptions(tests);
              const reported = new Set(reasons);
              const used = available.filter(({ reason }) => reason !== undefined && reported.has(reason));
              const candidates = used.length < available.length && contradiction(used, budget) ? used : available;
              return minimize([], candidates, budget);
          });
    const cause = group.own.findLast((expr, i) => (sourceOrder ? reasons.includes(brief(expr)) : evidence?.includes(own[i])));
    const cited = evidence?.flatMap(({ reason }) => (reason === undefined ? [] : [reason])) ?? reasons;
    return {
        code: 'M061',
        at: cause?.at ?? group.at,
        message: `The constraints of '${group.name}' admit no value. The contradiction follows from ${explain(cited, 'its invariants')}.`,
    };
}

/** Checks declaration constraints, expressions and the rules that run together for a command. */
export function checkConditions(model: SourceModel, facts: ReadonlyMap<Expr, ExpressionFact>, rules: RuleSink, warnOnStuckValues: boolean): void {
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
    const invalidSite = (site: Site) => errorsByFile.get(site.file)?.some((d) => touches(d, site)) ?? false;
    const invalid = (expr: Expr) => !facts.get(expr)?.type || invalidSite(expr.at);
    const legacyFirst = (expr: Expr) =>
        firstByFile.get(expr.at.file)?.some((d) => comparison(d.start, expr.at.start) <= 0 && comparison(d.end, expr.at.end) >= 0) ?? false;
    // The lowering must also avoid following an ill-typed callee or primitive constraint.
    const validFacts = new Map(facts);
    const children = new Set<Expr>();
    for (const expr of facts.keys()) for (const child of childExprs(expr)) children.add(child);
    const roots = [...facts.keys()].filter((expr) => !children.has(expr));
    for (const root of roots) if (invalid(root)) validFacts.delete(root);

    const findings: Finding[] = [];
    const functions = new Map<Declared, FunctionDecl>(model.fragments.flatMap((fragment) => fragment.functions).map((f) => [f, f] as const));
    // Free parameters keep their declared types. Establish intrinsic Boolean results before examining callers.
    const constantFunctions = new Map<FunctionDecl, boolean>();
    for (const f of functions.values()) {
        const type = validFacts.get(f.expr)?.type;
        if (!f.params.length || !type || !isBool(type)) continue;
        const fixed = withinBudget(() => {
            const proof = new ExpressionProof(validFacts, functions);
            return fixedValue(proof, proof.lower(f.expr), []);
        });
        if (fixed) constantFunctions.set(f, fixed.value);
    }
    const grouped = new Set<Expr>();
    const additionalInvariantFindings: Finding[] = [];
    const emptyAggregates = new Map<AggregateDecl, InvariantGroup[]>();
    for (const group of invariantGroups(model)) {
        for (const expr of group.own) grouped.add(expr);
        if (!group.own.length || [...group.own, ...group.inherited].some(invalid)) continue;
        const checkGroup = (sourceOrder: boolean) => withinBudget(() => invariantFinding(group, validFacts, functions, sourceOrder));
        const established = checkGroup(true);
        const empty = established ?? checkGroup(false);
        if (established && established !== 'inherited') findings.push(established);
        else if (empty && empty !== 'inherited') additionalInvariantFindings.push(empty);
        if (empty && group.aggregate) {
            const groups = emptyAggregates.get(group.aggregate) ?? [];
            groups.push(group);
            emptyAggregates.set(group.aggregate, groups);
        }
        if (empty || group.combined) continue;
        for (const expr of group.own) {
            const found = withinBudget(() => {
                const proof = new ExpressionProof(validFacts, functions, { constantFunctions });
                const env = proof.groupBindings(group);
                const inherited = group.inherited.flatMap((x) => {
                    const fact = withinBudget(() =>
                        holds(proof.truth(proof.lower(x, env).value, brief(x), new ProofBudget()), true, `enclosing invariant ${brief(x)}`),
                    );
                    return fact ? [fact] : [];
                });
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
            const proof = new ExpressionProof(validFacts, functions, { selfFields, constantFunctions });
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
    // Invariant groups can share a written constraint. Keep its established diagnostic first.
    for (const { code, at, message } of [...findings, ...additionalInvariantFindings]) {
        if (code === 'M061') {
            if (failed.has(at)) continue;
            failed.add(at);
            rules.error(code, message, at);
        } else rules.warning(code, message, at);
    }

    checkCommandConditions(
        model,
        validFacts,
        functions,
        rules,
        {
            invalidSite,
            empty: (agg, kind, state) =>
                emptyAggregates.get(agg)?.some((group) => (!group.kind || group.kind === kind) && (!group.state || group.state === state)) ?? false,
            constant: (expr, value) => {
                const declaration = expr.k === 'call' ? facts.get(expr)?.symbol?.declaration : undefined;
                const callee = declaration && functions.get(declaration);
                const constant = findings.some(({ code, at }) => code === 'M062' && (touches(at, expr.at) || (callee && touches(at, callee.expr.at))));
                if (!constant) return false;
                return (
                    withinBudget(() => {
                        const scope = facts.get(expr)?.scope;
                        const selfFields = scope?.command ? new Set(scope.fields) : undefined;
                        const proof = new ExpressionProof(validFacts, functions, { selfFields });
                        return fixedValue(proof, proof.lower(expr), [])?.value === value;
                    }) ?? false
                );
            },
        },
        warnOnStuckValues,
    );
}
