import { analyze, isModelSource, matchSourcePaths } from '@domaintrail/analysis';
import { jsonDiagnostic, type JsonDiagnostic } from '@domaintrail/kernel';
import { isStormingFile } from '@domaintrail/storming';
import { showAllJson, WHOLE_MODEL_SCHEMA_VERSION, type WholeModelJson } from './cli/show.js';
import { resolveModelConfig } from './config/model.js';

export interface CheckModelResult {
    schemaVersion: typeof WHOLE_MODEL_SCHEMA_VERSION;
    diagnostics: JsonDiagnostic[];
    /** Null when no .dt sources are selected or when any selected .dt source has a syntax error. */
    model: WholeModelJson | null;
}

/**
 * Checks in-memory .dt and .dtes sources and shows the resolved .dt model.
 * Paths are workspace-relative and use forward slashes. The optional configuration is JSONC text.
 */
export async function checkModel(sources: Readonly<Record<string, string>>, configText?: string): Promise<CheckModelResult> {
    const config = resolveModelConfig(configText);
    const matches = matchSourcePaths(config.sources, false);
    const selected = Object.keys(sources)
        .sort()
        .map((path) => ({ path, text: sources[path] }))
        .filter((source) => (isModelSource(source) || isStormingFile(source.path)) && matches(source.path));
    const domain = selected.filter(isModelSource);
    const checked = await analyze(selected, config);
    let model: WholeModelJson | null = null;
    if (domain.length > 0 && checked.syntaxOk) {
        // As with dt show, resolve the .dt model independently of any .dtes sources.
        const shown = domain.length === selected.length ? checked : await analyze(domain, config);
        if (shown.model) {
            const errors = shown.diagnostics.filter(({ severity }) => severity === 'error').length;
            model = JSON.parse(showAllJson(shown.model, errors));
        }
    }
    return { schemaVersion: WHOLE_MODEL_SCHEMA_VERSION, diagnostics: checked.diagnostics.map(jsonDiagnostic), model };
}
