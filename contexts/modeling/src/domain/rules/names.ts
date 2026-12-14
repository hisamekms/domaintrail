import type { RuleSink } from '../diagnostics.js';
import {
    commandsOf,
    kindFields,
    kindsOf,
    commonFields,
    duplicates,
    fieldsOf,
    invariantsOf,
    statesOf,
    type AggregateDecl,
    type Declared,
    type SourceModel,
} from '../source-model.js';

/** M002: names are unique within their scope, including generated invariants of IDs and primitives. */
export function checkNames(model: SourceModel, rules: RuleSink): void {
    for (const dups of duplicates(model)) {
        const [first, ...rest] = dups;
        for (const d of rest) {
            rules.error('M002', `'${first.context}.${d.name}' is already declared in context '${first.context}'.`, d.nameAt);
        }
    }

    checkFunctionNames(model, rules);

    for (const el of model.elements) {
        if (el.kind === 'aggregate') {
            checkAggregate(el, rules);
        } else if (el.kind === 'enum') {
            unique(el.values, (v) => `Enum value '${v.name}' is declared more than once in '${el.name}'.`, rules);
        } else if (el.kind === 'union') {
            unique(el.variants, (v) => `Variant '${v.name}' is declared more than once in '${el.name}'.`, rules);
            for (const v of el.variants) {
                unique(fieldsOf(v.members), (f) => `Field '${f.name}' is declared more than once in variant '${el.name}.${v.name}'.`, rules);
                unique(invariantsOf(v.members), (i) => `Invariant '${i.name}' is declared more than once in variant '${el.name}.${v.name}'.`, rules);
            }
        } else if (el.kind === 'id' || el.kind === 'primitive') {
            const generated = el.base === 'UUID' ? 'uuid' : el.base === 'Int' ? 'integer' : undefined;
            for (const i of el.invariants) {
                if (!generated || i.name !== generated) continue;
                const hint = `rename the invariant: '${generated}' is the generated check that the value is ${el.base === 'UUID' ? 'a UUID' : 'an integer'}`;
                rules.error('M002', `Invariant '${i.name}' of '${el.name}' clashes with the invariant generated for its base '${el.base}'.`, i.nameAt, hint);
            }
        } else if ('members' in el) {
            const members = el.members;
            unique(fieldsOf(members), (f) => `Field '${f.name}' is declared more than once in '${el.name}'.`, rules);
            unique(invariantsOf(members), (i) => `Invariant '${i.name}' is declared more than once in '${el.name}'.`, rules);
        }
    }
}

/**
 * A function's name is unique in its context, among its functions and its elements (they share the ID form
 * `Sales.discounted`, ADR 0040), and its parameters' names among them.
 */
function checkFunctionNames(model: SourceModel, rules: RuleSink): void {
    const seen = new Set<string>();
    for (const f of model.fragments.flatMap((c) => c.functions)) {
        if (seen.has(f.id)) rules.error('M002', `Function '${f.name}' is declared more than once in context '${f.context}'.`, f.nameAt);
        else if (model.byName.has(f.id))
            rules.error('M002', `Function '${f.name}' has the name of '${f.id}', declared in context '${f.context}'.`, f.nameAt, `rename the function`);
        seen.add(f.id);
        unique(f.params, (p) => `Parameter '${p.name}' is declared more than once in function '${f.name}'.`, rules);
    }
}

function checkAggregate(agg: AggregateDecl, rules: RuleSink): void {
    const common = commonFields(agg);
    unique(common, (f) => `Field '${f.name}' is declared more than once in '${agg.name}'.`, rules);
    const commonNames = new Set(common.map((f) => f.name));

    const states = statesOf(agg);
    unique(states, (s) => `State '${s.name}' is declared more than once in '${agg.name}'.`, rules);
    for (const s of states) {
        const fields = fieldsOf(s.members);
        unique(fields, (f) => `Field '${f.name}' is declared more than once in state '${s.name}'.`, rules);
        for (const f of fields) {
            if (commonNames.has(f.name)) {
                rules.error('M002', `Field '${f.name}' of state '${s.name}' shadows the common field of '${agg.name}'.`, f.nameAt);
            }
        }
    }

    // kinds (ADR 0037): distinct names; their fields neither repeat nor shadow a common or a state's field
    const kinds = kindsOf(agg);
    unique(kinds, (k) => `Kind '${k.name}' is declared more than once in '${agg.name}'.`, rules);
    const stateFieldNames = new Set(states.flatMap((s) => fieldsOf(s.members).map((f) => f.name)));
    for (const k of kinds) {
        const fields = kindFields(k);
        unique(fields, (f) => `Field '${f.name}' is declared more than once in kind '${k.name}'.`, rules);
        for (const f of fields) {
            if (commonNames.has(f.name)) rules.error('M002', `Field '${f.name}' of kind '${k.name}' shadows the common field of '${agg.name}'.`, f.nameAt);
            else if (stateFieldNames.has(f.name))
                rules.error('M002', `Field '${f.name}' of kind '${k.name}' has the name of a field of a state of '${agg.name}'.`, f.nameAt);
        }
    }

    const invariants = [...invariantsOf(agg.members), ...states.flatMap((s) => invariantsOf(s.members)), ...kinds.flatMap((k) => invariantsOf(k.members))];
    unique(invariants, (i) => `Invariant '${i.name}' is declared more than once in '${agg.name}'.`, rules);

    const commands = commandsOf(agg);
    unique(commands, (c) => `Command '${c.name}' is declared more than once in '${agg.name}'.`, rules);
    unique(agg.lifecycleRules, (r) => `Lifecycle rule '${r.name}' is declared more than once in '${agg.name}'.`, rules);
    for (const c of commands) {
        unique(c.params, (p) => `Parameter '${p.name}' is declared more than once in command '${c.name}'.`, rules);
        unique(c.requirements, (r) => `Requirement '${r.name}' is declared more than once in command '${c.name}'.`, rules);
        for (const g of kindsOf(agg))
            for (const section of g.cases.filter((x) => x.command.text === c.name))
                unique(section.requirements, (r) => `Requirement '${r.name}' is declared more than once in 'on ${c.name}'.`, rules);
        const names = c.changes.map((ch) => ch.name);
        c.changes.forEach((ch, i) => {
            if (names.indexOf(ch.name) < i) rules.error('M002', `Field '${ch.name}' is listed more than once in 'changes' of command '${c.name}'.`, ch.at);
        });
    }
}

function unique<T extends Declared>(items: readonly T[], message: (dup: T) => string, rules: RuleSink): void {
    const seen = new Set<string>();
    for (const item of items) {
        if (!item.name) continue;
        if (seen.has(item.name)) rules.error('M002', message(item), item.nameAt);
        seen.add(item.name);
    }
}
