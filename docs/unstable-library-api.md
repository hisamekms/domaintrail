# Check a model in memory

`domaintrail/unstable` is a beta API for JavaScript runtimes such as Cloudflare Workers. It has no compatibility
promise before 1.0. Pass source text keyed by workspace-relative paths and, optionally, `domaintrail.jsonc` text.

```ts
import { checkModel } from 'domaintrail/unstable';

const { schemaVersion, diagnostics, model } = await checkModel(
    { 'sales/catalog.dt': 'context Sales { value Product { name: String } }' },
    '{ "sources": ["sales/**/*.dt"] }',
);
```

Diagnostics follow `dt check --json` for the supplied model sources. The model follows
`dt show --all --format json` and is `null` when the selected `.dt` sources have syntax errors or are empty.
See the supported checks and settings in [ADR 0052](adr/0052-unstable-library-api.md).
