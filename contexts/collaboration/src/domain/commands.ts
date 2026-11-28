// The commands of the collaboration aggregates, checked against the generated contracts (ADR 0026). Each is a pure
// decision made with the context's bound constructors: IDs, times, snapshots and the verified types (ActiveSession,
// PendingRequest, ReplyableRun, MentionableParticipant, RestorableRevision, RevertableRun) are parameters that the application makes. The requirements are checked with the
// generated `check…Requires`, so their expressions are the DSL's; what is written here is which error each returns and
// what each outcome sets. Who may act is a rule of the work (ADR 0027): the commands reserved to the facilitator take
// the role of who acts as a parameter, from the use case's `Actor`. A command takes its parameters as one object
// (ADR 0028), which it passes on as it is to its check of requirements.
import { Collaboration, ok } from '../generated/index.js';
import { AI_PARTICIPANT_ID } from './ai.js';
import { holdsHashOfFiles } from './snapshot.js';
import { succeeded } from './validation.js';

export const sessionCommands: Collaboration.SessionCommands = {
    // the facilitator is the first participant
    start: Collaboration.decideStartSession(({ id, facilitator, name, mode, startedAt }) =>
        ok({
            Open: {
                set: {
                    id,
                    facilitator,
                    mode,
                    participants: [{ id: facilitator, name, role: 'Facilitator', joinedAt: startedAt }],
                    startedAt,
                    currentJourney: undefined,
                },
                events: { 'Collaboration.SessionStarted': { type: 'Collaboration.SessionStarted', sessionId: id, facilitator, name, mode, startedAt } },
            },
        }),
    ),

    join: Collaboration.decideJoinSession({
        Open: (session, params) => {
            const { participant, name, joinedAt } = params;
            return ok({
                Open: {
                    set: { participants: [...session.participants, { id: participant, name, role: 'Participant', joinedAt }] },
                    events: {
                        'Collaboration.ParticipantJoined': { type: 'Collaboration.ParticipantJoined', sessionId: session.id, participant, name, joinedAt },
                    },
                },
            });
        },
    }),

    // a Solo session continued as a Collab one (`dt collab` on a workspace whose open session is `dt open`'s)
    collaborate: Collaboration.decideCollaborateSession({
        Open: (session, params) => {
            const { collaboratedAt } = params;
            return ok({
                Open: {
                    set: { mode: 'Collab' },
                    events: { 'Collaboration.SessionCollaborated': { type: 'Collaboration.SessionCollaborated', sessionId: session.id, collaboratedAt } },
                },
            });
        },
    }),

    // the current journey (the guide's card and the app bar's chip): the facilitator's, the one person's in Solo
    chooseJourney: Collaboration.decideChooseJourneySession({
        Open: (session, params) => {
            const { journey, chosenAt } = params;
            return ok({
                Open: {
                    set: { currentJourney: journey },
                    events: {
                        'Collaboration.JourneyChosen': {
                            type: 'Collaboration.JourneyChosen',
                            sessionId: session.id,
                            ...(journey !== undefined && { journey }),
                            chosenAt,
                        },
                    },
                },
            });
        },
    }),

    close: Collaboration.decideCloseSession({
        Open: (session, params) => {
            const { closedAt } = params;
            return ok({
                Closed: {
                    set: { closedAt },
                    events: { 'Collaboration.SessionClosed': { type: 'Collaboration.SessionClosed', sessionId: session.id, closedAt } },
                },
            });
        },
    }),
};

export const requestCommands: Collaboration.RequestCommands = {
    send: Collaboration.decideSendRequest((params) => {
        const { id, session, author, targets, body, sentAt, replyTo, mentions, viewedAt } = params;
        return ok({
            Sent: {
                // a reply names the run it answers; whether it runs is the facilitator's to decide, as for any message
                set: {
                    id,
                    session,
                    author,
                    targets,
                    body,
                    sentAt,
                    replyTo,
                    mentions,
                    reverts: undefined,
                    viewedAt,
                    journeyNote: undefined,
                    redactedAt: undefined,
                    edit: undefined,
                },
                events: {
                    'Collaboration.RequestSent': {
                        type: 'Collaboration.RequestSent',
                        requestId: id,
                        session,
                        author,
                        targets,
                        body,
                        sentAt,
                        ...(replyTo && { replyTo }),
                        mentions,
                        ...(viewedAt && { viewedAt }),
                    },
                },
            },
        });
    }),

    // a revert of a run's changes: about the workspace as a whole (no target, no mention), the facilitator's
    requestRevert: Collaboration.decideRequestRevertRequest((params) => {
        const { id, session, author, body, sentAt } = params;
        // the run without its evidence: the aggregate stores the base type
        const reverts: Collaboration.AgentRunId = params.reverts;
        return ok({
            Sent: {
                set: {
                    id,
                    session,
                    author,
                    targets: [],
                    body,
                    sentAt,
                    replyTo: undefined,
                    mentions: [],
                    reverts,
                    viewedAt: undefined,
                    journeyNote: undefined,
                    edit: undefined,
                    redactedAt: undefined,
                },
                events: {
                    'Collaboration.RequestSent': {
                        type: 'Collaboration.RequestSent',
                        requestId: id,
                        session,
                        author,
                        targets: [],
                        body,
                        sentAt,
                        mentions: [],
                        reverts,
                    },
                },
            },
        });
    }),

    // a person's edit of a sticky (ADR 0033): anyone's, about the workspace as a whole, kept out of the chat
    recordEdit: Collaboration.decideRecordEditRequest(({ id, session, author, body, sentAt, edit }) =>
        ok({
            Sent: {
                set: {
                    id,
                    session,
                    author,
                    targets: [],
                    body,
                    sentAt,
                    replyTo: undefined,
                    mentions: [],
                    reverts: undefined,
                    viewedAt: undefined,
                    journeyNote: undefined,
                    redactedAt: undefined,
                    edit,
                },
                events: {
                    'Collaboration.RequestSent': {
                        type: 'Collaboration.RequestSent',
                        requestId: id,
                        session,
                        author,
                        targets: [],
                        body,
                        sentAt,
                        mentions: [],
                        edit,
                    },
                },
            },
        }),
    ),

    // the read-only answerer's answer: written as the AI, a reply to the message it answers, with no target or mention;
    // also dt's note after an interview's brief is confirmed (its journey and next step's buttons on `journeyNote`)
    answer: Collaboration.decideAnswerRequest(({ id, session, answers, body, sentAt, journeyNote }) => {
        // dt's note after a journey is marked done answers no message: not a reply
        const replyTo: Collaboration.ReplyTarget | undefined = answers === undefined ? undefined : { kind: 'Message', request: answers };
        const author = AI_PARTICIPANT_ID;
        return ok({
            Sent: {
                set: {
                    id,
                    session,
                    author,
                    targets: [],
                    body,
                    sentAt,
                    replyTo,
                    mentions: [],
                    reverts: undefined,
                    viewedAt: undefined,
                    journeyNote,
                    edit: undefined,
                    redactedAt: undefined,
                },
                events: {
                    'Collaboration.RequestSent': {
                        type: 'Collaboration.RequestSent',
                        requestId: id,
                        session,
                        author,
                        targets: [],
                        body,
                        sentAt,
                        ...(replyTo && { replyTo }),
                        mentions: [],
                        ...(journeyNote && { journeyNote }),
                    },
                },
            },
        });
    }),

    // a redaction (ADR 0031, section 7): the body becomes the given text, once; a message redacted already stays as it is
    redact: Collaboration.decideRedactRequest({
        Sent: (request, { body, at }) => {
            const redactedAt = request.redactedAt ?? at;
            return ok({
                Sent: {
                    set: { body: request.redactedAt ? request.body : body, redactedAt },
                    events: { 'Collaboration.RequestRedacted': { type: 'Collaboration.RequestRedacted', requestId: request.id, redactedAt } },
                },
            });
        },
        Dismissed: (request, { body, at }) => {
            const redactedAt = request.redactedAt ?? at;
            return ok({
                Dismissed: {
                    set: { body: request.redactedAt ? request.body : body, redactedAt },
                    events: { 'Collaboration.RequestRedacted': { type: 'Collaboration.RequestRedacted', requestId: request.id, redactedAt } },
                },
            });
        },
    }),
};

export const agentRunCommands: Collaboration.AgentRunCommands = {
    queue: Collaboration.decideQueueAgentRun((params) => {
        const { id, session, requests, input, queuedBy, queuedAt } = params;
        return ok({
            Queued: {
                set: { id, session, input, queuedBy, queuedAt, revertObstacle: undefined },
                events: { 'Collaboration.RunQueued': { type: 'Collaboration.RunQueued', runId: id, session, requests, queuedBy, queuedAt } },
            },
        });
    }),

    // a person's edit of a sticky, written by dt: recorded at once, never queued (ADR 0033)
    recordEdit: Collaboration.decideRecordEditAgentRun((params) => {
        const { id, session, requests, input, queuedBy, queuedAt, baseRevision, resultRevision, reapplies, finishedAt } = params;
        return ok({
            Edited: {
                set: {
                    id,
                    session,
                    input,
                    queuedBy,
                    queuedAt,
                    baseRevision,
                    resultRevision,
                    reapplies,
                    finishedAt,
                    conflict: undefined,
                    hotspotName: undefined,
                },
                events: {
                    'Collaboration.RunEdited': {
                        type: 'Collaboration.RunEdited',
                        runId: id,
                        session,
                        requests,
                        queuedBy,
                        baseRevision,
                        resultRevision,
                        ...(reapplies && { reapplies }),
                        finishedAt,
                    },
                },
            },
        });
    }),

    // the AI's name of a hotspot a person added, written over its provisional one: part of the same edit (ADR 0033)
    nameHotspot: Collaboration.decideNameHotspotAgentRun({
        Edited: (run, params) => {
            const { name: hotspotName, renamed: resultRevision } = params;
            return ok({
                Edited: {
                    set: { hotspotName, resultRevision },
                    events: { 'Collaboration.RunHotspotNamed': { type: 'Collaboration.RunHotspotNamed', runId: run.id, hotspotName, resultRevision } },
                },
            });
        },
    }),

    // what a later run did to the same sticky, or the person's choice made (ADR 0033)
    noteConflict: Collaboration.decideNoteConflictAgentRun({
        Edited: (run, { conflict }) =>
            ok({
                Edited: {
                    set: { conflict },
                    events: { 'Collaboration.RunEditConflicted': { type: 'Collaboration.RunEditConflicted', runId: run.id, conflict } },
                },
            }),
    }),

    // a queued revert whose turn came, reverted mechanically by the server (no agent); unchanged when nothing was left
    revert: Collaboration.decideRevertAgentRun({
        Queued: (run, params) => {
            const { baseRevision, resultRevision, changed, finishedAt } = params;
            return ok({
                Reverted: {
                    set: { baseRevision, resultRevision, changed, finishedAt },
                    events: {
                        'Collaboration.RunReverted': {
                            type: 'Collaboration.RunReverted',
                            runId: run.id,
                            baseRevision,
                            resultRevision,
                            changed,
                            finishedAt,
                        },
                    },
                },
            });
        },
    }),

    // a queued revert the server could not revert mechanically: it stays queued, for the agent, with why
    leaveToAgent: Collaboration.decideLeaveToAgentAgentRun({
        Queued: (run, params) => {
            const { obstacle } = params;
            return ok({
                Queued: {
                    set: { revertObstacle: obstacle },
                    events: { 'Collaboration.RevertLeftToAgent': { type: 'Collaboration.RevertLeftToAgent', runId: run.id, obstacle } },
                },
            });
        },
    }),

    start: Collaboration.decideStartAgentRun({
        Queued: (run, { baseRevision, startedAt }) =>
            ok({
                Running: {
                    set: { baseRevision, startedAt },
                    events: { 'Collaboration.RunStarted': { type: 'Collaboration.RunStarted', runId: run.id, baseRevision, startedAt } },
                },
            }),
    }),

    // Completed when the report meets the run success rule, Failed (RuleNotMet) with the report otherwise
    finish: Collaboration.decideFinishAgentRun((run, params) => {
        const { report, resultRevision, changed, reply, review, finishedAt } = params;
        if (succeeded(report, changed)) {
            return ok({
                Completed: {
                    // the reply and the review are kept with a completed run only: a failure is the facts'
                    set: { report, resultRevision, changed, reply, review, finishedAt },
                    events: { 'Collaboration.RunCompleted': { type: 'Collaboration.RunCompleted', runId: run.id, resultRevision, changed, finishedAt } },
                },
            });
        }
        return ok({
            Failed: {
                set: { reason: 'RuleNotMet', report, resultRevision, finishedAt },
                events: { 'Collaboration.RunFailed': { type: 'Collaboration.RunFailed', runId: run.id, reason: 'RuleNotMet', finishedAt } },
            },
        });
    }),

    askClarification: Collaboration.decideAskClarificationAgentRun({
        Running: (run, params) => {
            const { question, reply, resultRevision, finishedAt } = params;
            return ok({
                NeedsClarification: {
                    set: { question, reply, resultRevision, finishedAt },
                    events: {
                        'Collaboration.RunNeedsClarification': {
                            type: 'Collaboration.RunNeedsClarification',
                            runId: run.id,
                            question,
                            resultRevision,
                            finishedAt,
                        },
                    },
                },
            });
        },
    }),

    decline: Collaboration.decideDeclineAgentRun({
        Running: (run, params) => {
            const { reply, resultRevision, finishedAt } = params;
            return ok({
                Declined: {
                    set: { reply, resultRevision, finishedAt },
                    events: { 'Collaboration.RunDeclined': { type: 'Collaboration.RunDeclined', runId: run.id, resultRevision, finishedAt } },
                },
            });
        },
    }),

    // a failure without a report: the run success rule is finish's
    fail: Collaboration.decideFailAgentRun({
        Running: (run, params) => {
            const { reason, finishedAt } = params;
            return ok({
                Failed: {
                    set: { reason, report: undefined, resultRevision: undefined, finishedAt },
                    events: { 'Collaboration.RunFailed': { type: 'Collaboration.RunFailed', runId: run.id, reason, finishedAt } },
                },
            });
        },
    }),

    // The generated command cannot express the state-dependent base revision union, so retain this narrow handler cast.
    // oxlint-disable typescript/no-unsafe-type-assertion -- bridges the state-dependent outcomes to the generated command contract.
    cancel: Collaboration.decideCancelAgentRun(((run, params) => {
        const { cancelledBy, cancelledAt } = params;
        const cancelled = {
            set: { baseRevision: run.state === 'Running' ? run.baseRevision : undefined, cancelledBy, cancelledAt },
            events: { 'Collaboration.RunCancelled': { type: 'Collaboration.RunCancelled' as const, runId: run.id, cancelledBy, cancelledAt } },
        };
        return run.state === 'Queued' ? ok({ QueuedCancelled: cancelled }) : ok({ RunningCancelled: cancelled });
    }) as Collaboration.CancelAgentRunDecision),
    // oxlint-enable typescript/no-unsafe-type-assertion
};

/** The declared requirement `hashMatchesFiles` of take and restore. */
const hashMatchesFiles = (contentHash: Collaboration.ContentHash, files: readonly Collaboration.SnapshotFile[]): boolean =>
    holdsHashOfFiles({ contentHash, files });

export const revisionCommands: Collaboration.RevisionCommands = {
    take: Collaboration.decideTakeRevision(
        (params) => {
            const { id, session, origin, contentHash, files, validation, takenAt } = params;
            return ok({
                Recorded: {
                    set: { id, session, origin, contentHash, files, validation, takenAt },
                    events: {
                        'Collaboration.RevisionRecorded': {
                            type: 'Collaboration.RevisionRecorded',
                            revisionId: id,
                            session,
                            origin,
                            contentHash,
                            validation,
                            takenAt,
                        },
                    },
                },
            });
        },
        { checks: { hashMatchesFiles: (params) => hashMatchesFiles(params.contentHash, params.files) } },
    ),

    restore: Collaboration.decideRestoreRevision(
        (params) => {
            const { id, session, restoredFrom, preRestore, contentHash, files, validation, takenAt } = params;
            return ok({
                Recorded: {
                    set: { id, session, origin: { kind: 'Restored', restoredFrom, preRestore }, contentHash, files, validation, takenAt },
                    events: {
                        'Collaboration.RevisionRestored': {
                            type: 'Collaboration.RevisionRestored',
                            revisionId: id,
                            session,
                            restoredFrom,
                            preRestore,
                            contentHash,
                            validation,
                            takenAt,
                        },
                    },
                },
            });
        },
        { checks: { hashMatchesFiles: (params) => hashMatchesFiles(params.contentHash, params.files) } },
    ),
};

/** The declared invariants of the aggregates, as the contract tests and the stores check them. */
export const declaredChecks = {
    Revision: { hashOfFiles: (revision: Collaboration.RevisionCommon): boolean => holdsHashOfFiles(revision) },
} as const;
