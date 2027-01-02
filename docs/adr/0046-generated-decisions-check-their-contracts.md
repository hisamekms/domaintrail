# ADR 0046: Generated decision constructors check their contracts

- Status: accepted, implemented (2026-11-29)
- Date: 2026-11-29
- Amends: [ADR 0019](0019-command-changes-and-decisions.md) (decision constructors), [ADR 0043](0043-typescript-ensures-runtime.md)
  (postcondition wiring)
- Amended by [ADR 0057](0057-check-result-invariants-in-decisions.md), which adds result invariant checks after postconditions.

## Context

Commands have generated requirements, selection rules and postconditions, but the former runtime API let each caller
choose which checks to wire. A decision implementation could therefore omit a check and still type-check. The model
already provides the command's shape, target outcomes, availability and checks, so generated TypeScript can bind these
pieces once for each command.

## Decision

### D1. One generated constructor per command

Generate `decide<Command><Aggregate>` in the aggregate's context module. Its handler type is the existing
`<Command><Aggregate>Decision`; its result is exactly `<Command><Aggregate>Command`. It binds the aggregate shape,
outcome targets, availability and generated contract checks. The generic `decide`, `decideNamed`, `decideByKind`,
`Verify` and `ChoiceVerifier` remain runtime implementation details and are not re-exported from generated indexes.

### D2. Requirements run before the handler

The runtime first checks that the aggregate's kind and source state are valid for the command. It then evaluates
requirements in declaration order, calls the selected handler, checks the choice, and finally checks postconditions.
The first failing requirement returns its declared `else` error without calling the handler. Each error field is built
from a source with the same name **and type**, in this order: a command parameter, a uniquely matching parameter field,
then an aggregate field. A source must be present whenever the error field is required; for an `on`-case requirement,
the aggregate source may be read after narrowing to that kind (and state where relevant). Common requirements may use
only fields present across all applicable kinds and states. An optional error field with no usable source is omitted.
If a required error field cannot be built under these rules, `extras.rejects` is required with a callback for each such
requirement. Requirements without an expression require `extras.checks`, with the generated
`<Command>DeclaredRequires` shape. The `extras` parameter is absent when neither is needed.

### D3. Choice is bound

For commands with choice rules, generated applicable-outcome and choice functions are passed automatically. An
external choice check is supplied through `extras.checks`; that member is required in the constructor type. The runtime
checks choice only after the handler succeeds.

### D4. Postconditions always run

Whenever the check emitter generates a postcondition check, the bound constructor passes
`check<Command><Aggregate>Ensures`. The emitter is the single source of truth for whether the check exists. Callers
cannot turn it off. Its violation throws `DomainTrail postcondition violated`, after the handler and choice checks.
The corrected benchmark measures a whole carried-list bound decision at about 0.30 microseconds for 1,000 items,
deep rebuilt owned-entity equality at about 15.1 microseconds, and the complete shop invariant check at about 49.4
microseconds. See [runtime benchmark](../plans/formal-verification/bench.md); these are directional single-process
medians, not CI gates.

### D5. Keep the runtime fast on common collection checks

Retain the identity shortcut for unchanged values and use `Set`-based distinct checks where element keys are available.
With deep rebuilt owned entities, the corrected benchmark measures equality of 1,000 entities at about 15.1
microseconds, close to the handwritten 14.7 microseconds. The shop's 1,000-item invariant check measures about 49.4
microseconds; the only valid comparison to the old harness is its `checkOrder` row, 5.7 milliseconds before versus
41 microseconds in its original corrected run. Other old “before” rows used a different harness; the benchmark now
also runs the corrected harness against the `origin/feat/formal-verification` generator for comparable rows.
The corrected rows meet the task's 1 µs carried-reference overhead and 100 µs rebuilt-list ceiling; the measured
`decide` workloads scale approximately linearly. Measurements support the implementation but are not timing guarantees.

### D6. Migration

Callers replace generic constructors with the generated bound constructor and keep only the decision handlers and
required extras. They remove manual requirement checks from handlers. Applications that previously called
`check<Command>RequiresWith` move those predicates to `extras.checks`; custom requirement errors move to
`extras.rejects`. Postconditions now run automatically. The old functions stay exported from the runtime module for
the staged migration, but generated context indexes expose only bound constructors and public helpers.

## Alternatives considered

- **Opt-in `Verify`:** rejected because an AI or human implementing a command can forget to wire it, which recreates
  the original gap.
- **Lint rule:** rejected because it is weaker than making the only user-facing constructor bind the checks, and
  cannot guarantee runtime validation.
- **Runtime flag:** rejected because per-call opt-in has the same omission problem and makes contract enforcement
  depend on caller configuration.

## Consequences

The generated command constructor is now the normal and supported implementation API. Generic runtime functions remain
available only through the internal runtime module for generator/runtime tests and staged implementation internals.
Generated indexes no longer export `Verify` or `ChoiceVerifier`, so those names are no longer reserved against model
elements (M011).
