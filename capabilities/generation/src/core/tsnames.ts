// The generator's check of the `.dt` sources (ADR 0027, Modeling: the TypeScript name check is generation's, and the
// project analysis runs it): what `generateTypeScript` would write must not collide. It reads Modeling's model as
// written (`DomainAnalysis.sourceModel`) and reports through its `RuleSink`.
import { RuleSink, semanticIROf, written, type DomainAnalysis, type SourceModel } from '@domaintrail/modeling';
import type { Diagnostic } from '@domaintrail/kernel';
import { EVENT_TAG, RUNTIME_NAMES, TS_RESERVED, aggregateParamName, commandTypeName, generatedNames } from './naming.js';
import { ruleCommandCatalogs } from './rules.js';
import { correlationLookups } from './correlations.js';
import { policyModes, type ResolvedGenerationConfig } from './config.js';

/**
 * The generator's checks over Modeling's analysis of the `.dt` sources (M011), once they parse (none before): what the
 * project analysis adds to Modeling's diagnostics.
 */
export function checkGeneratedNames(
    domain: Pick<DomainAnalysis, 'syntaxOk' | 'sourceModel' | 'model' | 'expressionFacts'>,
    config?: Pick<ResolvedGenerationConfig, 'tsPolicies' | 'tsTests'>,
): Diagnostic[] {
    if (!domain.syntaxOk || !domain.sourceModel) return [];
    const rules = new RuleSink();
    const model = domain.model;
    const contexts = domain.sourceModel.contexts;
    const modes = config?.tsTests ? policyModes(config, contexts) : {};
    const correlatedContexts = new Set(contexts.filter((ctx) => modes[ctx] === 'required' && model && correlationLookups(model, ctx).size > 0));
    const refusals = model?.elements.some((element) => element.kind === 'rule' && element.rule.clauses.some(({ form }) => form === 'never'))
        ? ruleCommandCatalogs(model, semanticIROf(domain)).refusals
        : new Map<string, string[]>();
    checkTsNames(domain.sourceModel, rules, correlatedContexts, refusals);
    return rules.items;
}

/** M011: generated TypeScript names do not collide. */
function checkTsNames(model: SourceModel, rules: RuleSink, correlatedContexts: ReadonlySet<string>, refusals: ReadonlyMap<string, readonly string[]>): void {
    const contexts = model.contexts;
    for (const ctx of contexts) {
        const taken = new Map<string, string>();
        for (const n of RUNTIME_NAMES) taken.set(n, 'the domaintrail runtime');
        for (const other of contexts) if (other !== ctx) taken.set(other, `the import of context '${other}'`);

        for (const g of generatedNames(model, ctx, correlatedContexts.has(ctx), refusals)) {
            if (TS_RESERVED.has(g.name)) {
                rules.error('M011', `Generated TypeScript name '${g.name}' (${g.origin}) is a reserved word.`, g.at);
                continue;
            }
            const prev = taken.get(g.name);
            if (prev) {
                rules.error('M011', `Generated TypeScript name '${g.name}' for ${g.origin} collides with ${prev}.`, g.at);
            } else {
                taken.set(g.name, g.origin);
            }
        }
    }

    const events = model.elements.filter((el): el is written.EventDecl => el.kind === 'event');
    const errors = model.elements.filter((el): el is written.ErrorDecl => el.kind === 'error');
    for (const el of [...events, ...errors]) {
        const kind = el.kind;
        for (const f of el.members) {
            if (f.name === EVENT_TAG) {
                rules.error('M011', `Field '${EVENT_TAG}' is reserved for the discriminant of generated ${kind} types.`, f.nameAt);
            }
        }
        for (const { field, fieldSet } of written.includedFields(el)) {
            if (field.name !== EVENT_TAG) continue;
            const at = el.fieldSets.find((r) => r.target === fieldSet)!.at;
            rules.error('M011', `Field '${EVENT_TAG}' of field set '${fieldSet.name}' is reserved for the discriminant of generated ${kind} types.`, at);
        }
    }

    for (const agg of model.elements.filter((el): el is written.AggregateDecl => el.kind === 'aggregate')) {
        const self = aggregateParamName(agg);
        for (const cmd of written.commandsOf(agg)) {
            for (const p of cmd.params) {
                if (TS_RESERVED.has(p.name)) {
                    rules.error('M011', `Parameter name '${p.name}' is a reserved word in TypeScript.`, p.nameAt);
                } else if (!cmd.factory && p.name === self) {
                    rules.error('M011', `Parameter '${p.name}' of ${commandTypeName(agg, cmd)} collides with the aggregate parameter '${self}'.`, p.nameAt);
                }
            }
            // The events of a command's success value are keyed by qualified name.
            const keys = new Set<string>();
            for (const e of cmd.emits) {
                const ev = e.event.target;
                if (!ev) continue;
                const qname = `${ev.context}.${ev.name}`;
                if (keys.has(qname)) {
                    rules.error(
                        'M011',
                        `Event '${qname}' is listed more than once in 'emits' of '${agg.name}.${cmd.name}'; the events of its result are keyed by qualified name.`,
                        e.event.at,
                        `list it once, with a multiplicity such as '${qname}[1..*]' or '${qname}?'`,
                    );
                } else {
                    keys.add(qname);
                }
            }
        }
    }
}
