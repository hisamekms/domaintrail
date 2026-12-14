import { sep } from 'node:path';
import { DEFAULT_SOURCES, IGNORED_DIRS, matchSourcePaths } from './sources.js';

/** Matches workspace paths using the host separator. */
export function sourceMatcher(sources: readonly string[]): (relativePath: string) => boolean {
    const matches = matchSourcePaths(sources);
    return (relativePath) => matches(relativePath.split(sep).join('/'));
}

/** The workspace's matcher, directories to skip and Git ignore policy. */
export function sourceSelection(
    sources: readonly string[] = DEFAULT_SOURCES,
    respectGitignore = true,
): { matches(relPath: string): boolean; ignoredDirs: ReadonlySet<string>; respectGitignore: boolean } {
    return { matches: sourceMatcher(sources), ignoredDirs: IGNORED_DIRS, respectGitignore };
}
