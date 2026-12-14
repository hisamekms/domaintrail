# ADR 0051: Static lifecycle path checks

- Status: proposed
- Date: 2026-12-14
- See [ADR 0035](0035-kind-specific-lifecycles.md), [ADR 0041](0041-check-verify-boundary-and-results.md),
  and [ADR 0049](0049-rule-decisions-and-verification.md).

## Context

A lifecycle can enter a cycle with no exit, or reach a state without executing a business decision that
should precede it. Both questions can be asked of the transition graph of one aggregate.

## Decision

- **Graph.** Analyze each kind independently, or the aggregate as a single lifecycle when it has no kinds.
  Start from every outcome and transition of the applicable create commands, including targets that differ
  from declared initials. Where creation is outside the model, start from each applicable declared initial.
  A lifecycle with neither kind of entry has no paths to check. Include the applicable commands, their kind
  cases, and every target of a transition or outcome. State-preserving steps can be omitted because they
  cannot create a path to a different state or help a path avoid a command.
- **Terminal reachability.** Infer terminal states per kind. A terminal state has no outgoing transition
  or outcome to a different state. This allows data updates in a terminal state. Walk backwards from
  these states and report M052 (warning) at the name of each creation-reachable state the walk misses.
  The message is `State 'Draft' of aggregate 'Sales.Order' has no graph path to a terminal state.`
  For an aggregate with kinds, include the kind after the aggregate name.
- **Required commands.** Place a named `rule` with one `requires` clause inside the aggregate. The
  declaration follows the named block form of the context rules in ADR 0049 and has an optional label.
  The clause names a local state and a comma-separated list of one or more local commands. Every path
  to the state must include each command, including a create command or the command entering the state
  if either is named. The rule applies to every kind. An unreachable target satisfies the assertion
  vacuously. Rule names are unique within the aggregate.

  ```text
  rule AuthorizedCommit "Authorize before committing" {
    requires Committed: authorize
  }
  ```

  For each required command, remove its edges, including its creation edges, and search for the target.
  If it remains reachable, report M053 (error) at the required command reference for each affected kind.
  Give a shortest graph path in the message. For example,
  `Lifecycle rule 'AuthorizedCommit' of aggregate 'Sales.Order' requires 'authorize' before reaching 'Committed'. Graph path without it (guards ignored): open -> forceCommit.`
  For creation outside the model, mark the initial state at the beginning of the path.
- **Guards.** The graph ignores `requires` guards and outcome selection conditions. If the graph has
  no path that skips a required command, the modeled behavior cannot have one either. A graph path that
  triggers M053 may be infeasible under the guards. For M052, the absence of a graph path rules out an
  exit from that state through the modeled transitions, but the state itself may be infeasible to reach.
  Conversely, a graph path to a terminal state may be blocked by guards, so the absence of M052 does
  not prove terminal reachability. Pruning paths with expression evaluation is future work.
- **Verification.** These are static `dt check` diagnostics (`origin: static` in the result model proposed
  by ADR 0041). A future `dt verify` backend can confirm the findings with guards and emit separate formal
  diagnostics with F-codes. Cross-aggregate properties under arbitrary command order remain in
  [Phase 7 of the formal verification plan](../plans/formal-verification.md).

## Alternatives considered

- Explicit terminal markers could express a business milestone that can later be reopened. This check
  uses the graph's exits and warns on intentionally reversible lifecycles.
- A state predicate would require recording executed commands in aggregate data. The required-command
  clause checks command history directly in the graph.
