import { camel } from '@domaintrail/kernel';
import { lifecyclesOf } from '../lifecycle.js';
import { emitApplies } from '../model.js';
import {
    commonFields,
    commandsOf,
    fieldsOf,
    includedFields,
    kindFields,
    kindsOf,
    statesOf,
    type AggregateDecl,
    type CommandDecl,
    type Expr,
    type InitialMemberDecl,
    type TransitionDecl,
} from '../source-model.js';
import { multiplicityText } from '../types.js';

const names = (refs: readonly { text: string }[]): string[] => [...new Set(refs.map((r) => r.text))];

const arrow = (from: readonly string[], to: readonly string[]): string => `${from.length ? `${from.join(' | ')} ` : ''}-> ${to.join(' | ')}`;

export const transitionText = (transition: TransitionDecl): string =>
    arrow(
        transition.from.map((r) => r.text),
        transition.to.map((r) => r.text),
    );

/** A state match must name only the states in scope after the shorthand is split. */
function contractText(expr: Expr, states: ReadonlySet<string>, from: readonly string[], to: string): string {
    const text = expr.source ?? expr.text;
    if (!expr.stateMatches) return text;
    const matches = expr.stateMatches.filter((m) => m.cases.every((c) => c.names.every((name) => states.has(name))));
    const render = (start: number, end: number, sources: readonly string[]): string => {
        let cursor = start;
        let result = '';
        for (const { frame, cases } of matches) {
            const first = cases[0]!.start;
            const last = cases.at(-1)!.end;
            if (first < cursor || last > end) continue;
            const allowed = frame === 'after' ? [to] : sources;
            const retained = cases.flatMap((c) => {
                const names = c.names.filter((name) => allowed.includes(name));
                if (!names.length) return [];
                const label = names.length === c.names.length ? text.slice(c.start, c.namesEnd) : names.join(' | ');
                return [{ ...c, text: label + render(c.namesEnd, c.end, frame === 'before' ? names : sources) }];
            });
            if (!retained.length) continue;
            result += text.slice(cursor, first);
            result += retained
                .map((c, i) => (i === 0 ? '' : retained.length === cases.length ? text.slice(retained[i - 1]!.end, c.start) : ', ') + c.text)
                .join('');
            cursor = last;
        }
        return result + text.slice(cursor, end);
    };
    return render(0, text.length, from);
}

function missingInitials(agg: AggregateDecl, cmd: CommandDecl): string[] {
    const declared = new Set(agg.members.filter((m) => m.kind === 'initial').map((m) => m.name));
    const added: InitialMemberDecl[] = [];
    const add = (state: InitialMemberDecl['state']) => {
        if (declared.has(state.text) || !state.target) return;
        declared.add(state.text);
        added.push({ kind: 'initial', name: state.text, state, at: state.at });
    };
    for (const factory of commandsOf(agg).filter((c) => c.factory)) {
        for (const t of factory.transitions) for (const target of t.to) add(target);
        for (const o of factory.outcomes) add(o.to);
    }
    // Preserve each legacy source as an available input when it has no path from the starting states.
    const reachableStates = (): Set<string> =>
        declared.size ? new Set(lifecyclesOf({ ...agg, members: [...agg.members, ...added] }, true)[0]?.validStates) : new Set();
    let reachable = reachableStates();
    for (const source of cmd.transitions.flatMap((t) => t.from)) {
        if (reachable.has(source.text) || !source.target) continue;
        add(source);
        reachable = reachableStates();
    }
    return added.map((m) => m.name);
}

/** Convert the whole shorthand tail. Target fields and event filters can differ between outcomes. */
export function outcomeHint(agg: AggregateDecl, cmd: CommandDecl, hasKinds: boolean): string {
    const events = cmd.emits.map((e) => ({
        text: `${e.event.text}${multiplicityText(e.multiplicity)}`,
        when: e.when && { from: names(e.when.from), to: names(e.when.to) },
    }));
    const commandOutcomes = (keepsState: boolean) =>
        cmd.transitions.flatMap((t) => {
            const sources = names(t.from);
            const targets = new Map((keepsState ? t.from : t.to).map((r) => [r.text, r.target]));
            return [...targets].flatMap(([to, state]) => {
                const emitsBySource = new Map<string, string[]>();
                const outcomeSources = keepsState ? [to] : sources;
                for (const source of outcomeSources.length ? outcomeSources : [undefined]) {
                    const emits = events
                        .filter((e) => emitApplies(e, source, to))
                        .map((e) => e.text)
                        .join(', ');
                    const from = emitsBySource.get(emits) ?? [];
                    if (source !== undefined) from.push(source);
                    emitsBySource.set(emits, from);
                }
                return [...emitsBySource].map(([emits, from]) => ({ from, to, state, emits, choice: !keepsState && targets.size > 1 }));
            });
        });
    const outcomes = commandOutcomes(false);
    const states = statesOf(agg);
    const stateNames = new Set(states.map((s) => s.name));
    const commonChanges = new Set(
        [
            ...commonFields(agg),
            ...includedFields(agg).map(({ field }) => field),
            ...kindsOf(agg)
                .filter((k) => k.name === cmd.ofKind)
                .flatMap(kindFields),
        ].map((f) => f.name),
    );
    const stateChanges = new Set(states.flatMap((s) => fieldsOf(s.members).map((f) => f.name)));
    const renderBody = (entries: typeof outcomes): string[] => {
        const targetCounts = new Map<string, number>();
        for (const { to } of entries) targetCounts.set(to, (targetCounts.get(to) ?? 0) + 1);
        const usedNames = new Set<string>();
        const body = ['{', ...cmd.requirements.flatMap((r) => [...(r.doc?.split('\n').map((line) => `  /// ${line}`) ?? []), `  ${r.source}`])];
        for (const { from, to, state, choice, emits } of entries) {
            const base =
                (targetCounts.get(to) ?? 0) > 1 && from.length ? `${camel(from[0]!)}To${to}` : from.length === 1 && from[0] === to ? `keep${to}` : `to${to}`;
            let name = base;
            for (let suffix = 2; usedNames.has(name); suffix++) name = `${base}${suffix}`;
            usedNames.add(name);
            const targetFields = new Set(state ? fieldsOf(state.members).map((f) => f.name) : []);
            const changes = cmd.changes
                .filter((c) => !stateChanges.has(c.name) || commonChanges.has(c.name) || targetFields.has(c.name))
                .map((c) => (c.value ? `${c.name} = ${contractText(c.value, stateNames, from, to)}` : c.name));
            body.push(`  outcome ${name}: ${arrow(from, [to])}${choice ? ' select { … }' : ''}`);
            if (changes.length) body.push(`    changes ${changes.join(', ')}`);
            if (emits) body.push(`    emits ${emits}`);
            if (cmd.ensures) body.push(`    ensures { ${contractText(cmd.ensures, stateNames, from, to)} }`);
        }
        if (cmd.errors.length) body.push(`  errors ${names(cmd.errors).join(', ')}`);
        body.push('}');
        return body;
    };

    const keepState =
        !cmd.factory &&
        cmd.transitions.every((t) => {
            const from = names(t.from);
            const to = names(t.to);
            return (hasKinds || from.length === to.length) && to.every((target) => from.includes(target));
        });
    const hasChoice = outcomes.some((o) => o.choice);
    const tail = `replace the command's transitions, requires, changes and emits${cmd.ensures || cmd.errors.length ? ' (and any ensures and errors)' : ''} with this body`;
    const hint: string[] = [];
    if (keepState && hasChoice) {
        if (hasKinds) {
            hint.push('if no state changes:', ...renderBody(commandOutcomes(true)), 'otherwise:');
        } else {
            const keepTransitions = cmd.transitions.flatMap((t) => names(t.from).map((state) => arrow([state], [state])));
            hint.push(`if no state changes: '${keepTransitions.join(', ')}'; otherwise use named outcomes:`);
        }
    }
    hint.push(`${tail}${hasChoice ? ' and replace each … with the condition for that outcome' : ''}:`, ...renderBody(outcomes));
    if (!hasKinds) {
        const missing = missingInitials(agg, cmd);
        if (missing.length) hint.push('add these declarations to the aggregate:', ...missing.map((state) => `  initial ${state}`));
    }
    return [...hint, 'see: dt guide kinds'].join('\n');
}
