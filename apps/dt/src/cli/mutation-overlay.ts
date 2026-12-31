import { createHash } from 'node:crypto';
import { mutationEdit, sourcePositions, type Analysis, type ModelMutation } from '@domaintrail/analysis';
import { requirementRecord, type MutationInstrumentation } from '@domaintrail/generation';
import type { Diagnostic, SourceFile } from '@domaintrail/kernel';
import { written, type DomainModel, type SourceModel } from '@domaintrail/modeling';
import type { MutationCommand } from './mutation-selection.js';

export function collectMutationEdits(
    sources: readonly SourceFile[],
    model: SourceModel,
    mutations: readonly ModelMutation[],
    functionBodyDependencies: ReadonlySet<string>,
) {
    const usedNames = new Set(sources.flatMap(({ text }) => text.match(/[a-zA-Z_][\w_]*/g) ?? []));
    const files = new Map(sources.map((source, index) => [source.path, { source, index, positions: sourcePositions(source.text) }]));
    const functions = new Map(model.fragments.flatMap(({ functions, shared }) => functions.map((fn) => [fn.id, { fn, shared }] as const)));
    const commandLocations = new Map<string, number>();
    for (const element of model.elements) {
        if (element.kind !== 'aggregate' || !written.commandsOf(element).length) continue;
        const { file, start } = element.at;
        commandLocations.set(file, Math.max(commandLocations.get(file) ?? 0, files.get(file)!.positions.offset(start)));
    }
    const seen = new Set<string>();
    let nextName = 1;
    return mutations.flatMap((mutation, index) => {
        const { source, index: sourceIndex, positions } = files.get(mutation.site.file)!;
        const { fn, shared } = functions.get(mutation.functionId)!;
        const edit = mutationEdit(source.text, mutation, positions);
        const prefix = source.text.slice(0, edit.start);
        const suffix = source.text.slice(edit.end);
        const digest = createHash('sha256').update(prefix, 'utf16le').update(edit.after, 'utf16le').update(suffix, 'utf16le').digest('hex');
        const key = `${source.path}\0${digest}`;
        if (seen.has(key)) return [];
        seen.add(key);
        let name: string;
        do name = `dtMutationVariant${nextName++}`;
        while (usedNames.has(name));
        const declaration = {
            start: positions.offset(fn.at.start),
            end: positions.offset(fn.at.end),
            nameStart: positions.offset(fn.nameAt.start),
            nameEnd: positions.offset(fn.nameAt.end),
        };
        // Transition validators expose command and outcome source lines in their result.
        const lines = (text: string) => text.match(/\r\n|\r|\n/g)?.length ?? 0;
        const movesCommand = (commandLocations.get(source.path) ?? 0) > edit.end && lines(edit.before) !== lines(edit.after);
        return [
            {
                mutation,
                source,
                sourceIndex,
                positions,
                edit,
                declaration,
                shared,
                name,
                writtenName: fn.name,
                token: String(index),
                standalone: functionBodyDependencies.has(fn.id) || movesCommand,
            },
        ];
    });
}

export function collectRequirementMutations(sources: readonly SourceFile[], selected: readonly MutationCommand[]) {
    const files = new Map(sources.map(({ path, text }) => [path, { text, positions: sourcePositions(text) }]));
    const candidates = selected.flatMap(({ command, aggregate, context, id }) => {
        const clauses = [
            ...command.requirements.map((clause) => ({ clause, kind: undefined })),
            ...written
                .kindsOf(aggregate)
                .flatMap((kind) =>
                    kind.cases
                        .filter((section) => section.command.text === command.name)
                        .flatMap(({ requirements }) => requirements.map((clause) => ({ clause, kind: kind.name }))),
                ),
        ];
        return clauses.flatMap(({ clause, kind }) => {
            if (!clause.expr || (clause.expr.k === 'bool' && clause.expr.value)) return [];
            const site = clause.exprAt;
            const { text, positions } = files.get(site.file)!;
            return [
                {
                    commandId: command.id,
                    command: id,
                    context,
                    site,
                    name: kind === undefined ? clause.name : `${kind}.${clause.name}`,
                    record: requirementRecord(command.id, clause.name, kind),
                    before: text.slice(positions.offset(site.start), positions.offset(site.end)),
                },
            ];
        });
    });
    return candidates.map((candidate, index) => ({ ...candidate, token: `requires-${index}` }));
}

export type RequirementMutation = ReturnType<typeof collectRequirementMutations>[number];

export type MutationEdit = ReturnType<typeof collectMutationEdits>[number];

function variantSources(sources: readonly SourceFile[], variants: readonly MutationEdit[]) {
    const files = new Map<string, { text: string; variants: { item: MutationEdit; start: number; end: number }[] }>();
    for (const item of variants) {
        const { source, edit, declaration, name, mutation, shared } = item;
        let file = files.get(source.path);
        if (!file) {
            file = { text: source.text, variants: [] };
            files.set(source.path, file);
        }
        const { text } = source;
        const header = `\n${shared ? 'shared ' : ''}context ${mutation.context} {\n`;
        const start = file.text.length + header.length;
        const body =
            text.slice(declaration.start, declaration.nameStart) +
            name +
            text.slice(declaration.nameEnd, edit.start) +
            edit.after +
            text.slice(edit.end, declaration.end);
        file.variants.push({ item, start, end: start + body.length });
        file.text += header + body + '\n}\n';
    }
    return {
        sources: sources.map((source) => {
            const file = files.get(source.path);
            return file ? { ...source, text: file.text } : source;
        }),
        files: new Map([...files].map(([path, file]) => [path, { positions: sourcePositions(file.text), variants: file.variants }])),
    };
}

function originalDiagnostic(diagnostic: Diagnostic, item: MutationEdit, offset: (position: Diagnostic['start']) => number): Diagnostic {
    const start = item.positions.position(offset(diagnostic.start));
    const end = item.positions.position(offset(diagnostic.end));
    return { ...diagnostic, start, end };
}

export function singleMutation(sources: readonly SourceFile[], item: MutationEdit) {
    const { source, sourceIndex, edit } = item;
    const text = source.text.slice(0, edit.start) + edit.after + source.text.slice(edit.end);
    return {
        sources: sources.with(sourceIndex, { ...source, text }),
        diagnostics: (errors: readonly Diagnostic[]) => {
            const positions = sourcePositions(text);
            return errors.map((error) =>
                error.file === source.path ? originalDiagnostic(error, item, (position) => edit.originalOffset(positions.offset(position))) : error,
            );
        },
    };
}

function variantDiagnostic(error: Diagnostic, item: MutationEdit, start: number, positions: ReturnType<typeof sourcePositions>): Diagnostic {
    const { declaration, name, writtenName, edit } = item;
    const nameStart = declaration.nameStart - declaration.start;
    const nameEnd = nameStart + name.length;
    const delta = name.length - (declaration.nameEnd - declaration.nameStart);
    const mapped = originalDiagnostic(error, item, (position) => {
        const local = positions.offset(position) - start;
        if (local < nameStart) return declaration.start + local;
        if (local < nameEnd) return declaration.nameStart;
        return edit.originalOffset(declaration.start + local - delta);
    });
    const alias = new RegExp(`\\b${name}\\b`, 'g');
    return {
        ...mapped,
        message: mapped.message.replace(alias, writtenName),
        hint: mapped.hint?.replace(alias, writtenName),
        elementId: item.mutation.functionId,
    };
}

interface AnalyzedMutation {
    analysis: Analysis;
    errors: Diagnostic[];
}

/** The unedited model and every independent, valid variant share the same generated entry points. */
export async function buildMutationOverlay<T>(
    sources: readonly SourceFile[],
    initial: Analysis & { model: DomainModel },
    edits: readonly MutationEdit[],
    functions: ReadonlySet<string>,
    analyzeModel: (sources: readonly SourceFile[]) => Promise<AnalyzedMutation>,
    generate: (analysis: Analysis, model: DomainModel, mutation: MutationInstrumentation) => T,
    interrupted: () => boolean,
    requirements?: MutationInstrumentation['requirements'],
) {
    const diagnostics = new Map<MutationEdit, Diagnostic[]>();
    const standalone = new Set(edits.filter((item) => item.standalone));
    let pending = edits.filter((item) => !item.standalone);
    let analysis = initial;
    while (pending.length) {
        const extended = variantSources(sources, pending);
        const result = await analyzeModel(extended.sources);
        if (interrupted()) return undefined;
        const { model } = result.analysis;
        if (model && !result.errors.length) {
            analysis = { ...result.analysis, model };
            break;
        }
        const rejected = new Map<MutationEdit, Diagnostic[]>();
        let unattributed = !result.errors.length;
        for (const error of result.errors) {
            const file = extended.files.get(error.file);
            const offset = file?.positions.offset(error.start);
            const variant = file?.variants.find(({ start, end }) => offset !== undefined && start <= offset && offset < end);
            if (!file || !variant) {
                unattributed = true;
                break;
            }
            const { item, start } = variant;
            // A generated-name conflict belongs to the temporary declaration, so verify the written edit on its own.
            if (error.code === 'M011') standalone.add(item);
            const messages = rejected.get(item) ?? [];
            messages.push(variantDiagnostic(error, item, start, file.positions));
            rejected.set(item, messages);
        }
        if (unattributed) {
            for (const item of pending) standalone.add(item);
            pending = [];
        } else {
            for (const [item, errors] of rejected) if (!standalone.has(item)) diagnostics.set(item, errors);
            pending = pending.filter((item) => !rejected.has(item));
        }
    }
    const variants = new Map<string, Map<string, string>>();
    for (const { mutation, name, token } of pending) {
        const names = variants.get(mutation.functionId) ?? new Map();
        names.set(name, token);
        variants.set(mutation.functionId, names);
    }
    return { files: generate(analysis, analysis.model, { functions, variants, requirements }), diagnostics, standalone };
}
