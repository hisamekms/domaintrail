# ADR 0055: Use first for conditions tried in priority order

- Status: accepted
- Date: 2026-12-30
- Amends: [ADR 0042](0042-language-revision-and-ensures.md)
- Related: [ADR 0054](0054-model-mutation-tests.md)

## Context

An ordered rule such as “blocked, else invalid, else in flight” can be written as a right-nested `? :` chain.
A reviewer has to pair the punctuation to find each condition and result, and moving one rule affects neighbouring
lines. In one model, 20 of 51 conditionals were chains. The longest had eight conditions.

## Decision

Add `first { condition => result, …, else => fallback }` wherever an expression can appear. Require at least one
Bool condition and one final `else`. Require commas between branches and allow a trailing comma. Evaluate the
conditions in source order and stop at the first true condition, evaluating its result. The final branch supplies
the result when every condition is false. Conditions may overlap.

Lower the expression to right-nested conditionals in the source and Typed Models. The source model retains
the written branch sites for diagnostics and mutation. The type rules, narrowing, TypeScript generation and Semantic
IR follow the existing conditional path. The formatter puts each branch on its own line, wraps long expressions
using the usual rules, and preserves both spellings. `first` remains available as a name.

An else chain of question-mark conditionals gets one advisory diagnostic at the outermost conditional. A standalone
conditional is still appropriate for one decision. A literal `false`, an earlier literal `true`, or a repeated
condition can establish that a branch is unreachable and trigger an advisory diagnostic.
The checks leave overlap and other questions of reachability to the model and its tests.

`match (subject)` continues to enumerate alternatives exhaustively, with unordered cases. The new expression
amends ADR 0042 by giving ordered conditionals their own syntax and leaving `match` semantics intact.

## Rejected alternatives

- Subjectless `match { … }` would change case order, exhaustiveness and default handling when `(subject)` is omitted.
- `match (true)` would use a dummy subject and disguise the priority rules as subject cases.
- `cond` and `when` would leave the evaluation order implicit. `when` also already introduces events.
- Expression `if … else if` would repeat control words for each branch.
- A `when` prefix on each branch would repeat the separation already supplied by the comma.
