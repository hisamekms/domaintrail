import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const { target, marker, calls, modules, generatedTs } = JSON.parse(readFileSync(process.env.DT_MUTATION_OVERLAY, 'utf8'));
const overlay = new Map(modules);
const reached = new Set();

export const activeMutation = process.env.DT_MUTATION_VARIANT;

export function recordCall(id) {
    if (!calls || reached.has(id)) return;
    // Each process records its first call in the same per-invocation file.
    appendFileSync(calls, id + '\n');
    reached.add(id);
}

function load(file) {
    const copy = overlay.get(file);
    if (copy === undefined) return undefined;
    const source = readFileSync(copy, 'utf8');
    if (file === target) writeFileSync(marker, '', { mode: 0o600 });
    return source;
}

if (process.versions.bun) {
    const paths = [...overlay.keys()].map((path) => path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    // Bun requires an object from an onLoad callback, so claim only the overlaid paths.
    const filter = new RegExp(`^(?:${paths.join('|')})$`);
    Bun.plugin({
        name: 'domaintrail-mutation',
        setup(builder) {
            builder.onLoad({ filter }, ({ path }) => ({ contents: load(path), loader: 'ts' }));
        },
    });
} else {
    const { registerHooks } = await import('node:module');
    const generated = new Set(generatedTs);
    registerHooks({
        resolve(specifier, context, nextResolve) {
            try {
                return nextResolve(specifier, context);
            } catch (error) {
                // Generated ESM uses .js specifiers even when consumed in place as TypeScript.
                if (
                    error.code !== 'ERR_MODULE_NOT_FOUND' ||
                    !context.parentURL?.startsWith('file:') ||
                    !specifier.startsWith('.') ||
                    !specifier.endsWith('.js')
                )
                    throw error;
                const candidate = new URL(specifier.slice(0, -3) + '.ts', context.parentURL).href;
                if (!generated.has(candidate)) throw error;
                return nextResolve(candidate, context);
            }
        },
        load(url, context, nextLoad) {
            if (url.startsWith('file:')) {
                const source = load(fileURLToPath(url));
                if (source !== undefined) return { source, format: 'module-typescript', shortCircuit: true };
            }
            return nextLoad(url, context);
        },
    });
}
