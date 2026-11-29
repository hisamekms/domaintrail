import { GENERATED_MARKER, type GeneratedFile } from './typescript.js';

/** oxlint configuration that consumers extend from their project configuration. */
export function domainLintConfig(files: readonly string[]): GeneratedFile {
    const rules: Record<string, unknown> = {
        'no-restricted-imports': [
            'error',
            {
                patterns: [
                    {
                        group: [
                            '*',
                            '!domaintrail',
                            '!domaintrail/**',
                            '!./**',
                            '!../**',
                            '**/app/**',
                            '**/application/**',
                            '**/infra/**',
                            '**/infrastructure/**',
                            '**/app',
                            '**/application',
                            '**/infra',
                            '**/infrastructure',
                            '**/app.*',
                            '**/application.*',
                            '**/infra.*',
                            '**/infrastructure.*',
                            '**/node_modules/**',
                        ],
                        message: 'Domain decisions import only domain code, generated contracts and domaintrail runtime.',
                    },
                ],
            },
        ],
        'no-restricted-globals': [
            'error',
            {
                globals: [
                    'Date',
                    'crypto',
                    'fetch',
                    'process',
                    'globalThis',
                    'global',
                    'setTimeout',
                    'setInterval',
                    'clearTimeout',
                    'clearInterval',
                    'queueMicrotask',
                    'setImmediate',
                    'Bun',
                    'window',
                    'self',
                    'performance',
                    'require',
                    'navigator',
                    'location',
                    'document',
                    'localStorage',
                    'sessionStorage',
                    'indexedDB',
                    'XMLHttpRequest',
                    'WebSocket',
                    'EventSource',
                    'Worker',
                    'Temporal',
                    'Deno',
                ].map((name) => ({
                    name,
                    message: `${name} is an effect; pass its value as a parameter.`,
                })),
            },
        ],
        'no-restricted-properties': [
            'error',
            { object: 'Math', property: 'random', message: 'Pass randomness as a parameter.' },
            { object: 'performance', property: 'now', message: 'Pass the current time as a parameter.' },
        ],
        'typescript/no-unsafe-type-assertion': 'error',
    };
    return {
        path: 'oxlint.domain.json',
        content: `${GENERATED_MARKER}\n${JSON.stringify(
            {
                $schema: 'https://raw.githubusercontent.com/oxc-project/oxc/main/npm/oxlint/configuration_schema.json',
                overrides: [{ files, plugins: ['typescript'], rules }],
            },
            null,
            2,
        )}\n`,
    };
}
