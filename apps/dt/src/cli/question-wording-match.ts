import { parseQuestionIdentity } from '@domaintrail/modeling';
import type { EarlierSheetRow } from './question-ledger.js';

export type RecordedWording = EarlierSheetRow & { identity: string };
export type SameWording = { sheet: number; row: number; changes: string[] };

export function wordingKey(identity: string, text: string) {
    const parsed = parseQuestionIdentity(identity);
    return parsed && JSON.stringify([parsed.kind, ...parsed.tuple.slice(0, 3), text]);
}

export function sameWordingChanges(before: string, after: string): string[] {
    const previous = parseQuestionIdentity(before);
    const current = parseQuestionIdentity(after);
    if (!previous || !current) return [];
    const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
    const changes = new Set<string>();
    const [oldPath, path] = [previous.tuple[3], current.tuple[3]];
    if (!equal(oldPath, path)) {
        if (oldPath.length !== path.length) changes.add('follow-up path');
        else
            for (const [index, edge] of path.entries()) {
                const prior = oldPath[index];
                if (!Array.isArray(prior) || !Array.isArray(edge)) {
                    if (!equal(prior, edge)) changes.add('follow-up path');
                    continue;
                }
                if (!equal(prior.slice(0, 3), edge.slice(0, 3))) changes.add('follow-up path');
                if (prior[3] !== edge[3]) changes.add('binding status');
                if (!equal(prior[4], edge[4])) changes.add('route');
                if (!equal(prior[5], edge[5])) changes.add('emissions');
            }
    }
    for (const [index, label] of ['case', 'roles', 'question details'].entries()) {
        if (!equal(previous.tuple[index + 4], current.tuple[index + 4])) changes.add(label);
    }
    return changes.size ? [...changes] : ['question details'];
}
