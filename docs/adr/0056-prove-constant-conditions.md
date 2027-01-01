# ADR 0056: Prove constant conditions during dt check

- Status: accepted
- Date: 2027-01-01
- Related: [ADR 0041](0041-check-verify-boundary-and-results.md), [ADR 0046](0046-generated-decisions-check-their-contracts.md), [ADR 0054](0054-model-mutation-tests.md), [ADR 0055](0055-first-expression.md)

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

For each conjunction the search settles constants and relations before considering alternatives. It drops
alternatives that conflict with the settled facts and propagates sole survivors until the remaining
choices stop changing. It then groups the unresolved choices by shared terms, asserted pairs or shifted
Int terms. Independent components are searched separately with shares of the remaining work budget. A
contradiction in any component suffices, even when another component exhausts its share. Conditional
values keep their tests and arms so either requested result can use this same search.

Proving a contradiction rules out every branch of the relevant component. A branch that survives may
include combinations the model can never produce. Unhandled operations, complex relations and longer call
chains therefore reduce coverage. Lowering allows 4,096 work units per written operation or declaration
expansion, 256 expression levels, and five nested calls. An exhausted operation gets an opaque result
and its other written operands remain eligible for checking. The search allows at most 128 nested
splits. Propagating a sole alternative and separating independent components consume work only.
M062 gives each polarity 4,096 work units. A completed refutation survives exhaustion in the other
direction. Reachability has a separate budget, and a proved unreachable path suppresses the finding.
When the check cannot decide whether a group of invariants is empty, it can still check the individual
invariants. The analysis uses source structure and resolved declarations and requires neither a solver
dependency nor a time limit.

M061 first uses the bounded source-order proof that determined its existing messages and locations.
If that proof does not find a contradiction, the new search can establish one. A separate budget
minimizes and orders the evidence for these new findings. If that budget runs out, the diagnostic
keeps the proof's reasons and points to the declaration.

Before checking callers, analyze Bool function bodies with free arguments of their declared types. A constant
result belongs to its definition. In callers it can affect reachability, while warnings require independent
evidence. A function that varies with its arguments can still be constant at a particular call.

For a chain of `&&` or `||`, check each operand with a small independent budget before trying to
narrow a proof that needs several operands. If `p || pos(5)` is true because `pos(x)` tests `x > 0`,
report `Condition 'pos(5)' is always true here. 'pos' returns true for these arguments because 'x > 0' fixes its result.`
If several operands are needed, report their smallest settling span and name only those needed for the
proof. A literal that settles a chain can be the subject of a warning, just like any other operand.
This applies inside negation and in `? :` and `first` tests.

Use a separate explanation budget to remove any facts the proof can do without.
A read already narrowed by the type checker can carry its proven presence into the explanation. When every
case of a match gives the same result, name that result. If the explanation budget runs out, report the
finding with a short reason based on the completed proof. Locating the smallest span has its own budget
and can fall back to the condition's span.

An exhaustive match names every alternative even when an enclosing guard rules one out. The check preserves
null and nonzero guards required by the type checker, including guards in compound conditions. Incomplete
guard analysis conservatively protects potential guards and the Boolean structure that carries them. Existing
`first` diagnostics keep their established behavior. Tests and `dt mutate` check whether a satisfiable
condition has the intended boundary.

### Commands

Analyze each kind and source state of a command independently. Parameters and source fields keep their type
constraints, including collection bounds and invariants of present value objects and entities. Nested records
use the same bound on declaration expansion. Union variant invariants and list element invariants are outside
this proof. Source invariants apply before common requirements, followed by requirements from the kind's `on`
case. The first requirement that makes the conjunction impossible gets M064. M067 requires a proof that
the requirement never refuses or the outcome never selects in every kind and source state that the written
rule covers. A requirement in an `on` case covers only the sources of that case. An undecided combination
prevents the finding. Report a redundant written rule once. Reuse existing M061–M063 findings when they
already explain the same issue.

For each result, add the condition that only that outcome selects to the premises. Bind explicit assignments to their values over
the parameters and `before`, and carry fields using the same name, type and multiplicity rules as generation.
A result that cannot meet a target invariant gets M065. A result that cannot meet `ensures` gets M066. Unspecified
changes, fields introduced without an assignment, event payloads and externally supplied predicates are unknown.
Combine occurrences of the same conflict and name the affected sources when it holds only in part of the command.

Outcome overlap and gaps require a concrete witness (M068 and M069). Try values around written comparison
boundaries and evaluate the lowered rules with the concrete values, including source invariants and all preceding
requirements. The text of M064, M068 and M069 shows the parameters and then the source fields read by the rules
in the witness, qualifying the source state or kind only when the command has more than one. The verification
uses the complete input, including its declared constraints. A surviving symbolic branch alone does not establish
a witness. With an open check that could exclude the input or change a gap into an applicable choice, omit the
witness. An input constraint omitted after
exhausting the lowering budget also precludes a witness. Generate scalar candidates, including canonical temporal
values, and compose supported record fields and empty lists. A required union or nonempty list has no concrete
candidate in this search. Use the existing bounded refutation and explanation budgets and a separate bounded,
deterministic search for concrete inputs.
