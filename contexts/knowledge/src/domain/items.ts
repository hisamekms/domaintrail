// The commands of a knowledge item (ADR 0031, sections 2, 3 and 7), each a pure decision made with a generated bound
// constructor. IDs and times are parameters: the extraction
// names its new items (`Operation`), the application gives the time.
//
// - add / addConflicting: a new item, version 1, made in the extraction's session;
// - addSource: one more source; `agreed` raises `said` to `agreed` and leaves the other origins (what the AI found or
//   guessed does not become a person's word by being said again);
// - update: the messages it rests on join the sources (those already there once); one that adds a source always makes
//   a new version, the store keeping the item it replaced, so that a correction can be followed to its message (ADR
//   0031, section 3, as amended); a rewording that adds no source is rewritten in place, without a new version, while
//   the item is the one its session made (created in that session and still version 1: a person's correction, or an
//   update with a source, makes version 2, which is never overwritten), else a new version too;
// - linkConflict: the older side of a conflict, linked to the new one; both sides must have a source;
// - unlinkConflict: a person decides two linked items do not conflict (食い違いではない): the link goes, the content and
//   the version stay (the store unlinks both sides);
// - handOverToHotspot: a conflict a person made a hotspot is handed over to the hotspot the AI added: the hotspot joins
//   `about` and the link goes, in one decision; the text, the labels and the version stay (the store does both sides);
// - correct: a person's edit, always a new version;
// - retire / unretire: a person retires an item (廃止する), with a reason or none, or undoes it; the text, the sources
//   and the versions stay, the item is only hidden by default and kept from the AI (see `domain/retirement.ts`);
// - delete / restore: a person hides the item at once, and may undo it until the store's sweep removes it.
// - purge: the lifecycle ends when the sweep removes the item. The stores represent this by its absence.
import { Knowledge, ok } from '../generated/index.js';

/** The item states the stores can hold. Purging removes the item. */
export type StoredKnowledgeItem = Knowledge.LiveKnowledgeItem | Knowledge.DeletedKnowledgeItem;

/** The first version of an item. */
export const FIRST_VERSION = knownVersion(1);

/** A version known to be one (a positive integer); anything else is a programming error, never input. */
function knownVersion(v: number): Knowledge.ItemVersion {
    const made = Knowledge.makeItemVersion(v);
    if (!made.ok) throw new Error(`Not a version: ${v}`);
    return made.value;
}

/** The version after this one. */
export const nextVersion = (v: Knowledge.ItemVersion): Knowledge.ItemVersion => knownVersion(v + 1);

/** The sources not yet among the item's (by session and message), each once. */
export function newSourcesOf(item: Pick<Knowledge.KnowledgeItemCommon, 'sources'>, sources: readonly Knowledge.Source[]): Knowledge.Source[] {
    const key = (s: Knowledge.Source): string => `${s.session}\u0000${s.message}`;
    const seen = new Set(item.sources.map(key));
    return sources.filter((s) => {
        if (seen.has(key(s))) return false;
        seen.add(key(s));
        return true;
    });
}

/**
 * Whether an update of the extraction `by` with `sources` rewrites the item in place: it adds no source (a rewording),
 * the item was made in that session and nobody has made another version of it since (ADR 0031, section 3: an update
 * that adds a source keeps a version, so that the correction can be followed to its message).
 */
export const rewritesInPlace = (item: Knowledge.KnowledgeItemCommon, by: Knowledge.ExtractionRef, sources: readonly Knowledge.Source[] = []): boolean =>
    newSourcesOf(item, sources).length === 0 && item.createdIn === by.session && item.version === FIRST_VERSION;

/** The labels after one more source: `said` becomes `agreed` when the talk agreed; other origins stay. */
export function raisedOrigin(labels: Knowledge.Labels, agreed: boolean): Knowledge.Labels {
    return agreed && labels.origin === 'said' ? { ...labels, origin: 'agreed' } : labels;
}

/**
 * The item as it is read: its conflicts with live items only. A conflict whose other side was deleted — hidden at once,
 * then removed by the sweep — has nothing left to show, so the item shows no conflict; the link itself stays in the
 * store, so 元に戻す brings the conflict back.
 */
export function withLiveConflicts(item: Knowledge.LiveKnowledgeItem, isLive: (id: Knowledge.KnowledgeItemId) => boolean): Knowledge.LiveKnowledgeItem {
    const conflictsWith = item.conflictsWith.filter(isLive);
    return conflictsWith.length === item.conflictsWith.length ? item : { ...item, conflictsWith };
}

export const knowledgeItemCommands: Knowledge.KnowledgeItemCommands = {
    add: Knowledge.decideAddKnowledgeItem((params) => {
        const { id, content, sources, by, reason, at } = params;
        return ok({
            Live: {
                set: {
                    id,
                    content,
                    sources,
                    version: FIRST_VERSION,
                    conflictsWith: [],
                    createdIn: by.session,
                    createdAt: at,
                    updatedAt: at,
                    bookmarked: undefined,
                    retirement: undefined,
                },
                events: {
                    'Knowledge.KnowledgeItemAdded': {
                        type: 'Knowledge.KnowledgeItemAdded',
                        itemId: id,
                        version: FIRST_VERSION,
                        conflictsWith: [],
                        by,
                        ...(reason && { reason }),
                        at,
                    },
                },
            },
        });
    }),

    addConflicting: Knowledge.decideAddConflictingKnowledgeItem((params) => {
        const { id, content, sources, other, by, reason, at } = params;
        return ok({
            Live: {
                set: {
                    id,
                    content,
                    sources,
                    version: FIRST_VERSION,
                    conflictsWith: [other],
                    createdIn: by.session,
                    createdAt: at,
                    updatedAt: at,
                    bookmarked: undefined,
                    retirement: undefined,
                },
                events: {
                    'Knowledge.KnowledgeItemAdded': {
                        type: 'Knowledge.KnowledgeItemAdded',
                        itemId: id,
                        version: FIRST_VERSION,
                        conflictsWith: [other],
                        by,
                        ...(reason && { reason }),
                        at,
                    },
                },
            },
        });
    }),

    addSource: Knowledge.decideAddSourceKnowledgeItem({
        Live: (item, params) => {
            const { source, agreed, by, reason, at } = params;
            const labels = raisedOrigin(item.content.labels, agreed);
            return ok({
                Live: {
                    set: { content: { ...item.content, labels }, sources: [...item.sources, source], updatedAt: at },
                    events: {
                        'Knowledge.KnowledgeSourceAdded': {
                            type: 'Knowledge.KnowledgeSourceAdded',
                            itemId: item.id,
                            version: item.version,
                            // whether it raised the origin, for the audit log
                            agreed: labels !== item.content.labels,
                            by,
                            ...(reason && { reason }),
                            at,
                        },
                    },
                },
            });
        },
    }),

    update: Knowledge.decideUpdateKnowledgeItem({
        Live: (item, params) => {
            const { revised, newSources, by, reason, at } = params;
            const why = reason && { reason };
            const sources = [...item.sources, ...newSourcesOf(item, newSources)];
            if (rewritesInPlace(item, by, newSources))
                return ok({
                    Live: {
                        set: { content: revised, sources, version: item.version, updatedAt: at },
                        events: {
                            'Knowledge.KnowledgeItemRewritten': {
                                type: 'Knowledge.KnowledgeItemRewritten',
                                itemId: item.id,
                                version: item.version,
                                by,
                                ...why,
                                at,
                            },
                        },
                    },
                });
            const version = nextVersion(item.version);
            return ok({
                Live: {
                    set: { content: revised, sources, version, updatedAt: at },
                    events: { 'Knowledge.KnowledgeItemRevised': { type: 'Knowledge.KnowledgeItemRevised', itemId: item.id, version, by, ...why, at } },
                },
            });
        },
    }),

    linkConflict: Knowledge.decideLinkConflictKnowledgeItem({
        Live: (item, params) => {
            const { other, by, reason, at } = params;
            // linking twice keeps one link
            const conflictsWith = item.conflictsWith.includes(other) ? item.conflictsWith : [...item.conflictsWith, other];
            return ok({
                Live: {
                    set: { conflictsWith, updatedAt: at },
                    events: {
                        'Knowledge.KnowledgeConflictLinked': {
                            type: 'Knowledge.KnowledgeConflictLinked',
                            itemId: item.id,
                            version: item.version,
                            other,
                            by,
                            ...(reason && { reason }),
                            at,
                        },
                    },
                },
            });
        },
    }),

    unlinkConflict: Knowledge.decideUnlinkConflictKnowledgeItem({
        Live: (item, params) => {
            const { other, by, at } = params;
            // unlinking what is not linked changes nothing but the time (a retry, or the other side unlinked first)
            const conflictsWith = item.conflictsWith.filter((id) => id !== other);
            return ok({
                Live: {
                    set: { conflictsWith, updatedAt: at },
                    events: {
                        'Knowledge.KnowledgeConflictUnlinked': {
                            type: 'Knowledge.KnowledgeConflictUnlinked',
                            itemId: item.id,
                            version: item.version,
                            other,
                            by,
                            at,
                        },
                    },
                },
            });
        },
    }),

    handOverToHotspot: Knowledge.decideHandOverToHotspotKnowledgeItem({
        Live: (item, params) => {
            const { hotspot, other, by, at } = params;
            // handing over again changes nothing but the time (a retry after a failure half-way)
            const about = item.content.about.includes(hotspot) ? item.content.about : [...item.content.about, hotspot];
            return ok({
                Live: {
                    set: { content: { ...item.content, about }, conflictsWith: item.conflictsWith.filter((id) => id !== other), updatedAt: at },
                    events: {
                        'Knowledge.KnowledgeHandedOverToHotspot': {
                            type: 'Knowledge.KnowledgeHandedOverToHotspot',
                            itemId: item.id,
                            version: item.version,
                            hotspot,
                            other,
                            by,
                            at,
                        },
                    },
                },
            });
        },
    }),

    correct: Knowledge.decideCorrectKnowledgeItem({
        Live: (item, { corrected, by, at }) => {
            const version = nextVersion(item.version);
            return ok({
                Live: {
                    set: { content: corrected, version, updatedAt: at },
                    events: { 'Knowledge.KnowledgeItemCorrected': { type: 'Knowledge.KnowledgeItemCorrected', itemId: item.id, version, by, at } },
                },
            });
        },
    }),

    setBookmark: Knowledge.decideSetBookmarkKnowledgeItem({
        Live: (item, { bookmarked, by, at }) =>
            ok({
                Live: {
                    set: { bookmarked: bookmarked ? true : undefined },
                    events: {
                        'Knowledge.KnowledgeBookmarkChanged': {
                            type: 'Knowledge.KnowledgeBookmarkChanged',
                            itemId: item.id,
                            version: item.version,
                            bookmarked,
                            by,
                            at,
                        },
                    },
                },
            }),
    }),

    retire: Knowledge.decideRetireKnowledgeItem({
        Live: (item, params) => {
            const { reason, replacedBy, proposal, by, at } = params;
            const retirement: Knowledge.Retirement = {
                ...(reason && { reason }),
                ...(replacedBy && { replacedBy }),
                by,
                at,
                ...(proposal && { proposal }),
            };
            return ok({
                Live: {
                    set: { retirement, updatedAt: at },
                    events: {
                        'Knowledge.KnowledgeItemRetired': {
                            type: 'Knowledge.KnowledgeItemRetired',
                            itemId: item.id,
                            version: item.version,
                            ...(reason && { reason }),
                            ...(replacedBy && { replacedBy }),
                            ...(proposal && { proposal }),
                            by,
                            at,
                        },
                    },
                },
            });
        },
    }),

    unretire: Knowledge.decideUnretireKnowledgeItem({
        Live: (item, params) => {
            const { proposal, by, at } = params;
            return ok({
                Live: {
                    set: { retirement: undefined, updatedAt: at },
                    events: {
                        'Knowledge.KnowledgeItemUnretired': {
                            type: 'Knowledge.KnowledgeItemUnretired',
                            itemId: item.id,
                            version: item.version,
                            ...(proposal && { proposal }),
                            by,
                            at,
                        },
                    },
                },
            });
        },
    }),

    delete: Knowledge.decideDeleteKnowledgeItem({
        Live: (item, { by, at }) =>
            ok({
                Deleted: {
                    set: { deletedBy: by, deletedAt: at, bookmarked: undefined },
                    events: {
                        'Knowledge.KnowledgeItemDeleted': { type: 'Knowledge.KnowledgeItemDeleted', itemId: item.id, version: item.version, by, at },
                    },
                },
            }),
    }),

    restore: Knowledge.decideRestoreKnowledgeItem({
        Deleted: (item, { by, at }) =>
            ok({
                Live: {
                    set: {},
                    events: {
                        'Knowledge.KnowledgeItemRestored': { type: 'Knowledge.KnowledgeItemRestored', itemId: item.id, version: item.version, by, at },
                    },
                },
            }),
    }),

    purge: Knowledge.decidePurgeKnowledgeItem({
        Deleted: () => ok({ Purged: { set: {}, events: {} } }),
    }),
};
