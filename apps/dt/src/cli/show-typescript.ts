import { lstat, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { GeneratedExport, GeneratedFile } from '@domaintrail/generation';
import type { ShowTarget } from './show.js';

interface ShowTypeScript {
    upToDate: boolean;
    modules: { kind: 'domain' | 'tests'; path: string; exportCount: number; otherExportCount?: number }[];
    exports: (Omit<GeneratedExport, 'declaration'> & { path: string })[];
    declarations?: { name: string; text: string }[];
}

function targetScope(target: ShowTarget): { name: string; context: string } {
    switch (target.kind) {
        case 'context':
            return { name: target.name, context: target.name };
        case 'function':
            return { name: `${target.context}.${target.fn.name}`, context: target.context };
        case 'element':
            return { name: target.el.id, context: target.el.context };
        case 'state':
            return { name: `${target.agg.id}.${target.state.name}`, context: target.agg.context };
        case 'command':
            return { name: `${target.agg.id}.${target.command.name}`, context: target.agg.context };
    }
}

export async function showTypeScript(root: string, target: ShowTarget, files: readonly GeneratedFile[]): Promise<ShowTypeScript> {
    const { name, context } = targetScope(target);
    const aggregate = target.kind === 'element' && target.el.kind === 'aggregate';
    const view: ShowTypeScript = { upToDate: true, modules: [], exports: [] };
    const statuses: Promise<boolean>[] = [];
    for (const file of files) {
        if (file.context !== context || !file.module || !file.exports) continue;
        const absolute = path.resolve(root, file.path);
        const relative = path.relative(process.cwd(), absolute).split(path.sep).join('/');
        const exports = file.exports.filter((entry) => entry.element === name || (aggregate && entry.element.startsWith(`${name}.`)));
        view.modules.push({
            kind: file.module,
            path: relative,
            exportCount: file.exports.length,
            ...(target.kind === 'context' && { otherExportCount: file.exports.length - exports.length }),
        });
        for (const { declaration, ...entry } of exports) {
            view.exports.push({ ...entry, path: relative });
            if (declaration && target.kind === 'command') (view.declarations ??= []).push({ name: entry.name, text: declaration });
        }
        statuses.push(moduleMatches(absolute, file.content));
    }
    view.upToDate = (await Promise.all(statuses)).every(Boolean);
    return view;
}

async function moduleMatches(file: string, expected: string): Promise<boolean> {
    try {
        return (await lstat(file)).isFile() && (await readFile(file, 'utf8')) === expected;
    } catch {
        return false;
    }
}

const exportName = (entry: ShowTypeScript['exports'][number]): string => `${entry.kind} ${entry.name} :${entry.line}`;
const COMMAND_TS_BUDGET = 1200;

export function showTypeScriptText(ts: ShowTypeScript, target: ShowTarget, root: string, full = false): string[] {
    const lines = ['', 'ts'];
    if (!ts.upToDate) lines.push(`  generated code is out of date: run dt -r ${root} generate ts`);
    const compactCommand = target.kind === 'command' && !full;
    for (const module of ts.modules) {
        const exports = ts.exports.filter(
            (entry) => entry.path === module.path && !(compactCommand && entry.kind === 'type' && /(?:Unavailable|FromAnyState|NotForKind)$/.test(entry.name)),
        );
        if (target.kind === 'context') {
            const other = module.exportCount - exports.length;
            lines.push(
                `  ${module.kind} ${module.path} (${other} other export${other === 1 ? '' : 's'})`,
                ...exports.map((entry) => `    ${exportName(entry)}`),
            );
        } else if (exports.length || module.kind === 'domain') {
            lines.push(`  ${module.kind} ${module.path}`);
            if (target.kind === 'element' && target.el.kind === 'aggregate') {
                const agg = target.el;
                const groups = new Map<string, string[]>();
                const states = new Set(agg.states.map((state) => `${agg.id}.${state.name}`));
                let omittedAvailabilityTypes = false;
                for (const entry of exports) {
                    const command = entry.element !== agg.id && !states.has(entry.element);
                    if (module.kind === 'domain' && command && entry.kind === 'type' && /(?:Unavailable|FromAnyState|NotForKind)$/.test(entry.name)) {
                        omittedAvailabilityTypes = true;
                        continue;
                    }
                    const group = command
                        ? `command ${entry.element.slice(agg.id.length + 1)}`
                        : module.kind === 'tests'
                          ? 'specs'
                          : entry.kind === 'function'
                            ? 'checks'
                            : states.has(entry.element)
                              ? 'state types'
                              : 'aggregate';
                    const names = groups.get(group) ?? [];
                    names.push(exportName(entry));
                    groups.set(group, names);
                }
                for (const [group, names] of groups) lines.push(`    ${group}: ${names.join(', ')}`);
                if (omittedAvailabilityTypes) lines.push('    All exports in --format json.');
            } else if (exports.length) {
                lines.push(`    ${exports.map(exportName).join(', ')}`);
            } else {
                lines.push('    no exports');
            }
        }
    }
    if (!compactCommand && ts.declarations?.length) {
        const declarations = ts.declarations.map(({ text }) =>
            text
                .split('\n')
                .map((line) => line.trim())
                .join(' ')
                .replaceAll(/, (?=\))/g, '')
                .replace(' = ( ', ' = ('),
        );
        const budget = COMMAND_TS_BUDGET - lines.join('\n').length - 4 * declarations.length;
        if (declarations.join('\n').length <= budget) {
            lines.push(...declarations.map((text) => `    ${text}`));
        } else {
            lines.push('    Full declarations in --format json.');
            const perDeclaration = Math.floor((budget - lines.at(-1)!.length) / declarations.length);
            if (perDeclaration > 25)
                lines.push(...declarations.map((text) => `    ${text.length <= perDeclaration ? text : text.slice(0, perDeclaration - 1) + '…'}`));
        }
    }
    return lines;
}
