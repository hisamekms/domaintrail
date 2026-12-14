import { resolveSourcesConfig, validateSourcesConfig, type SourcesConfigFile } from '@domaintrail/analysis';
import { resolveGenerationConfig, validateGenerationConfig, type GenerationConfigFile } from '@domaintrail/generation';
import { DOMAIN_LANGUAGE } from '@domaintrail/modeling';

export class ConfigError extends Error {}

/** JSON with comments and trailing commas (JSONC). */
export function parseJsonc(text: string, file = 'config'): unknown {
    let out = '';
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        if (ch === '"') {
            const start = i++;
            while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
            out += text.slice(start, ++i);
        } else if (ch === '/' && text[i + 1] === '/') {
            while (i < text.length && text[i] !== '\n') i++;
        } else if (ch === '/' && text[i + 1] === '*') {
            const end = text.indexOf('*/', i + 2);
            i = end === -1 ? text.length : end + 2;
        } else {
            out += ch;
            i++;
        }
    }
    try {
        return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
    } catch (e) {
        throw new ConfigError(`${file}: invalid JSON: ${e instanceof Error ? e.message : String(e)}`);
    }
}

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function validateLanguageConfig(raw: Record<string, unknown>, fail: (msg: string) => never): void {
    if (raw.language !== undefined && (typeof raw.language !== 'number' || !Number.isInteger(raw.language) || raw.language < 0))
        fail(`'language' must be a whole number from 0 (the DomainTrail language version), got ${JSON.stringify(raw.language)}`);
    if (typeof raw.language === 'number' && raw.language > DOMAIN_LANGUAGE)
        fail(`'language' is ${raw.language}, newer than this dt's language (${DOMAIN_LANGUAGE}): update dt`);
}

/** The settings used by the filesystem-free model checks. */
export function resolveModelConfig(text?: string) {
    const file = 'domaintrail.jsonc';
    const raw = text === undefined ? {} : parseJsonc(text, file);
    const fail = (message: string): never => {
        throw new ConfigError(`${file}: ${message}`);
    };
    if (!isObject(raw)) return fail('expected an object');
    validateLanguageConfig(raw, fail);
    validateSourcesConfig(raw, fail);
    validateGenerationConfig(raw, fail);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the owning validators check these sections above
    const config = raw as SourcesConfigFile & GenerationConfigFile;
    return { ...resolveSourcesConfig(config), ...resolveGenerationConfig(config) };
}
