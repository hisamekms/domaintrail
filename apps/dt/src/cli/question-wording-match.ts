import { parseQuestionIdentity } from '@domaintrail/modeling';
import type { EarlierSheetRow } from './question-ledger.js';

export type RecordedWording = EarlierSheetRow & { identity: string };
export type SameWording = { sheet: number; row: number; changes: string[] };

export function wordingKey(identity: string, text: string) {
    const parsed = parseQuestionIdentity(identity);
    if (!parsed) return undefined;
    const [topic, first, second, path, cases, roles, payload] = parsed.tuple;
    const steps = path.map((edge) => (Array.isArray(edge) && edge.length === 6 ? [edge.slice(0, 3)] : [null, edge]));
    return JSON.stringify([parsed.kind, topic, first, second, steps, cases, roles, payload, text]);
}

// Call only after matching wordingKey, which preserves the rest of the identity.
export function sameWordingChanges(before: string, after: string): string[] {
    const previous = parseQuestionIdentity(before)!;
    const current = parseQuestionIdentity(after)!;
    const changes = new Set<string>();
    for (const [index, edge] of current.tuple[3].entries()) {
        const prior = previous.tuple[3][index];
        if (!Array.isArray(edge) || edge.length !== 6 || !Array.isArray(prior)) continue;
        for (const [offset, label] of ['binding status', 'route', 'emissions'].entries()) {
            if (JSON.stringify(prior[offset + 3]) !== JSON.stringify(edge[offset + 3])) changes.add(label);
        }
    }
    return [...changes];
}
