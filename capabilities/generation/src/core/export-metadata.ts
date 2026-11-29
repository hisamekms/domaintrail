export type ExportKind = 'function' | 'type' | 'interface' | 'const';

export interface GeneratedExport {
    name: string;
    kind: ExportKind;
    /** Qualified model name owning this export (the context for module-wide exports). */
    element: string;
    /** One-based line in the generated module. */
    line: number;
    /** Source of a command implementation contract, without its documentation comments. */
    declaration?: string;
}

export interface ModuleChunk {
    text: string;
    element: string;
    declarationChunks?: number;
}

/** Join the emitter's chunks and index declarations at their final lines, including multiline chunks and the import header. */
export function emittedModule(
    context: string,
    module: 'domain' | 'tests',
    prefix: string[],
    body: (string | ModuleChunk)[],
): { context: string; module: 'domain' | 'tests'; content: string; exports: GeneratedExport[] } {
    const chunks = body.map((chunk) => (typeof chunk === 'string' ? chunk : chunk.text));
    let line = prefix.join('\n').split('\n').length;
    const exports: GeneratedExport[] = [];
    for (const [i, chunk] of body.entries()) {
        const { element, declarationChunks } = typeof chunk === 'string' ? { element: context, declarationChunks: undefined } : chunk;
        for (const textLine of chunks[i].split('\n')) {
            const [, kind, name] = /^export (\w+) ([\w$]+)/.exec(textLine) ?? [];
            if (kind === 'function' || kind === 'type' || kind === 'interface' || kind === 'const') {
                const declaration = declarationChunks ? declarationText(chunks.slice(i, i + declarationChunks)) : undefined;
                exports.push({ name, kind, element, line: line + 1, ...(declaration && { declaration }) });
            }
            line++;
        }
    }
    return { context, module, content: [...prefix, chunks.join('\n')].join('\n'), exports };
}

function declarationText(chunks: string[]): string {
    return chunks
        .join('\n')
        .split('\n')
        .filter((line) => !/^\s*(?:\/\*\*|\*)/.test(line))
        .join('\n');
}
