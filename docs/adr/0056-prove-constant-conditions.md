# ADR 0056: Prove constant conditions during dt check

- Status: accepted
- Date: 2027-01-01
- Related: [ADR 0041](0041-check-verify-boundary-and-results.md), [ADR 0054](0054-model-mutation-tests.md), [ADR 0055](0055-first-expression.md)

## Context

Type checking accepts comparisons and conditions that are well typed but can never change their answer. In
three real models, a prototype based on intervals and finite sets detected 262 of 621 swapped comparison
or logical operators, where `dt check` found 27, and 119 of 120 cases with a duplicated operand. It reported
nothing on the unchanged models and took at most about 0.1 seconds. These figures describe the prototype.

## Decision

Use resolved expression types and bindings to prove contradictions in Modeling's domain. M061 reports an
empty primitive or identifier type or incompatible invariants on values, entities, aggregates, states and
kinds. The proof includes field type constraints and applicable enclosing invariants. M062 reports a constant
condition at the part that explains it. M063 reports a function parameter whose declaration has no read in
the body. Text, JSON and the language server use the same rules.

A proof explores the alternatives of a Boolean expression using numeric intervals, finite values, equality,
and the order relations between the same terms. Absence is a distinct possibility. Short-circuit operators,
ordered `first` tests and match cases contribute facts where their expressions run. Integer intervals use the
discrete integer step. Decimal literals with up to sixty fractional places use exact arithmetic, and bounds
for unscaled Decimal values can remain open. Int offsets are propagated across safe comparison boundaries.
Opaque operations can be identified when their syntax and resolved inputs agree.

Proving a contradiction rules out every branch of the analysis. A branch that survives may include
combinations the model can never produce. Unhandled operations, complex relations and longer call chains
therefore reduce coverage. The check follows at most five nested calls and spends a fixed work budget per
expression or group of invariants. Exhausted checks leave no finding. It uses source structure and resolved
declarations and requires neither a solver dependency nor a time limit.

Before checking callers, analyze Bool function bodies with free arguments of their declared types. A constant
result belongs to its definition. In callers it can affect reachability, while warnings require independent
evidence. A function that varies with its arguments can still be constant at a particular call.

Explain the result directly from the applicable facts and the operands that conflict or cover all values.
Within the same work budget, try removing each fact and keep it only when the reduced proof fails. A read
already narrowed by the type checker can carry its proven presence into the explanation. When every case of
a match gives the same result, name that result.

An exhaustive match names every alternative even when an enclosing guard rules one out. The check preserves
null and nonzero guards required by the type checker, including guards in compound conditions. Existing
`first` diagnostics keep their established behavior. The analysis covers individual
rules and type declarations. Requirements across a command, outcome contracts taken together, and overlap
or gaps between outcome selectors need a separate analysis. Tests and `dt mutate` still check whether a
satisfiable condition has the intended boundary.
