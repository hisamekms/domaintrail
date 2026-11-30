import type { RuleSink } from '../diagnostics.js';
import type { DomainModel } from '../model.js';
import { isShared, statesOf, type AggregateDecl, type CommandDecl, type PolicyDecl, type SourceModel } from '../source-model.js';
import { policyQuestions } from './policy-questions.js';

/**
 * M023: policies (`policy Name when Event -> Aggregate.command`). That the event, the aggregate (of the policy's own
 * context) and the command exist is reported from linking (see `policyLink` in analyze.ts); this checks what linking
 * cannot:
 *   - the event is not of a shared context (a shared context has no events, see M014)
 *   - (warning) two policies of a context state the same reaction (the same event and command)
 * A policy in a shared context is reported by M014, a repeated name by M002.
 */
export function checkPolicies(model: SourceModel, rules: RuleSink): void {
    const seen = new Map<string, PolicyDecl>();
    for (const policy of model.elements) {
        if (policy.kind !== 'policy') continue;
        const event = policy.event.target;
        if (event && event.kind === 'event' && isShared(model, event.context)) {
            rules.error(
                'M023',
                `Policy '${policy.name}' reacts to '${event.context}.${event.name}' of shared context '${event.context}', which cannot hold events.`,
                policy.event.at,
            );
        }
        const agg = policy.aggregate.target;
        const command = policy.command.target;
        if (!event || !agg || agg.kind !== 'aggregate' || !command) continue;
        const key = `${policy.context}|${event.context}.${event.name}|${agg.name}.${command.name}`;
        const prev = seen.get(key);
        if (prev) {
            rules.warning(
                'M023',
                `Policy '${policy.name}' states the same reaction as '${prev.name}': when '${policy.event.text}', '${agg.name}.${command.name}'.`,
                policy.nameAt,
                `remove one of them, or merge their descriptions`,
            );
        } else {
            seen.set(key, policy);
        }
    }
}

/** Validate answer declarations against the questions the typed model raises. */
export function checkPolicyAnswers(source: SourceModel, model: DomainModel, rules: RuleSink): void {
    const questions = new Set(policyQuestions(model).map(({ policy, after }) => `${policy}.${after}`));
    for (const policy of source.elements) {
        if (policy.kind !== 'policy') continue;
        const seen = new Set<string>();
        for (const { command, resolution } of policy.answers) {
            const name = command.text;
            if (seen.has(name)) {
                rules.error('M034', `Policy '${policy.name}' already answers after '${name}'.`, command.at);
                continue;
            }
            seen.add(name);
            if (resolution.kind === 'compensate') {
                if (!resolution.policy.target) continue; // M035 from linking
                if (resolution.policy.target === policy) {
                    rules.error('M035', `Policy '${policy.name}' cannot compensate for itself.`, resolution.policy.at, 'name another policy');
                    continue;
                }
            } else if (!resolution.reason.trim()) {
                rules.error('M036', `Policy '${policy.name}' needs a non-empty reason after '${name}'.`, resolution.at);
                continue;
            }
            if (!command.target || !policy.command.target || !policy.aggregate.target) continue;
            if (!questions.has(`${policy.context}.${policy.name}.${name}`)) {
                rules.warning(
                    'M037',
                    `Policy '${policy.name}' has no question after '${name}'.`,
                    command.at,
                    `remove this answer. ${noQuestionReason(policy, command.target, policy.aggregate.target)}`,
                );
            }
        }
    }
}

function noQuestionReason(policy: PolicyDecl, command: CommandDecl, aggregate: AggregateDecl): string {
    if (command.name === policy.command.text) return 'Repeated delivery of the same command is a delivery concern';
    if (command.factory) return 'The competing command is a create command';
    if (!statesOf(aggregate).length) return 'The target aggregate has no states';
    if (!policy.event.target) return 'The triggering event does not resolve';
    if (policy.command.target?.factory) return 'The policy runs a create command';
    return "The command has no transition that leaves the policy command's accepted states";
}
