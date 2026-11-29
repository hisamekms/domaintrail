# ADR 0047: Domain-layer purity through generated lint configuration

- Status: Accepted
- Date: 2026-11-29
- Related: [ADR 0019](0019-command-changes-and-decisions.md) (pure decisions), [ADR 0043](0043-typescript-ensures-runtime.md)
  (executable contracts), [ADR 0046](0046-generated-decisions-check-their-contracts.md) (enforced contracts)
- Related: [the trilemma](../plans/formal-verification/mapping.md) (Phase 0 rationale)

## Context

The formal-verification trilemma and T5 require executable evidence while DomainTrail decisions remain pure. TypeScript
types describe inputs and outputs but cannot stop a decision from reading the clock, randomness or I/O, or importing an
application adapter. A repository-wide hand-written architecture test can detect some violations, but consumers need an
easy rule at the actual domain file boundary.

## Decision

`dt generate ts` writes `oxlint.domain.json` beside the generated contracts only when `generate.ts.domain` is set to a
non-empty string or glob array. An absent or empty array opts out silently. Consumers extend it from their existing
oxlint configuration. The `files` globs are resolved relative to the oxlint config that extends the generated file;
put that config beside `domaintrail.jsonc` so the setting can use the same project-relative paths. In a monorepo, define
the glob relative to the extending config's location (for example, `apps/shop/src/domain/**/*.ts` from the root config,
or `src/domain/**/*.ts` from `apps/shop/.oxlintrc.json`). The generator does not replace the consumer's config.

The override enables the TypeScript plugin and `no-restricted-imports`, `no-restricted-globals`, `no-restricted-properties`, and
`typescript/no-unsafe-type-assertion`. It prohibits Node built-ins, conventional sibling application/infrastructure
imports, package imports other than `domaintrail` and relative imports other than app/infra paths, clock and I/O globals,
and `Math.random`. `Date` is prohibited as a global, which also disallows otherwise-pure `new Date(milliseconds)` and
`Date.parse`; domain decisions take time values as parameters instead. The rules explain briefly that effects and their
results belong in parameters. `console` remains allowed because diagnostic logging is not itself a domain decision result.

oxlint 1.90's schema supports the single allow-only import pattern group, messages for patterns/globals/properties,
plugins on overrides, and the type assertion rule. The group allows `domaintrail`, relative imports and generated
contracts, and rejects `app`, `application`, `infra`, and `infrastructure` directory and filename patterns, plus
`node_modules` imports. It cannot infer a project's directory
taxonomy from one glob, or establish semantic purity of helper functions reached indirectly. Consumers must declare
accurate domain file globs and keep application code out of that set. `dt generate ts` warns when a domain glob matches
generated output such as `<out>/_runtime.ts` or a generated tests directory; keep generated output outside the domain
globs or ignore it. The generated lint file always goes to `generate.ts.out`, even when `--out` redirects TypeScript.
The generator emits no ESLint config; an equivalent
ESLint configuration is deferred.

## Consequences

Shop opts in with `src/domain/**/*.ts`, extends the generated file from its oxlint config, and tests both clean linting
and deliberate violations. This lint is a guardrail, not a proof; generated contracts and runtime checks remain the
executable contract.
