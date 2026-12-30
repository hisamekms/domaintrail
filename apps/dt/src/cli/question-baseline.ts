import { realpath } from 'node:fs/promises';
import * as path from 'node:path';
import type { SourceFile } from '@domaintrail/kernel';
import { analyze, isModelSource } from '@domaintrail/analysis';
import { ast, commandId, written, type DomainAnalysis, type DomainModel, type PolicyQuestion, type Site } from '@domaintrail/modeling';
import { createGitRevisions, filesAt, gitRoot, UnknownRevisionError } from '@domaintrail/visualization';
import { findConfigFiles } from '@domaintrail/workspace';
import { isStormingFile } from '@domaintrail/storming';
import { CstUtils, isLeafCstNode } from 'langium';
import { evidenceKey, pathItems, topicFindings, type FindingGroup } from './question-items.js';
import { CONFIG_FILE_FORMAT, resolveRuleFiles, type ResolvedConfig } from '../config/config.js';

export class QuestionBaselineError extends Error {
    constructor(
        message: string,
        readonly exitCode: 2 | 3 = 3,
    ) {
        super(message);
    }
}

async function rulesAt(root: string, commit: string, start: string, explicit?: string) {
    const repo = await gitRoot(root);
    const insideRepo = (file: string) => {
        const relative = path.relative(repo, file);
        return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    };
    const { files, localFiles } = CONFIG_FILE_FORMAT;
    const candidates: string[] = [];
    if (explicit) {
        explicit = path.join(await realpath(path.dirname(explicit)), path.basename(explicit));
        if (insideRepo(explicit)) candidates.push(explicit, ...localFiles(explicit));
    } else {
        start = await realpath(start);
        for (let dir = start; insideRepo(dir); dir = path.dirname(dir)) {
            for (const name of files) {
                const file = path.join(dir, name);
                candidates.push(file, ...localFiles(file));
            }
            if (dir === repo) break;
        }
    }
    const blobs = await filesAt(repo, commit, [...new Set(candidates.map((file) => path.relative(repo, file)))]);
    const configs = new Map(blobs.map(({ path: file, text }) => [path.join(repo, file), { file: path.join(repo, file), text }]));
    const { file, local } = explicit
        ? { file: explicit, local: localFiles(explicit).find((file) => configs.has(file)) }
        : findConfigFiles({ start }, CONFIG_FILE_FORMAT, (file) => configs.has(file));
    return resolveRuleFiles(file ? configs.get(file) : undefined, local ? configs.get(local) : undefined);
}

export async function resolveModelRevision(cfg: ResolvedConfig, ref: string, option: '--base' | '--rev' | '--changed' = '--base') {
    const git = createGitRevisions(cfg.root, { reportResolveFailures: option === '--changed' });
    if (option === '--changed') {
        // Unlike the ref watcher, this command needs the cause if Git itself is unavailable or fails.
        await gitRoot(cfg.root).catch((error: unknown) => {
            const message = error instanceof Error ? error.message : String(error);
            throw new QuestionBaselineError(`${option} requires a Git repository (workspace: ${cfg.root}). ${message}`);
        });
    } else if (!(await git.gitDirs())) throw new QuestionBaselineError(`${option} requires a Git repository (workspace: ${cfg.root}).`);
    const { hash } = await git.resolveCommit(ref).catch((error: unknown) => {
        if (error instanceof UnknownRevisionError) throw new QuestionBaselineError(`Unknown Git revision '${ref}'.`);
        const message = error instanceof Error ? error.message : String(error);
        throw new QuestionBaselineError(`Could not resolve '${ref}': ${message}`);
    });
    return { git, hash, ref };
}

type ModelRevision = Awaited<ReturnType<typeof resolveModelRevision>>;

function revisionReadError(ref: string, error: unknown): never {
    const message = error instanceof Error ? error.message : String(error);
    throw new QuestionBaselineError(`Could not read the model at '${ref}': ${message}`);
}

export function readRevisionSources(cfg: ResolvedConfig, { git, hash, ref }: ModelRevision): Promise<SourceFile[]> {
    return git.sourcesAt(hash, cfg.sources).catch((error: unknown) => revisionReadError(ref, error));
}

export async function questionBaseline(cfg: ResolvedConfig, revision: ModelRevision, start: string, explicit?: string) {
    const { hash, ref } = revision;
    const [sources, rules] = await Promise.all([
        readRevisionSources(cfg, revision),
        rulesAt(cfg.root, hash, start, explicit).catch((error: unknown) => revisionReadError(ref, error)),
    ]);
    const analysis = await analyze(
        sources.filter((source) => isModelSource(source) || isStormingFile(source.path)),
        undefined,
        { reviewPolicyDeliveries: true },
    );
    if (!analysis.model || !analysis.syntaxOk) {
        throw new QuestionBaselineError(`The model at '${ref}' has syntax errors and cannot be compared.`, 2);
    }
    return { ...analysis, model: analysis.model, rules };
}

type QuestionModel = Pick<DomainAnalysis, 'documents' | 'resolveFile' | 'sourceModel' | 'expressionFacts'> & { model: DomainModel };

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
            else if (isLeafCstNode(node) && !node.hidden && !ast.isRenameClause(node.astNode)) tokens.push(node.text);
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

export interface TouchReason {
    kind: 'policy' | 'target' | 'emitter' | 'initiator';
    name: string;
    commands?: string[];
}
export type ReportQuestion = PolicyQuestion & { change?: 'new' | 'touched'; touchedBy?: TouchReason[] };
export function compareQuestions(
    current: QuestionModel,
    baseline: QuestionModel,
    questions: PolicyQuestion[],
    previous: PolicyQuestion[],
    currentItems: ReadonlyMap<string, FindingGroup>,
    previousItems: ReadonlyMap<string, FindingGroup>,
    currentOmitted: ReadonlySet<string>,
    previousOmitted: ReadonlySet<string>,
) {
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
    const gone: PolicyQuestion[] = [];
    const affectedItems = new Set<string>();
    const affectedEvidence = new Map<string, Set<string>>();
    const attributeAffectedTopics = new Set<string>();
    const removedItems = [...previousItems.values()].filter(({ id }) => !currentItems.has(id));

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
                if (currentTopicIds.has(from.id) || currentOmitted.has(from.id)) continue;
                for (const to of added.length ? added : newTopics) {
                    if (from.id === to.id || previousOmitted.has(to.id)) continue;
                    topicChanges.set(JSON.stringify([from.id, to.id]), { from: from.id, to: to.id });
                    const sources = oldTopicsByNewId.get(to.id) ?? [];
                    sources.push(from);
                    oldTopicsByNewId.set(to.id, sources);
                }
            }
        }

        const policyReasons: TouchReason[] = [];
        for (const name of new Set([
            policy,
            ...question.initiatorPolicies,
            ...(before?.initiatorPolicies ?? []),
            ...[before, now].flatMap(
                (version) => version?.findings.flatMap(({ paths }) => paths.flatMap(({ edges }) => edges.map(({ policy }) => policy))) ?? [],
            ),
        ])) {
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
        const initiators = aggregateReasons(
            'initiator',
            [before, now].flatMap((version) => version?.findings.flatMap(({ paths }) => paths.map(({ initiator }) => initiator)) ?? []),
        );
        let itemSetChanged = false;
        const allReasons = new Map<string, TouchReason>();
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
            const oldTopic = oldTopics.find(({ id }) => id === topic.id);
            const oldFindings = before && oldTopic ? topicFindings(before, oldTopic) : [];
            const newFindings = now && newIds.has(topic.id) ? topicFindings(now, topic) : [];
            const oldPaths = new Map(oldFindings.flatMap((finding) => finding.paths.map((path) => [`${finding.id}/${path.id}`, { finding, path }] as const)));
            let evidenceChanged = false;
            for (const finding of newFindings) {
                for (const path of finding.paths) {
                    const key = `${finding.id}/${path.id}` as const;
                    const prior = oldPaths.get(key);
                    oldPaths.delete(key);
                    const attributes = (finding: (typeof newFindings)[number], path: (typeof finding.paths)[number]) => [
                        finding.edge.binding,
                        finding.edge.emissions,
                        finding.transitions,
                        path.kind,
                        path.targetRelation,
                        path.edges.map(({ binding, emissions }) => [binding, emissions]),
                    ];
                    const changed = !prior || JSON.stringify(attributes(finding, path)) !== JSON.stringify(attributes(prior.finding, prior.path));
                    if (changed) evidenceChanged = true;
                    if (changed && prior) attributeAffectedTopics.add(topic.id);
                    const pathCommands = [
                        finding.edge.emitter,
                        finding.edge.target,
                        finding.competing,
                        path.initiator,
                        ...path.edges.flatMap(({ emitter, target }) => [emitter, target]),
                    ];
                    const pathPolicies = [policy, ...path.edges.map(({ policy }) => policy)];
                    const touched = reasons.some(({ kind, name, commands }) =>
                        kind === 'policy'
                            ? pathPolicies.includes(name)
                            : pathCommands.some((ref) => ref?.aggregate === name && (!commands || commands.includes(ref.command))),
                    );
                    if (changed || touched) {
                        for (const { id, evidence } of pathItems(topic.id, finding, path)) {
                            affectedItems.add(id);
                            const entries = affectedEvidence.get(id) ?? new Set<string>();
                            entries.add(evidenceKey(evidence));
                            affectedEvidence.set(id, entries);
                        }
                    }
                }
            }
            for (const { finding, path } of oldPaths.values()) {
                evidenceChanged = true;
                for (const { id } of pathItems(topic.id, finding, path)) if (currentItems.has(id)) affectedItems.add(id);
            }

            if (evidenceChanged) itemSetChanged = true;
            if (evidenceChanged || reasons.length || !oldIds.has(topic.id) || !newIds.has(topic.id)) {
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
        if (!now) gone.push(question);
        else if (!before) changed.set(key, { ...now, change: 'new' });
        else if (itemSetChanged || allReasons.size || removed.length || added.length) {
            changed.set(key, { ...now, change: 'touched', ...(allReasons.size && { touchedBy: [...allReasons.values()] }) });
        }
    }
    return {
        changed,
        gone,
        topicIds,
        previousTopicIds,
        touches,
        affectedItems,
        affectedEvidence,
        removedItems,
        previous,
        attributeAffectedTopics,
        topicChanges: [...topicChanges.values()],
    };
}
