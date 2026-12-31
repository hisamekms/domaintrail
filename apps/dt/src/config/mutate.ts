import { staysInside } from '@domaintrail/generation';
import { isObject } from './model.js';

export const MUTATE_CONFIG_KEYS = { '': ['mutate'], mutate: ['runner', 'tests'] };

export interface MutateConfig {
    runner: 'bun' | 'node';
    tests: readonly string[];
}

export function validateMutateConfig(section: unknown, fail: (msg: string) => never): void {
    if (section === undefined) return;
    if (!isObject(section)) return fail("'mutate' must be an object");
    for (const key of Object.keys(section)) if (!MUTATE_CONFIG_KEYS.mutate.includes(key)) fail(`unknown key 'mutate.${key}'`);
    if (section.runner !== 'bun' && section.runner !== 'node') fail("'mutate.runner' must be bun or node");
    if (!Array.isArray(section.tests) || !section.tests.length) fail("'mutate.tests' must be a non-empty array of glob strings");
    for (const pattern of section.tests) {
        if (typeof pattern !== 'string' || !pattern.trim() || pattern.includes('\0')) fail("'mutate.tests' must contain non-empty glob strings");
        if (!staysInside(pattern)) fail(`'mutate.tests' must stay inside the workspace: ${JSON.stringify(pattern)}`);
    }
}
