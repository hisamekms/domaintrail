# ADR 0052: A filesystem-free beta library API

- Status: accepted
- Date: 2026-12-14
- Related: [ADR 0027](0027-domain-and-application-boundaries.md), [ADR 0040](0040-semantic-ir-and-stable-identities.md)

## Context

Consumers such as Cloudflare Workers need to check and inspect DomainTrail models using source text they already have.
The CLI discovers files and configuration on disk. The project analysis already accepts source text, and Langium can
parse it using an empty filesystem.

## Decision

Publish an ES module at `domaintrail/unstable`. The name marks the API as beta. The entry point and its result shapes
carry no compatibility promise before 1.0, consistent with ADR 0040's policy for the beta Semantic IR.

`checkModel(sources, configText?)` is asynchronous. `sources` is a record of workspace-relative paths with forward
slashes and their source text. `configText` is optional `domaintrail.jsonc` text. The shared configuration parser and
validators honor `language`, `sources`, and the generation settings used by the model checks. Invalid JSONC or
invalid settings in those sections reject the promise. Callers supply the set of available files.

The result is `{ schemaVersion, diagnostics, model }`. `diagnostics` uses the same entries and ordering as
`dt check --json` for static model checks, including syntax, linking, Modeling and Event Storming rules, and generated
TypeScript name checks. `model` uses the same whole-model JSON document as `dt show --all --format json`, including its
schema version. It reflects the `.dt` sources, as that command does. It is null when no `.dt` sources are selected or
when a selected `.dt` source has a syntax error. Otherwise the model is shown as far as it resolves. The initial
schema version is 1.

The API excludes Git and revision comparisons (`--base` and `--rev`), `.gitignore`, local config discovery and
overrides, workspace state, journey-file checks (J001–J003), knowledge-file checks (K001–K002), and the separate
decision report. It also excludes generation, formal verification, declaration diff (#226), and rename
correspondence (#227).

The distributed entry and its reachable runtime code must avoid `node:*` imports and the Node globals `process`,
`Buffer`, and `require`. Build the source entry for the browser with builtins external so the import check
can reject them. The build applies specific browser fallbacks in Lodash, Picomatch, Langium, and vscode-uri,
including a virtual POSIX root for URI resolution. It selects the adopted syntax in the Modeling trial module.
Global references elsewhere stay visible to the checks.

The architecture test builds the source and compares it with the published export. It lints the bundle for Node
globals, rejects direct property access on substituted `undefined` values, and exercises the bundle in an isolated
JavaScript context that rejects Node global access. Langium and its empty filesystem suffice for parsing. The API
loads no WASM and has no tree-sitter dependency.

## Alternatives considered

- Publish a stable library entry now. The API and its result schema are still evolving.
- Wrap the CLI or run the parser through a virtual filesystem. In-memory parsing and analysis already provide the
  required inputs.

## Consequences

The CLI and the library use the same analysis, diagnostic conversion, and model serialization. Consumers can pair
the result's `schemaVersion` with the DomainTrail package version they have installed. A manual Cloudflare Workers
smoke test with the published entry is follow-up work.
