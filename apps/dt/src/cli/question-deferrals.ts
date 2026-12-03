import { parseQuestionIdentity, type DomainModel, type UndecidedModel } from '@domaintrail/modeling';
import { isDeepStrictEqual } from 'node:util';

export type Deferral = { name: string; said: string; on: string };
type Declaration = Extract<DomainModel['elements'][number], { kind: 'undecided' }>;
type Selection = { first: string; second: string; aspect: UndecidedModel['about'][number]['aspect']; policy?: string; event?: string; targets?: string[] };

export const undecidedDeclarations = (model?: DomainModel) => model?.elements.filter((element): element is Declaration => element.kind === 'undecided') ?? [];

export const undecidedTopic = ({ first, second }: UndecidedModel) =>
    [first, second]
        .map((id) => id.replace(':', '.'))
        .sort()
        .join('~');

export const deferralBasis = ({ name, undecided: { said, on } }: Declaration): Deferral => ({ name, said, on });

function strings(value: unknown): string[] {
    return Array.isArray(value) ? value.filter((part): part is string => typeof part === 'string') : [];
}

export function deferralKey(identity: string) {
    const parsed = parseQuestionIdentity(identity);
    if (!parsed) return undefined;
    const {
        kind,
        tuple: [topic, first, second, path, , , payload],
    } = parsed;
    const pair = { first, second };
    // A new policy path is a new question even when the order and aspect are the same.
    const steps = path.map((edge) => (Array.isArray(edge) ? edge.slice(0, 3) : edge));
    const key = (selection: Selection, detail?: unknown) => ({ selection, key: JSON.stringify([kind, topic, first, second, steps, detail]) });
    switch (kind) {
        case 'admission':
            return key({ ...pair, aspect: 'admission' });
        case 'outcome':
        case 'commitTime':
        case 'previewWindow':
            return key({ ...pair, aspect: 'outcome' });
        case 'previewDelivery':
        case 'skippedEffect':
        case 'lostReaction': {
            const [policy, event, command] = strings(Array.isArray(payload) ? payload[0] : undefined);
            if (!policy || !event || !command) return undefined;
            return key({ ...pair, aspect: 'followUpFailure', policy, event }, [policy, event, command]);
        }
        case 'repeatedEffect': {
            const [deliveries, command, fields] = Array.isArray(payload) ? payload : [];
            if (typeof command !== 'string') return undefined;
            const targets = strings(fields).map((field) => `${command.split(':')[0]}.${field}`);
            const steps = Array.isArray(deliveries) ? deliveries.map((entry) => JSON.stringify(strings(entry).slice(0, 3))).sort() : [];
            return key({ ...pair, aspect: 'repeatedEffect', targets }, [command, targets, steps]);
        }
        case 'equalValue': {
            const [, field, attempts] = Array.isArray(payload) ? payload : [];
            const [attempt] = Array.isArray(attempts) ? attempts : [];
            const [command] = Array.isArray(attempt) ? strings(attempt[0]) : [];
            return key({ ...pair, aspect: 'equalValue' }, [command, field]);
        }
    }
}

export function deferralMatches(declaration: Declaration, row: Selection) {
    const { first, second, about } = declaration.undecided;
    return (
        first === row.first &&
        second === row.second &&
        about.some(
            ({ aspect, step, target }) =>
                aspect === row.aspect && (!step || row.policy === step || row.event === step) && (!target || row.targets?.includes(target)),
        )
    );
}

export function changedDeferrals(current: Declaration[], baseline: DomainModel) {
    const previous = new Map(undecidedDeclarations(baseline).map((decl) => [decl.id, decl]));
    return new Set(
        current
            .filter(({ id, label, doc, undecided }) => {
                const before = previous.get(id);
                return !before || label !== before.label || doc !== before.doc || !isDeepStrictEqual(undecided, before.undecided);
            })
            .map(({ id }) => id),
    );
}
