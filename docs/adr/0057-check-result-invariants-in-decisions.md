# ADR 0057 — Check result invariants in generated decisions

- Status: accepted, implemented (2027-01-02)
- Date: 2027-01-02
- Amends [ADR 0046](0046-generated-decisions-check-their-contracts.md)

## Context

Generated decisions already enforce much of the command contract. An implementation could satisfy those checks and
still return an aggregate that violates an invariant. Detecting this depended on a contract test generating the
right command input or on the application calling the public aggregate check before writing the result.

## Decision

After a successful handler result, check the outcome choice, postconditions, and then the resulting aggregate's
invariants. This applies to creates and uses the result's state and kind. Bind the public `check<Aggregate>` or
`check<Aggregate>With` evaluator so the same generated expressions run in both places. The bound evaluator enforces
DSL expressions and the implicit integrality checks for inline `Int` fields. Invariants marked `@externalCheck` and
other declarations without an expression require their separate checks. Commands with no applicable executable
invariants keep their existing result path.

An invariant violation means the handler returned an invalid aggregate or the modeled command allowed an invalid
result. Throw `DomainTrail invariant violated` with the command, outcome and violated invariant names. Put the same
details in the error's `cause`. Check the input only after finding a violation, and report any of the same invariants
that it already violated. If the input check fails to evaluate, preserve the error from the result. The handler and
constructor signatures stay the same, and the bound check is mandatory.

`restore<Aggregate>` continues to trust the caller's decoding and migration. It must be possible to load old data
and give a repair command access to it. A record written before an invariant was added can still be restored. A
command on it throws if its successful result still violates the invariant. A command whose result satisfies the
invariants can repair the record. Applications can also migrate stored records before adding an invariant.

## Runtime cost

`bun run bench` measures the full bound `Sales.decideChangeNoteOrder` decision, which carries its item list by
reference and now checks distinct SKUs and shared currency across the result. The table records directional
single-process medians in microseconds per call on macOS arm64 with Bun 1.4.4. The earlier column measures the same
generated decision before this change. These measurements describe this workload and are independent of CI.

| Items | Earlier decision (µs) | Decision with invariants (µs) | Public invariant check (µs) |
|---:|---:|---:|---:|
| 10 | 0.59 | 1.64 | 0.81 |
| 100 | 0.75 | 6.74 | 5.97 |
| 1,000 | 0.38 | 48.77 | 48.37 |

At 1,000 items the invariant scan accounts for most of the measured decision cost. See the
[runtime benchmark](../plans/formal-verification/bench.md) for the harness and the earlier measurements.
