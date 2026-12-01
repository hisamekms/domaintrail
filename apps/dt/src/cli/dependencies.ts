import { isDeepStrictEqual } from 'node:util';
import { dependencyCommandName, ruleCommandCatalogs, type Dependency, type DependencyEntry } from '@domaintrail/generation';
import { semanticIROf, type DomainAnalysis, type DomainModel } from '@domaintrail/modeling';

type Model = Pick<DomainAnalysis, 'sourceModel' | 'expressionFacts'> & { model: DomainModel };
type Lang = 'en' | 'ja';

export function dependencyCatalog(analysis: Model, enabled?: boolean): ReadonlyMap<string, Dependency[]> {
    return enabled && analysis.sourceModel ? ruleCommandCatalogs(analysis.model, semanticIROf(analysis), true).dependencies : new Map();
}

export type DependencyChange = {
    kind: 'dependency';
    command: string;
} & (
    | { change: 'added'; after: DependencyEntry }
    | { change: 'removed'; before: DependencyEntry }
    | { change: 'changed'; before: DependencyEntry; after: DependencyEntry }
);

const entryKey = ({ entry, mover }: Dependency) => JSON.stringify([entry.rule, entry.clause, entry.participant, mover]);

export function compareDependencies(
    before: ReadonlyMap<string, Dependency[]>,
    after: ReadonlyMap<string, Dependency[]>,
    commands?: ReadonlySet<string>,
): DependencyChange[] {
    const changes: DependencyChange[] = [];
    for (const command of [...new Set([...before.keys(), ...after.keys()])].sort()) {
        if (commands && !commands.has(command)) continue;
        const oldEntries = new Map(before.get(command)?.map((dependency) => [entryKey(dependency), dependency.entry]));
        for (const dependency of after.get(command) ?? []) {
            const { entry } = dependency;
            const key = entryKey(dependency);
            const prior = oldEntries.get(key);
            oldEntries.delete(key);
            if (!prior) changes.push({ kind: 'dependency', command, change: 'added', after: entry });
            else if (!isDeepStrictEqual(prior, entry)) changes.push({ kind: 'dependency', command, change: 'changed', before: prior, after: entry });
        }
        for (const entry of oldEntries.values()) changes.push({ kind: 'dependency', command, change: 'removed', before: entry });
    }
    return changes;
}

export function dependencyNotes(commandId: string, { entry, peers }: Dependency, lang: Lang) {
    const command = dependencyCommandName(commandId);
    const ja = lang === 'ja';
    const protection =
        entry.cardinality === 'many'
            ? ja
                ? '一致する集合全体を保護してください。'
                : 'Protect the whole matching set.'
            : entry.cardinality === 'optional'
              ? ja
                  ? '対応するレコードが存在しない場合も保護してください。'
                  : 'Protect the absence as well as a matching record.'
              : undefined;
    const sameContext = command.split('.', 1)[0] === entry.aggregate.split('.', 1)[0];
    const hint = !peers.length
        ? undefined
        : sameContext
          ? ja
              ? 'これらの参加者が一緒に変わるなら、集約境界の見直しを検討してください。'
              : 'Consider redrawing the aggregate boundary if these participants change together.'
          : ja
            ? '遅れて補正してよい場合は、allow + settled で明示してください。'
            : 'If a late correction is acceptable, state allow + settled.';
    return { pairs: peers.map((peer) => [command, peer] as const), protection, hint };
}

function entryText(entry: DependencyEntry): string {
    const { aggregate, from, key, cardinality, reads, changedBy, coordination } = entry;
    return `${aggregate} via ${key.via} → ${key.root} (${cardinality}) · mover via ${from.via} · states [${reads.states.join(', ')}] · fields [${reads.fields.join(', ')}] · changedBy [${changedBy.join(', ')}] · ${coordination}`;
}

export function dependenciesText(command: string, dependencies: readonly Dependency[], lang: Lang, full = false): string[] {
    if (!dependencies.length) return [lang === 'ja' ? '依存関係なし' : 'Dependencies · none'];
    return [
        lang === 'ja' ? '依存関係' : 'Dependencies',
        ...dependencies.flatMap((dependency) => {
            const { entry, peers } = dependency;
            const name = `${entry.rule} · ${entry.clause}/${entry.purpose} · ${entry.participant}`;
            const { aggregate, from, key, cardinality, coordination } = entry;
            const { pairs, protection, hint } = dependencyNotes(command, dependency, lang);
            const summary = full
                ? entryText(entry)
                : `${aggregate} via ${key.via} → ${key.root} (${cardinality}) · mover via ${from.via} · ${coordination}${peers.length ? ` · ↔ ${peers.join(', ')}` : ''}`;
            return [
                `  ${name} · ${summary}`,
                ...(full
                    ? pairs.map(
                          ([first, second]) => `    ${lang === 'ja' ? '調整が必要になる可能性' : 'Potential coordination conflict'} · ${first} ↔ ${second}`,
                      )
                    : []),
                ...(protection ? [`    ${protection}`] : []),
                ...(hint ? [`    ${hint}`] : []),
            ];
        }),
    ];
}

export function dependencyChangeText(change: DependencyChange, lang: Lang, compact = false): string {
    const entry = change.change === 'removed' ? change.before : change.after;
    const action = lang === 'ja' ? { added: '追加', removed: '削除', changed: '変更' }[change.change] : change.change;
    const summary = `${lang === 'ja' ? '依存関係' : 'Dependency'} ${action} · ${dependencyCommandName(change.command)} · ${entry.rule} · ${entry.clause}/${entry.purpose} · ${entry.participant}`;
    if (compact) return summary;
    if (change.change === 'changed') return `${summary}\n    - ${entryText(change.before)}\n    + ${entryText(change.after)}`;
    return `${summary} · ${entryText(entry)}`;
}
