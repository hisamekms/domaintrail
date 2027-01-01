# ADR 0042: Language revision and `ensures`

- Status: proposed
- Date: 2026-11-28
- Amends: [ADR 0016](0016-collection-constraints-and-declared-invariants.md) (equality semantics),
  [ADR 0019](0019-command-changes-and-decisions.md) (command changes, including create commands),
  [ADR 0035](0035-kind-specific-lifecycles.md) and [ADR 0037](0037-aggregate-kinds.md) (outcome syntax and selection)

## Context

The Level 2 spike showed that `changes items` alone cannot detect a missing `requires` on `addItem`: Level 2 permits
unspecified changed values, so that command remains executable. Level 2 means checking satisfiability,
executability, and
creation invariants; Level 3 checks invariant preservation and outcome reachability. Phase 2 therefore proposes
one breaking
language revision. `ensures` expresses relations on successful outcomes while `changes` states where assigned
values come from.

## Decision

Use TS-like syntax with strict null safety: `T?` means `T | null`, narrowed by `x != null`, `?.`, and `??`. Use `?:`
conditional expressions, `!(p) || q` in place of `implies`, the `null` keyword, and exhaustive `match` expressions
over unions and states. The Phase 2 AI trial compares the `match` form and quantifier names; it also confirms
the lambda form `x => …`.

`==` and `!=` use declared-type equality: owned entity values and value objects compare structurally, references by ID,
unions by tag and fields, and lists element by element in order. Reject `===` with a diagnostic suggesting `==`.
Rewrite entity `==`, `unique`, and `contains` to `.id` forms. Values are immutable; reject mutating methods such as
`push`.

Int supports only `+`, `-`, `*`; there is no Int `/`. Decimal supports `+`, `-`, `*`, `/` with declared scale
and half-even rounding. Mixed Int/Decimal arithmetic promotes the Int operand to Decimal and returns Decimal.
Diagnose division by zero unless the divisor is shown non-zero. Domain primitive arithmetic yields its base type; its
constraint is checked again on assignment.

Supervisor decision (2026-11-28): mixed Int/Decimal arithmetic promotes the Int operand to Decimal and returns
Decimal.

Use the decided changes/postcondition model: `changes x` permits an unspecified value; `changes x = expr` determines
the value using the `ensures` scope (parameters bare, fields `before.x`, no `after`). Omitted fields are unchanged.
`ensures { … }` expresses relations. Diagnose a lone equality in `ensures` and move it to value-determining `changes`.
Keep `before.x` and `after.x` qualification, leave parameters unqualified and forbid their names `before` and `after`,
and place optional `ensures` after `emits`. Create commands set fields through `changes`: list every non-optional
field; an unlisted optional field is `null`. The same creation rule applies to fields new in a transition's target
state. Carried fields listed in `changes` follow that clause; dropped fields are not mentioned. Add
`ChangedField: FeatureName ('=' Expression)?` and optional `ensures` after `emits` in outcomes and shorthand
commands.

Adopt list literals, spread, `.map`, `.filter`, `.sum`, and typed expression-bodied predicates and functions without
recursion or call cycles. Equality is deep structural for recursive value objects; optionals compare absent with
absent and present contents with present contents, while one absent is unequal. Optional-to-non-optional `==` is
allowed. TLA+ bounds recursion through the finite profile; the Phase 4 profile default is depth 2. TypeScript
runtime enforcement is specified in
[ADR 0043](0043-typescript-ensures-runtime.md). Exclude side effects, external APIs, and implicit clocks; time is
explicit input. Do not support old/new syntax coexistence. `dt migrate domain` is idempotent, supports `--dry-run`,
exits 0/1/2, preserves comments and layout, and reports manual work.

Amended (2026-11-29): exhaustive `match` over states is `match (before) { State { fields } => e, … }` and
`match (after) { … }` in `changes x = …` and `ensures` (cases: the outcome's source / target states), and
`match (this) { … }` in `requires`, choice rules and the aggregate's own invariants (cases: the command's source
states, or all states). `this` is only a `match` subject and is not in scope in `changes`, `ensures`, a create
command's rules or the invariants of one state or kind, and is reserved as a name. With kinds (ADR 0037) the cases
may name kinds instead, never both in one `match`; the cases follow the (kind, state) pairs the aggregate can be in,
and `before` and `after` narrow together as one transition. See [Supervisor decisions (2026-11-29)](../plans/formal-verification/language-revision.md#supervisor-decisions-2026-11-29-match-over-the-aggregate).

Amended (2026-11-29, state match B): a function may take the aggregate of its context as a parameter (`function
isOpen(o: Order): Bool { match (o) { … } }`), the aggregate in any of its states and kinds, so `match (o)` is exhaustive
over all of them and `o.x` reads the common fields; it is called with `this` (now also a function's argument),
`before`, `after` or such a parameter, never an ID or another aggregate. A list or optional aggregate parameter, one of
another context and an aggregate result are rejected. See [Supervisor decisions (2026-11-29): functions of the
aggregate](../plans/formal-verification/language-revision.md#supervisor-decisions-2026-11-29-functions-of-the-aggregate).

Amended (2026-11-29): `emitted.Event.field` in `ensures` reads the payload of an event emitted by that successful
outcome (qualified as `emitted.Context.Event` for another context). `emitted` is unavailable in `changes`, `requires` and invariants (M001). Branch-specific events narrow with `match (after)`, `match (before)` or a kind case. `E` is one event, `E?` is optional, and `E[0..*]` / `E[1..*]` are lists. Optional events narrow on null checks like optional aggregate fields. An unavailable event is M001 with a hint listing only readable events and the emitting transitions/outcomes. `emitted` is reserved against lambda parameters and bindings (M021), and aggregate fields and command parameters (M030). Its Semantic IR symbol is `frame`; a context qualifier has a `context` symbol and the event has its declaration `type` symbol. Generated checks read the selected success value's `events` map and check payload relations at runtime.

Amended (2026-12-23): canonical `match` also takes a non-optional enum value and names each value exactly once,
using bare names. A case may group enum values, union variants, states or kinds with `|`. A grouped case cannot bind
fields. For an aggregate, the case keeps the union of the alternatives' (kind, state) pairs, so fields common to those
pairs remain readable through the subject. State and kind names cannot be mixed in one match. Check optional enum
subjects against `null` first. Exhaustiveness, duplicate labels, invalid labels and incompatible case results use
M009. There is no default case. The M2 and M3 trial forms are unchanged.

Amended (2026-12-27): generated TypeScript throws an `Error` if an evaluated match receives an undeclared enum
value or union variant. An aggregate match with multiple possible states or kinds also throws if it receives a
state or kind outside that set. The error identifies the matched type and abbreviates the unexpected value or
discriminator. An aggregate match with one possible state or kind may compile to its case body alone. To handle
unknown external inputs within the model, declare a case such as `Unknown` and map those inputs to it at the boundary.

Amended (2026-12-27): `null` spells absence in `.dt`. Generated TypeScript represents `T?` as `T | undefined`
and reads a runtime `null` as absent too. Equality treats both representations of absence alike, and generated
checks preserve the records they receive. Callers still validate other malformed input at the boundary, such as
a string in an `Int` field, `NaN` or an unsafe integer.

Amended (2026-12-30): use the ordered `first { condition => result, …, else => fallback }` expression of
[ADR 0055](0055-first-expression.md) for priority rules. A `? :` else chain still evaluates as written and warns
once at its start. `match` retains its unordered, exhaustive cases.

Amended (2027-01-01): `null` may be a whole branch result of `? :`, `first` (including `else`), or `match` in addition
to its use in `== null` and `!= null`. A branch of `null` makes the result optional, including when the other branches
already give an optional value. Nested branches can supply the value type. At least one branch must supply it without
inference from the surrounding expression (M009). Generated branches give `undefined` for absence.

## Rejected alternatives

- Freeze syntax before the AI trial, which would preempt evidence on the still-open `match` form and quantifier names.
- Use `old(x)` and unqualified post-state fields.
- Add multiple aliases for one operation.
- Compare equality by raw record representation.
- Retain only Level 2 checks.

## Consequences

Migration must preserve comments, layout, and meaning, report manual work, and support the narrowed trial protocol.
`ensures` over event payloads follows the amendment above. See [2. Decided surface
syntax](../plans/formal-verification/language-revision.md#2-decided-surface-syntax),
[5. AI syntax trial](../plans/formal-verification/language-revision.md#5-ai-syntax-trial), [`ensures`:
placement, equality and field
lifecycle](../plans/formal-verification/language-revision.md#3-ensures-placement-equality-and-field-lifecycle),
[Maintainer decisions](../plans/formal-verification/language-revision.md#maintainer-decisions-2026-11-27), and
the [AddItem
limitation](../plans/formal-verification/language-revision.md#3-ensures-placement-equality-and-field-lifecycle).
