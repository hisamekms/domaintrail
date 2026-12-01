# ADR 0048: Correlation and cross-aggregate rules

- Status: accepted
- Date: 2026-12-01
- Amended by [ADR 0049](0049-rule-decisions-and-verification.md) for rule clauses and decision evidence.
- Amends [ADR 0022](0022-policy-declarations.md) and [ADR 0018](0018-command-events-contract.md)

## Context

A policy can say which command follows an event. To reason about overlapping actions, the model also needs to
say which instance the event concerns and which combinations of states, steps and settled outcomes the business
permits for related instances.

## Decision

### Correlation

Declare event roles with `references key: Id -> Aggregate`. A role marked `from emitter` ties the key to the
emitter's ID or its single-valued reference. Name that reference explicitly with `from emitter.ref` when
needed. A decision that emits a `from emitter` role checks the event field against its own created record
on a create outcome, or against its pre-commit record on an existing instance. A non-create outcome emitting
the role cannot also write its source reference.

A policy can select a route with `by id` or `by ref`, and select the role with `= field`. In the absence of
`by`, one eligible to-one route from a declared event role binds automatically. Type compatibility alone
suggests candidates. A non-unique reference on an existing target requires `all`. `by application` records
that the application selects the target. For a bound factory, each creation outcome stores its join reference
from the designated command parameter, and the generated factory decision checks the stored reference against
that parameter. This check applies on the reacting factory, independently of the emitter's event-field check.
The route selects instances and supplies the correlation key for creation. The application computes the
command's other inputs and arranges delivery.

A `unique` reference promises at most one existing owner for each present key. Optional references may be
absent on several owners. All lookups return every matching ID, so a violated uniqueness contract can be seen.

### Cross-aggregate rules

A `rule` declares a property over every matching binding of its participants. The first participant supplies
the root ID and the others name their references to it. An optional participant on a unique reference is
absent only when no match exists. This adds independently stated properties to ADR 0022, whose rejected
`enforced by` form duplicated an implementation link that the model could not check.

- State `never` must hold at initialization, when a binding comes into existence, and after every participant commit.
- Step `never` forbids entry into a state or a change under DSL value equality on the same instance when its before
  guard holds. Creation uses the after record's key and an absent before participant. Field change applies to
  existing instances.
- `settled` must hold when the family's pending and in-flight obligations have finished, including compensation.
  An application-selected escape yields unsupported scope if the work cannot be tracked within the family.

### Question answers

Admission asks whether the second action may succeed after the first. Outcome asks what must hold if both
succeed. A `settled` rule can answer outcome only. A direct call is a separate path and stays open unless there
is evidence for that path and its binding. An answer for the reaction path supplies evidence for that path alone.
Each run recomputes answers from the model. The model records the agreed behaviour and properties, and the report
derives their answers.

Business correctness rests on the requester confirming the intended behaviour and on the `--base` review
checking the readings and bindings against that intent. The report and the generated decision JSDoc mark the
result “stated, not tested”.

## Alternatives considered

- Inferring bindings from compatible types would equate keys without a declaration that they name the same instance.
  Compatible types are used to suggest roles and routes.
- ADR 0022's L2 value mapping would describe how to build the reacting command's arguments in the policy.
  Correlation declares instance selection and the join key alone. Argument construction remains in application code.
- Recording answers on policies would tie them to a particular finding and order. Recomputing them from behaviour
  and rules keeps the evidence aligned with the current paths and bindings.

## Consequences

The generated predicate runs on one binding. Descriptors carry positive controls, observation points and question
evidence. Each evidence ID identifies a finding, path, order and question. The group ID joins that evidence to the
corresponding question report item.

The application controls observation and enforcement. Opt-in generated scenarios use an application adapter to
observe commits and refusals independently of the command result, track causal work by family, and exercise
serial and overlapping schedules. Overlapping schedules require a read/commit split or an explicit opt-out
with a reason.
Phase 7 proposes a composed verification scope and order-specific witnesses. [Phase 7 mapping](../plans/formal-verification/mapping.md#phase-7-correlation-and-cross-aggregate-rules-proposal)
