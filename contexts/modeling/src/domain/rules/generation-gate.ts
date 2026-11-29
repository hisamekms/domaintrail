import type { Diagnostic } from '@domaintrail/kernel';
import { outcomeHint, transitionText } from './outcome-hint.js';
import { RuleSink } from '../diagnostics.js';
import { commandsOf, kindsOf, invariantsOf, statesOf, type AggregateDecl, type SourceModel } from '../source-model.js';

/** Extra checks required before any generator writes a file. M029 is reserved for unexpressed decisions. */
export function generationGateDiagnostics(model: SourceModel): Diagnostic[] {
    const out: Diagnostic[] = [];
    const rules = new RuleSink(out);
    const decision = (kind: string, name: string, expr: unknown, reason: string | undefined, at: import('../source-model.js').Site): void => {
        if (expr) return;
        if (reason?.trim()) {
            rules.report('info', 'M029', `${kind} '${name}' requires a supplied external check; the annotation alone is not verification.`, at);
        } else {
            rules.error('M029', `${kind} '${name}' is not expressed in the DSL and has no @externalCheck reason.`, at);
        }
    };
    for (const el of model.elements) {
        if (el.kind === 'id' || el.kind === 'primitive') for (const i of el.invariants) decision('Invariant', i.name, i.expr, i.externalReason, i.at);
        if ('members' in el) for (const i of invariantsOf(el.members)) decision('Invariant', i.name, i.expr, i.externalReason, i.at);
        if (el.kind === 'union')
            for (const variant of el.variants) for (const i of invariantsOf(variant.members)) decision('Invariant', i.name, i.expr, i.externalReason, i.at);
        if (el.kind !== 'aggregate') continue;
        const agg: AggregateDecl = el;
        for (const s of statesOf(agg)) for (const i of invariantsOf(s.members)) decision('Invariant', i.name, i.expr, i.externalReason, i.at);
        const groups = kindsOf(agg);
        for (const c of commandsOf(agg)) {
            for (const r of c.requirements) decision('Requirement', r.name, r.expr, r.externalReason, r.at);
            const outcomes = [...c.outcomes, ...groups.flatMap((g) => g.cases.filter((x) => x.command.text === c.name).flatMap((x) => x.outcomes))];
            for (const o of outcomes) if (o.select?.text !== undefined) decision('Choice rule', o.name, o.select.expr, o.select.externalReason, o.select.at);
            // M030 gives the same conversion for commands in aggregates with kinds.
            if (groups.length) continue;
            const branching = c.transitions.find((t) => new Set(t.to.map((r) => r.text)).size > 1);
            if (branching)
                rules.error(
                    'M029',
                    `Transition '${transitionText(branching)}' of command '${c.name}' has several target states; generation needs named outcomes with choice rules to tell which one applies.`,
                    c.transitions[0]!.at,
                    outcomeHint(agg, c, false),
                );
        }
        for (const g of groups) for (const c of g.cases) for (const r of c.requirements) decision('Requirement', r.name, r.expr, r.externalReason, r.at);
    }
    return out;
}
