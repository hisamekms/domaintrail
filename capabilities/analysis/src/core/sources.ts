// The `sources` section of domaintrail.jsonc (ADR 0027, Project analysis and configuration: the analysis owns it):
// which files below the root are the project's sources, its defaults and its validation. The app composes it with the
// other sections; the workspace receives what it needs (`sourceSelection`) as a value and knows none of them.
import picomatch from 'picomatch';
import type { SourceFile } from '@domaintrail/kernel';

export const isModelSource = ({ path }: SourceFile): boolean => path.endsWith('.dt');

/** The sources without a `sources` setting: every `.dt` and `.dtes` file. */
export const DEFAULT_SOURCES = ['**/*.dt', '**/*.dtes'];

/** Directories never scanned or watched. */
export const IGNORED_DIRS: ReadonlySet<string> = new Set(['node_modules', '.git', '.domaintrail']);

/** The keys of the section, by where they sit in the file (`''`: the top level). */
export const SOURCES_CONFIG_KEYS: Readonly<Record<string, readonly string[]>> = { '': ['sources', 'respectGitignore'] };

/** The section in the config file. */
export interface SourcesConfigFile {
    /** Globs of DSL files (`.dt` and `.dtes`); `!pattern` excludes. Default: `**\/*.dt`, `**\/*.dtes`. */
    sources?: string[];
    /** Whether files and directories ignored by `.gitignore` are skipped when finding sources. Default: true. */
    respectGitignore?: boolean;
}

/** The section resolved: every default applied. */
export interface ResolvedSourcesConfig {
    sources: string[];
    respectGitignore: boolean;
}

/** Checks the section's keys of the config file's top level; `fail` throws. */
export function validateSourcesConfig(
    config: Record<string, unknown>,
    fail: (msg: string) => never,
    isAbsolute = (pattern: string): boolean => pattern.startsWith('/'),
): void {
    const sources = config.sources;
    if (sources !== undefined && (!Array.isArray(sources) || sources.some((s) => typeof s !== 'string'))) {
        fail("'sources' must be an array of glob strings");
    }
    if (Array.isArray(sources)) {
        if (!sources.some((s) => !String(s).startsWith('!'))) fail("'sources' needs at least one include pattern");
        for (const s of sources.map(String)) {
            const pattern = s.replace(/^!/, '');
            if (pattern.split('/').includes('..') || isAbsolute(pattern)) {
                fail(`'sources' must stay inside the directory of the config file: '${s}'`);
            }
        }
    }
    if (config.respectGitignore !== undefined && typeof config.respectGitignore !== 'boolean') fail("'respectGitignore' must be true or false");
}

/** The section with its defaults (validated). */
export function resolveSourcesConfig(config: SourcesConfigFile = {}): ResolvedSourcesConfig {
    return { sources: config.sources ?? DEFAULT_SOURCES, respectGitignore: config.respectGitignore ?? true };
}

/** Matches root-relative paths against `sources` (`!` patterns exclude); nothing under `IGNORED_DIRS` matches. */
export function matchSourcePaths(sources: readonly string[], windows?: boolean): (relativePath: string) => boolean {
    const glob = (s: string) => picomatch(s, { dot: true, windows });
    const include = sources.filter((s) => !s.startsWith('!')).map(glob);
    const exclude = sources.filter((s) => s.startsWith('!')).map((s) => glob(s.slice(1)));
    return (p) => {
        if (p.split('/').some((seg) => IGNORED_DIRS.has(seg))) return false;
        return include.some((m) => m(p)) && !exclude.some((m) => m(p));
    };
}
