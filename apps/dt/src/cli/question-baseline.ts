import type { SourceFile } from '@domaintrail/kernel';
import {
    analyzeDomain,
    commandId,
    policyQuestions,
    written,
    type DomainAnalysis,
    type DomainModel,
    type PolicyQuestion,
    type Site,
} from '@domaintrail/modeling';
import { commitMessagesAt, commitMessagesSince, createGitRevisions, UnknownRevisionError } from '@domaintrail/visualization';
import { CstUtils, isLeafCstNode } from 'langium';
import type { ResolvedConfig } from '../config/config.js';

export class QuestionBaselineError extends Error {}

export const isModelSource = ({ path }: SourceFile): boolean => path.endsWith('.dt');

export interface DecisionTrailer {
    topic: string;
    commit: string;
    asked: string;
    answer: string;
}

function readDecisions(messages: Awaited<ReturnType<typeof commitMessagesSince>>) {
    const decisions: DecisionTrailer[] = [];
    const warnings: string[] = [];
    for (const { commit, message } of messages) {
        let fields = new Map<string, string[]>();
        let continuation: string[] | undefined;
        const finish = () => {
            if (!fields.has('decision')) return;
            const topic = fields.get('decision')!.join('\n').trim();
            const asked = fields.get('asked')?.join('\n');
            const answer = fields.get('answer')?.join('\n');
            const missing = ['decision', 'asked', 'answer', 'answered-by'].filter((key) => !fields.get(key)?.join('\n').trim());
            if (missing.length) {
                warnings.push(
                    `warning: ${commit.slice(0, 12)} incomplete decision group for ${JSON.stringify(topic)} (missing ${missing.join(', ')}). Indent every continuation line.`,
                );
            } else {
                decisions.push({ topic, commit, asked: asked!, answer: answer! });
            }
            fields = new Map();
            continuation = undefined;
        };
        for (const line of message.split(/\r?\n/)) {
            const field = /^(Decision|Asked|Answer|Answered-By):[ \t]?(.*)$/i.exec(line);
            if (field) {
                const key = field[1].toLowerCase();
                if (key === 'decision' || fields.has(key)) finish();
                if (key === 'decision' || fields.has('decision')) {
                    continuation = [field[2]];
                    fields.set(key, continuation);
                }
            } else if (/^[ \t]/.test(line)) {
                continuation?.push(line.slice(1));
            } else {
                finish();
            }
        }
        finish();
    }
    return { decisions, warnings };
}

export async function questionBaseline(cfg: ResolvedConfig, ref: string, includeHistory = false) {
    const git = createGitRevisions(cfg.root);
    if (!(await git.gitDirs())) throw new QuestionBaselineError(`--base requires a Git repository (workspace: ${cfg.root}).`);
    const [sources, messages, history] = await git
        .resolveCommit(ref)
        .then(({ hash }) =>
            Promise.all([git.sourcesAt(hash, cfg.sources), commitMessagesSince(cfg.root, hash), includeHistory ? commitMessagesAt(cfg.root, hash) : []]),
        )
        .catch((error: unknown) => {
            if (error instanceof UnknownRevisionError) throw new QuestionBaselineError(`Unknown Git revision '${ref}'.`);
            const message = error instanceof Error ? error.message : String(error);
            throw new QuestionBaselineError(`Could not read the model at '${ref}': ${message}`);
        });
    const analysis = await analyzeDomain(sources.filter(isModelSource));
    if (!analysis.model || analysis.diagnostics.some(({ code }) => code === 'SYNTAX')) {
        throw new QuestionBaselineError(`The model at '${ref}' has syntax errors and cannot be compared.`);
    }
    return { ...analysis, model: analysis.model, ...readDecisions(messages), earlierDecisions: readDecisions(history).decisions };
}

type QuestionModel = Pick<DomainAnalysis, 'documents' | 'resolveFile' | 'sourceModel'> & { model: DomainModel };

function declarationTexts({ documents, resolveFile, sourceModel }: QuestionModel): Map<string, string> {
    const texts = new Map<string, string>();
    if (!sourceModel) return texts;
    const byFile = new Map(documents.map((document) => [resolveFile(document.uri.toString()), document]));
    const textAt = ({ file, start, end }: Site): string => {
        const doc = byFile.get(file);
        const root = doc?.parseResult.value.$cstNode;
        if (!root) return '';
        const first = doc.textDocument.offsetAt({ line: start.line - 1, character: start.column - 1 });
        const last = doc.textDocument.offsetAt({ line: end.line - 1, character: end.column - 1 });
        const tokens: string[] = [];
        const nodes = CstUtils.streamCst(root).iterator();
        for (const node of nodes) {
            if (node.end <= first || node.offset >= last) nodes.prune();
            else if (isLeafCstNode(node) && !node.hidden) tokens.push(node.text);
        }
        return tokens.join(' ');
    };

    for (const declaration of sourceModel.elements) {
        if (declaration.kind === 'policy') {
            if (!texts.has(declaration.id)) texts.set(declaration.id, textAt(declaration.at));
        }
        if (declaration.kind !== 'aggregate' || written.lookup(sourceModel, declaration.id) !== declaration) continue;
        texts.set(declaration.id, textAt(declaration.at));
        const cases = new Map<string, string[]>();
        for (const kind of written.kindsOf(declaration)) {
            for (const commandCase of kind.cases) {
                const command = commandCase.command.text;
                if (!cases.has(command)) cases.set(command, []);
                cases.get(command)!.push(JSON.stringify([kind.name, textAt(commandCase.at)]));
            }
        }
        for (const command of written.commandsOf(declaration)) {
            if (!texts.has(command.id)) {
                texts.set(command.id, JSON.stringify([command.ofKind, textAt(command.at), cases.get(command.name)?.sort()]));
            }
        }
    }
    return texts;
}

export const questionKey = ({ policy, event, aggregate, command, after }: PolicyQuestion) => JSON.stringify([policy, event, aggregate, command, after]);

type Change = 'new' | 'touched' | 'answer-added' | 'answer-changed' | 'reopened';
export interface TouchReason {
    kind: 'policy' | 'target' | 'emitter' | 'initiator';
    name: string;
    commands?: string[];
}
export type ReportQuestion = PolicyQuestion & { change?: Change; previousAnswer?: PolicyQuestion['answer']; touchedBy?: TouchReason[] };
export interface GoneQuestion {
    question: PolicyQuestion;
    reason: 'model-changed';
}

export function compareQuestions(current: QuestionModel, baseline: QuestionModel, questions: PolicyQuestion[]) {
    const previous = policyQuestions(baseline.model);
    const previousTopicIds = new Set(previous.flatMap(({ topics }) => topics.map(({ id }) => id)));
    const currentTopicIds = new Set(questions.flatMap(({ topics }) => topics.map(({ id }) => id)));
    const previousByKey = new Map(previous.map((question) => [questionKey(question), question]));
    const currentByKey = new Map(questions.map((question) => [questionKey(question), question]));
    const beforeTexts = declarationTexts(baseline);
    const afterTexts = declarationTexts(current);
    const declarationChanged = (id: string) => beforeTexts.get(id) !== afterTexts.get(id);

    type Topic = PolicyQuestion['topics'][number];
    const touches = new Map<string, Map<string, TouchReason>>();
    const topicIds = new Set<string>();
    const topicChanges = new Map<string, { from: string; to: string }>();
    const changed = new Map<string, ReportQuestion>();
    const gone: GoneQuestion[] = [];

    for (const key of new Set([...currentByKey.keys(), ...previousByKey.keys()])) {
        const before = previousByKey.get(key);
        const now = currentByKey.get(key);
        const question = now ?? before!;
        const { aggregate, command, after, policy } = question;
        const oldTopics = before?.topics ?? [];
        const newTopics = now?.topics ?? [];
        const oldIds = new Set(oldTopics.map(({ id }) => id));
        const newIds = new Set(newTopics.map(({ id }) => id));
        const removed = oldTopics.filter(({ id }) => !newIds.has(id));
        const added = newTopics.filter(({ id }) => !oldIds.has(id));
        const oldTopicsByNewId = new Map<string, Topic[]>();
        if (now) {
            for (const from of removed) {
                if (currentTopicIds.has(from.id)) continue;
                for (const to of added.length ? added : newTopics) {
                    if (from.id === to.id) continue;
                    topicChanges.set(JSON.stringify([from.id, to.id]), { from: from.id, to: to.id });
                    const sources = oldTopicsByNewId.get(to.id) ?? [];
                    sources.push(from);
                    oldTopicsByNewId.set(to.id, sources);
                }
            }
        }

        const policyReasons: TouchReason[] = [];
        for (const name of new Set([policy, ...question.initiatorPolicies, ...(before?.initiatorPolicies ?? [])])) {
            if (declarationChanged(name)) policyReasons.push({ kind: 'policy', name });
        }

        function aggregateReasons(kind: 'target' | 'emitter' | 'initiator', refs: PolicyQuestion['initiator'][]): TouchReason[] {
            const byAggregate = new Map<string, Set<string>>();
            for (const { aggregate, command } of refs) {
                const commands = byAggregate.get(aggregate) ?? new Set<string>();
                commands.add(command);
                byAggregate.set(aggregate, commands);
            }
            return [...byAggregate].flatMap<TouchReason>(([name, commands]) => {
                const changedCommands = [...commands].filter((command) => declarationChanged(commandId(name, command)));
                if (changedCommands.length) return [{ kind, name, commands: changedCommands }];
                return kind !== 'initiator' && declarationChanged(name) ? [{ kind, name }] : [];
            });
        }

        const targets = aggregateReasons('target', [
            { aggregate, command },
            { aggregate, command: after },
        ]);
        const initiators = aggregateReasons('initiator', [question.initiator, ...(before ? [before.initiator] : [])]);
        const allReasons = new Map<string, TouchReason>();
        const sameAnswer = JSON.stringify(before?.answer) === JSON.stringify(now?.answer);
        for (const topic of [...newTopics, ...removed]) {
            const relatedEmitters = [topic, ...oldTopics.filter(({ id }) => id === topic.id), ...(oldTopicsByNewId.get(topic.id) ?? [])].flatMap(
                ({ emitter }) => (emitter ? [emitter] : []),
            );
            const emitters = aggregateReasons('emitter', relatedEmitters);
            // Every emitting aggregate can affect the scenario. Only this topic's emitting command makes its touch strong.
            for (const name of new Set([...(before?.emittedBy ?? []), ...(now?.emittedBy ?? [])].map(({ aggregate }) => aggregate))) {
                if (declarationChanged(name) && !emitters.some((reason) => reason.name === name)) emitters.push({ kind: 'emitter', name });
            }
            const reasons = [
                ...policyReasons,
                ...targets,
                ...emitters,
                ...initiators.filter(({ name, commands }) =>
                    commands?.some((command) => ![...targets, ...emitters].some((r) => r.name === name && r.commands?.includes(command))),
                ),
            ];
            if (reasons.length || !sameAnswer || !oldIds.has(topic.id) || !newIds.has(topic.id)) {
                topicIds.add(topic.id);
                const topicReasons = touches.get(topic.id) ?? new Map<string, TouchReason>();
                for (const reason of reasons) {
                    const reasonKey = JSON.stringify(reason);
                    topicReasons.set(reasonKey, reason);
                    allReasons.set(reasonKey, reason);
                }
                touches.set(topic.id, topicReasons);
            }
        }

        if (!now) gone.push({ question, reason: 'model-changed' });
        else if (!before) changed.set(key, { ...now, change: 'new' });
        else if (!sameAnswer) {
            const change = !before.answer ? 'answer-added' : !now.answer ? 'reopened' : 'answer-changed';
            changed.set(key, { ...now, change, ...(before.answer && { previousAnswer: before.answer }) });
        } else if (allReasons.size || removed.length || added.length) {
            changed.set(key, { ...now, change: 'touched', ...(allReasons.size && { touchedBy: [...allReasons.values()] }) });
        }
    }
    return { changed, gone, topicIds, previousTopicIds, touches, topicChanges: [...topicChanges.values()] };
}
