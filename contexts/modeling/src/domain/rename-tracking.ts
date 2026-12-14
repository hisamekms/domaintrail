// ADR 0050 comparison addresses are scoped to one pair of snapshots.
import type { Diagnostic } from '@domaintrail/kernel';
import { RuleSink } from './diagnostics.js';
import type { Site } from './source-model.js';

export interface ClauseRemoval {
    at: Site;
    offset: number;
    end: number;
    text: string;
}

interface Clause {
    kind: 'renamed' | 'moved';
    source: string;
    at: Site;
    removal: ClauseRemoval;
}

export interface ComparisonDeclaration {
    address: string;
    name: string;
    parent?: ComparisonDeclaration;
    kind: DeclarationKind;
    namespace: string;
    at: Site;
    clauses: Clause[];
    persistent: boolean;
    tokens: (string | { target: ComparisonDeclaration; tokens: string[] })[];
    edges: { direction: 'in' | 'out'; role: string; target: ComparisonDeclaration }[];
}

export type DeclarationKind =
    | 'context'
    | 'idType'
    | 'primitive'
    | 'verified'
    | 'enum'
    | 'valueObject'
    | 'union'
    | 'entity'
    | 'aggregate'
    | 'event'
    | 'error'
    | 'fieldSet'
    | 'policy'
    | 'rule'
    | 'undecided'
    | 'function'
    | 'state'
    | 'kind'
    | 'command';

interface Candidate {
    to: string;
    kind: 'rename' | 'move';
    confidence: number;
}

interface Correspondence extends Candidate {
    from: string;
    declarationKind: DeclarationKind;
    basis: 'declared' | 'inferred';
}

interface Ambiguity {
    from: string;
    declarationKind: DeclarationKind;
    candidates: Candidate[];
}

export interface RenameTracking {
    correspondences: Correspondence[];
    ambiguous: Ambiguity[];
}

export interface RenameComparison {
    tracking: RenameTracking;
    diagnostics: Diagnostic[];
    stale: ClauseRemoval[];
}

const parentPath = (address: string) => address.slice(0, Math.max(0, address.lastIndexOf('.')));
const addressOf = (to: ComparisonDeclaration, clause: Clause) =>
    clause.kind === 'moved' || !to.parent ? clause.source : `${to.parent.address}.${clause.source}`;
const key = (address: string, kind: DeclarationKind) => `${address}:${kind}`;
const matchKey = (d: ComparisonDeclaration) => key(d.address, d.kind);
const changeKind = (from: ComparisonDeclaration, to: ComparisonDeclaration) => (from.parent?.address === to.parent?.address ? 'rename' : 'move');

function group<K, V>(items: readonly V[], keyOf: (item: V) => K): Map<K, V[]> {
    const result = new Map<K, V[]>();
    for (const item of items) {
        const key = keyOf(item);
        const list = result.get(key);
        if (list) list.push(item);
        else result.set(key, [item]);
    }
    return result;
}

function related(at: Site, message: string): Diagnostic['related'] {
    return { file: at.file, start: at.start, end: at.end, message };
}

function validateClaims(base: readonly ComparisonDeclaration[], current: readonly ComparisonDeclaration[], rules: RuleSink, ref: string) {
    const baseByAddress = group(base, (d) => d.address);
    const currentByAddress = group(current, (d) => d.address);
    const claims = current.flatMap((to) => to.clauses.map((clause) => ({ to, clause, from: addressOf(to, clause) })));
    const bySource = group(claims, ({ from, to }) => key(from, to.kind));
    const reservedBase = new Set<ComparisonDeclaration>();
    const reservedCurrent = new Set<ComparisonDeclaration>();
    const stale: ClauseRemoval[] = [];
    const declared = new Map<ComparisonDeclaration, ComparisonDeclaration>();

    for (const claim of claims) {
        const { to, clause, from } = claim;
        const previous = baseByAddress.get(from) ?? [];
        const matching = previous.filter((d) => d.kind === to.kind);
        const currentAtSource = currentByAddress.get(from) ?? [];
        const conflict = currentAtSource.find((d) => d.namespace === to.namespace);
        const otherClaim = bySource.get(key(from, to.kind))?.find((c) => c !== claim);
        const otherClause = to.clauses.find((c) => c !== clause);
        const start = rules.items.length;

        if (otherClaim || otherClause) {
            const message = otherClause
                ? `Context '${to.address}' has comparison clauses on multiple fragments.`
                : `Multiple clauses claim ${to.kind} '${from}'.`;
            rules.report('error', 'M056', message, clause.at, undefined, related((otherClause ?? otherClaim!.clause).at, 'Conflicting clause.'));
        }
        if (clause.kind === 'moved' && parentPath(from) === to.parent?.address) {
            const name = from.slice(from.lastIndexOf('.') + 1);
            rules.report(
                'error',
                'M058',
                `'${from}' is in the same parent as '${to.address}'.`,
                clause.at,
                `write 'renamed from ${name}'`,
                matching[0] && related(qualifyBase(matching[0].at, ref), 'Declaration in the base.'),
            );
        }
        if (matching.length > 1 || (!matching.length && previous.length)) {
            const message =
                matching.length > 1
                    ? `The base has multiple declarations of kind ${to.kind} at '${from}'.`
                    : `The base has no declaration of kind ${to.kind} at '${from}'.`;
            rules.report(
                'error',
                'M057',
                message,
                clause.at,
                undefined,
                related(qualifyBase((matching[1] ?? previous[0]).at, ref), 'Declaration in the base.'),
            );
        }
        if (conflict) {
            rules.report(
                'error',
                'M055',
                `'${from}' still resolves in the candidate.`,
                clause.at,
                undefined,
                related(conflict.at, 'Declaration in the candidate.'),
            );
        }

        if (rules.items.length === start && matching.length === 1) {
            if (currentByAddress.get(to.address)?.filter((d) => d.kind === to.kind).length === 1) {
                declared.set(matching[0], to);
                continue;
            }
            // Modeling already reports the ambiguous destination's duplicate declarations.
        } else if (rules.items.length === start) {
            const destination = baseByAddress.get(to.address)?.filter((d) => d.kind === to.kind);
            const carried = destination?.length === 1 && destination[0].clauses.length === 1 ? destination[0].clauses[0] : undefined;
            if (!currentAtSource.length && carried?.kind === clause.kind && addressOf(destination![0], carried) === from) {
                if (!to.persistent) {
                    rules.warning('M059', `The comparison clause on '${to.address}' is stale.`, clause.at, 'remove the clause');
                    stale.push(clause.removal);
                }
                continue;
            }
            rules.report(
                'error',
                'M054',
                `No declaration '${from}' was found in the base.`,
                clause.at,
                undefined,
                currentAtSource[0] && related(currentAtSource[0].at, 'Declaration at this address in the candidate.'),
            );
        }
        reservedCurrent.add(to);
        for (const old of matching) reservedBase.add(old);
    }
    return { declared, reservedBase, reservedCurrent, stale };
}

function multiset(items: readonly string[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
    return counts;
}

function similarity(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): number {
    let intersection = 0;
    let total = 0;
    for (const [token, count] of a) {
        intersection += Math.min(count, b.get(token) ?? 0);
        total += count;
    }
    for (const count of b.values()) total += count;
    return total ? intersection / (total - intersection) : 0;
}

function profile(d: ComparisonDeclaration, anchors: ReadonlyMap<ComparisonDeclaration, number>) {
    return {
        content: multiset(
            d.tokens.flatMap((token) => {
                if (typeof token === 'string') return [token];
                if (token.target === d) return ['\0self'];
                const anchor = anchors.get(token.target);
                return anchor === undefined ? token.tokens : [`\0reference:${anchor}`];
            }),
        ),
        references: multiset(
            d.edges.flatMap(({ direction, role, target }) => {
                const anchor = anchors.get(target);
                return target === d || anchor === undefined ? [] : [JSON.stringify([direction, role, anchor])];
            }),
        ),
    };
}

function infer(
    base: readonly ComparisonDeclaration[],
    current: readonly ComparisonDeclaration[],
    pairs: ReadonlyMap<ComparisonDeclaration, ComparisonDeclaration>,
) {
    // Freeze the anchors for the entire scoring pass.
    const before = new Map<ComparisonDeclaration, number>();
    const after = new Map<ComparisonDeclaration, number>();
    for (const [from, to] of pairs) {
        after.set(to, before.size);
        before.set(from, before.size);
    }
    const currentByKind = group(
        current.map((to) => ({ to, profile: profile(to, after) })),
        ({ to }) => to.kind,
    );
    const candidates = new Map<ComparisonDeclaration, { to: ComparisonDeclaration; content: number; confidence: number }[]>();
    const countByDestination = new Map<ComparisonDeclaration, number>();
    for (const from of base) {
        const a = profile(from, before);
        for (const { to, profile: b } of currentByKind.get(from.kind) ?? []) {
            const content = similarity(a.content, b.content);
            const refs = similarity(a.references, b.references);
            if (content < 0.5 && refs === 0) continue;
            const parent = from.parent?.address === to.parent?.address || (!!from.parent && !!to.parent && pairs.get(from.parent) === to.parent);
            const confidence = Math.min(1, 0.6 * content + 0.15 * Number(parent) + 0.1 * Number(from.name === to.name) + 0.25 * refs);
            const list = candidates.get(from) ?? [];
            list.push({ to, content, confidence });
            candidates.set(from, list);
            countByDestination.set(to, (countByDestination.get(to) ?? 0) + 1);
        }
    }
    return { candidates, countByDestination };
}

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const bySource = (a: Correspondence | Ambiguity, b: Correspondence | Ambiguity) => byText(a.from, b.from) || byText(a.declarationKind, b.declarationKind);

export function compareRenameDeclarations(base: ComparisonDeclaration[], current: ComparisonDeclaration[], ref: string) {
    const rules = new RuleSink();
    const { declared, reservedBase, reservedCurrent, stale } = validateClaims(base, current, rules, ref);
    const report = (from: ComparisonDeclaration, to: ComparisonDeclaration, confidence: number): Candidate => ({
        to: to.address,
        kind: changeKind(from, to),
        confidence,
    });
    const correspondences: Correspondence[] = [...declared].map(([from, to]) => ({
        from: from.address,
        declarationKind: from.kind,
        basis: 'declared',
        ...report(from, to, 1),
    }));
    const ambiguous: Ambiguity[] = [];
    const anchors = new Map(declared);
    const pairedCurrent = new Set(declared.values());
    const displaced = new Set([...pairedCurrent].map(matchKey));
    const baseByKey = group(base, matchKey);
    const currentByKey = group(current, matchKey);
    for (const from of base) {
        const id = matchKey(from);
        if (anchors.has(from) || reservedBase.has(from) || displaced.has(id) || baseByKey.get(id)?.length !== 1) continue;
        const matches = currentByKey.get(id);
        if (matches?.length !== 1) continue;
        const [to] = matches;
        if (reservedCurrent.has(to)) continue;
        anchors.set(from, to);
        pairedCurrent.add(to);
    }
    const { candidates, countByDestination } = infer(
        base.filter((d) => !anchors.has(d) && !reservedBase.has(d) && !displaced.has(matchKey(d)) && baseByKey.get(matchKey(d))?.length === 1),
        current.filter((d) => !pairedCurrent.has(d) && !reservedCurrent.has(d) && currentByKey.get(matchKey(d))?.length === 1),
        anchors,
    );

    const inferred = new Map<ComparisonDeclaration, ComparisonDeclaration>();
    for (const [from, list] of candidates) {
        const [best] = list;
        if (list.length === 1 && countByDestination.get(best.to) === 1 && best.content === 1 && best.confidence >= 0.85) {
            inferred.set(from, best.to);
            correspondences.push({ from: from.address, declarationKind: from.kind, basis: 'inferred', ...report(from, best.to, best.confidence) });
        } else {
            const options = list.map(({ to, confidence }) => report(from, to, confidence));
            options.sort((a, b) => b.confidence - a.confidence || byText(a.to, b.to));
            ambiguous.push({ from: from.address, declarationKind: from.kind, candidates: options });
        }
    }

    for (const from of base) {
        if (!from.persistent || declared.has(from) || currentByKey.has(matchKey(from))) continue;
        const oldSite = qualifyBase(from.at, ref);
        const successor = inferred.get(from);
        rules.report(
            'warning',
            'M060',
            `Persistent event '${ref}:${from.address}' disappears without a valid comparison clause.`,
            successor?.at ?? oldSite,
            'add a comparison clause if the event has a successor',
            successor && related(oldSite, 'Persistent event in the base.'),
        );
    }
    const comparison: RenameComparison = {
        tracking: { correspondences: correspondences.sort(bySource), ambiguous: ambiguous.sort(bySource) },
        diagnostics: rules.items,
        stale,
    };
    const pairs = [...anchors, ...inferred].map(([from, to]) => ({ from, to, renamed: declared.has(from) || inferred.has(from) }));
    return { comparison, pairs };
}

function qualifyBase(at: Site, ref: string): Site {
    return { ...at, file: `${ref}:${at.file}` };
}
