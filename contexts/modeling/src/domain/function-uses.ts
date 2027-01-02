import type { Location } from '@domaintrail/kernel';
import { childExprs, type ExpressionFact } from './rules/expressions.js';
import {
    commonCommandsOf,
    invariantsOf,
    kindsOf,
    primitiveInvariants,
    statesOf,
    type CommandCaseDecl,
    type CommandDecl,
    type AggregateMember,
    type Expr,
    type SourceModel,
} from './source-model.js';

interface DirectUse {
    kind: 'requires' | 'select' | 'changes' | 'ensures' | 'invariant' | 'function' | 'rule';
    owner: string;
    name: string;
    location: Location;
}

export interface FunctionUse extends DirectUse {
    /** The intervening functions, from the one that calls the queried function to the one the owner calls. */
    path: string[];
}

/** Collect callers using the resolved expression references already recorded by model analysis. */
export function functionUses(model: SourceModel, facts: ReadonlyMap<Expr, ExpressionFact>, target: string): FunctionUse[] {
    const callers = new Map<string, { root: Expr; use: DirectUse }[]>();
    const add = (root: Expr | undefined, kind: DirectUse['kind'], owner: string, name: string): void => {
        if (!root) return;
        const found = new Set<string>();
        const visit = (expr: Expr): void => {
            const symbol = facts.get(expr)?.symbol;
            if (expr.k === 'call' && symbol?.kind === 'function' && symbol.id && !found.has(symbol.id)) {
                found.add(symbol.id);
                const { file, start, end } = expr.nameAt;
                const uses = callers.get(symbol.id) ?? [];
                uses.push({ root, use: { kind, owner, name, location: { file, line: start.line, endLine: end.line } } });
                callers.set(symbol.id, uses);
            }
            childExprs(expr).forEach(visit);
        };
        visit(root);
    };
    const invariants = (owner: string, members: readonly AggregateMember[], prefix = ''): void => {
        for (const inv of invariantsOf(members)) add(inv.expr, 'invariant', owner, `${prefix}${inv.name}`);
    };
    const command = (owner: string, body: CommandDecl | CommandCaseDecl, prefix = ''): void => {
        for (const req of body.requirements) add(req.expr, 'requires', owner, `${prefix}${req.name}`);
        if ('changes' in body) {
            for (const change of body.changes) add(change.value, 'changes', owner, `${prefix}${change.name}`);
            add(body.ensures, 'ensures', owner, `${prefix}ensures`);
        }
        for (const outcome of body.outcomes) {
            const name = `${prefix}${outcome.name}`;
            add(outcome.select?.expr, 'select', owner, name);
            for (const change of outcome.changes) add(change.value, 'changes', owner, `${name}.${change.name}`);
            add(outcome.ensures, 'ensures', owner, name);
        }
    };
    for (const el of model.elements) {
        switch (el.kind) {
            case 'aggregate':
                invariants(el.id, el.members);
                for (const state of statesOf(el)) invariants(`${el.id}.${state.name}`, state.members);
                for (const cmd of commonCommandsOf(el)) command(`${el.id}.${cmd.name}`, cmd);
                for (const kind of kindsOf(el)) {
                    const prefix = `${kind.name}.`;
                    invariants(el.id, kind.members, prefix);
                    for (const member of kind.members) if (member.kind === 'command') command(`${el.id}.${member.name}`, member, prefix);
                    for (const branch of kind.cases) command(`${el.id}.${branch.command.text}`, branch, prefix);
                }
                break;
            case 'valueObject':
            case 'entity':
                invariants(el.id, el.members);
                break;
            case 'union':
                for (const variant of el.variants) invariants(`${el.id}.${variant.name}`, variant.members);
                break;
            case 'primitive':
            case 'id':
                for (const inv of primitiveInvariants(el)) add(inv.expr, 'invariant', el.id, inv.name);
                break;
            case 'rule':
                for (const clause of el.clauses) add(clause.form === 'allow' ? clause.guard : clause.body, 'rule', el.id, clause.form);
                break;
        }
    }
    for (const fragment of model.fragments) for (const fn of fragment.functions) add(fn.expr, 'function', fn.id, fn.name);

    // Breadth first: keep the direct use or one shortest path to each clause or function.
    const uses: FunctionUse[] = [];
    const seen = new Set<Expr>();
    const visited = new Set([target]);
    const queue = [{ fn: target, path: [] as string[] }];
    for (const { fn, path } of queue) {
        for (const { root, use } of callers.get(fn) ?? []) {
            if (path.length && use.kind === 'function' && use.owner === target) continue;
            if (!seen.has(root)) {
                seen.add(root);
                uses.push({ ...use, path });
            }
            if (use.kind === 'function' && !visited.has(use.owner)) {
                visited.add(use.owner);
                queue.push({ fn: use.owner, path: [...path, use.owner] });
            }
        }
    }
    return uses;
}
