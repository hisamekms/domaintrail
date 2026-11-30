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
import { createGitRevisions, UnknownRevisionError } from '@domaintrail/visualization';
import { CstUtils, isLeafCstNode } from 'langium';
import type { ResolvedConfig } from '../config/config.js';

export class QuestionBaselineError extends Error {}

export const isModelSource = ({ path }: SourceFile): boolean => path.endsWith('.dt');

export async function questionBaseline(cfg: ResolvedConfig, ref: string) {
    const git = createGitRevisions(cfg.root);
    if (!(await git.gitDirs())) throw new QuestionBaselineError(`--base requires a Git repository (workspace: ${cfg.root}).`);
    const sources = await git
        .resolveCommit(ref)
        .then(({ hash }) => git.sourcesAt(hash, cfg.sources))
        .catch((error: unknown) => {
            if (error instanceof UnknownRevisionError) throw new QuestionBaselineError(`Unknown Git revision '${ref}'.`);
            const message = error instanceof Error ? error.message : String(error);
            throw new QuestionBaselineError(`Could not read the model at '${ref}': ${message}`);
        });
    const analysis = await analyzeDomain(sources.filter(isModelSource));
    if (!analysis.model || analysis.diagnostics.some(({ code }) => code === 'SYNTAX')) {
        throw new QuestionBaselineError(`The model at '${ref}' has syntax errors and cannot be compared.`);
    }
    return { ...analysis, model: analysis.model };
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

const questionKey = ({ policy, event, aggregate, command, after }: PolicyQuestion) => JSON.stringify([policy, event, aggregate, command, after]);

type Change = 'new' | 'touched' | 'answer-added' | 'answer-changed' | 'reopened';
interface TouchReason {
    kind: 'policy' | 'target' | 'emitter';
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
    const previousByKey = new Map(previous.map((question) => [questionKey(question), question]));
    const currentByKey = new Map(questions.map((question) => [questionKey(question), question]));
    const beforeTexts = declarationTexts(baseline);
    const afterTexts = declarationTexts(current);
    const declarationChanged = (id: string) => beforeTexts.get(id) !== afterTexts.get(id);

    const changed: ReportQuestion[] = questions.flatMap((question): ReportQuestion[] => {
        const before = previousByKey.get(questionKey(question));
        if (!before) return [{ ...question, change: 'new' }];
        if (!before.answer && question.answer) return [{ ...question, change: 'answer-added' }];
        if (before.answer && !question.answer) return [{ ...question, change: 'reopened', previousAnswer: before.answer }];
        if (JSON.stringify(before.answer) !== JSON.stringify(question.answer)) {
            return [{ ...question, change: 'answer-changed', previousAnswer: before.answer }];
        }
        const { aggregate, command, after, policy } = question;
        const touchedBy: TouchReason[] = [];
        if (declarationChanged(policy)) touchedBy.push({ kind: 'policy', name: policy });

        const recordAggregate = (kind: 'target' | 'emitter', name: string, commands: Iterable<string>) => {
            if (!declarationChanged(name)) return;
            const changedCommands = [...commands].filter((command) => declarationChanged(commandId(name, command)));
            touchedBy.push({ kind, name, ...(changedCommands.length && { commands: changedCommands }) });
        };
        recordAggregate('target', aggregate, [command, after]);
        const emitters = new Map<string, Set<string>>();
        for (const { aggregate, command } of [...before.emittedBy, ...question.emittedBy]) {
            const commands = emitters.get(aggregate) ?? new Set<string>();
            commands.add(command);
            emitters.set(aggregate, commands);
        }
        for (const [name, commands] of emitters) recordAggregate('emitter', name, commands);
        return touchedBy.length ? [{ ...question, change: 'touched', touchedBy }] : [];
    });
    const gone = previous.flatMap((question): GoneQuestion[] => {
        const now = currentByKey.get(questionKey(question));
        if (!now) return [{ question, reason: 'model-changed' }];
        return [];
    });
    const untouchedOpen = questions.filter(({ answer }) => !answer).length - changed.filter(({ answer }) => !answer).length;
    return { changed, gone, untouchedOpen };
}
