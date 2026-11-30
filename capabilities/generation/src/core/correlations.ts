import { elementOf, elementsIn, type DomainModel, type PolicyBindingModel } from '@domaintrail/modeling';
import { camel } from '@domaintrail/kernel';

export interface CorrelationLookup {
    readonly name: string;
    readonly aggregate: string;
    readonly field: string;
    readonly keyAggregate: string;
    readonly toOne: boolean;
}

/** The handler supplies every parameter that an accepting creation outcome can use. */
export const factoryParameterNames = (binding: PolicyBindingModel): string[] => [...new Set(binding.factory?.parameters.map(({ parameter }) => parameter))];

function plural(name: string): string {
    if (/[b-df-hj-np-tv-z]y$/i.test(name)) return `${name.slice(0, -1)}ies`;
    if (/(s|x|ch|sh)$/i.test(name)) return `${name}es`;
    return `${name}s`;
}

/** One lookup per target field, shared by all policies that route through it. */
export function correlationLookups(model: DomainModel, ctx: string): Map<string, CorrelationLookup> {
    const byTarget = new Map<string, CorrelationLookup>();
    const byPolicy = new Map<string, CorrelationLookup>();
    const names = new Set<string>();
    for (const policy of elementsIn(model, ctx)) {
        if (policy.kind !== 'policy') continue;
        const { aggregate, binding } = policy.policy;
        const route = binding.route;
        if (!route || binding.status === 'factory') continue;
        const target = elementOf(model, aggregate);
        if (target?.kind !== 'aggregate') continue;
        const field = route.targetField;
        const key = `${aggregate}.${field}`;
        let lookup = byTarget.get(key);
        if (!lookup) {
            const base = `${plural(camel(target.name))}By${field.charAt(0).toUpperCase() + field.slice(1)}`;
            let name = base;
            for (let suffix = 2; names.has(name); suffix++) name = `${base}${suffix}`;
            names.add(name);
            lookup = {
                name,
                aggregate,
                field,
                keyAggregate: route.aggregate,
                toOne: field === 'id' || target.fields.some((f) => f.name === field && f.unique),
            };
            byTarget.set(key, lookup);
        }
        byPolicy.set(policy.id, lookup);
    }
    return byPolicy;
}
