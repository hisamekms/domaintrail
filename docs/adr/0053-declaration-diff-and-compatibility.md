# ADR 0053: Declaration diffs and compatibility classes

- Status: accepted
- Date: 2026-12-15
- Related: [ADR 0040](0040-semantic-ir-and-stable-identities.md),
  [ADR 0050](0050-rename-tracking-for-base-comparisons.md), [ADR 0008](0008-persistent-events.md)

## Context

Consumers governing a model change need its declaration-level edits and the grounds for each compatibility decision.
Comparing two `dt show` outputs leaves consumers to reconstruct declaration identity and decide which edits affect a
contract. [Issue #226](https://github.com/hisamekms/domaintrail/issues/226) calls for that review data in `dt check`.

## Decision

Add `review.declarations` to the decision report in `dt check --base <ref> --json`. Its wire path is
`decisions.review.declarations`. The full report retains the existing review fields, and `--only-open` includes
the same declaration diff in its compact report. The declaration diff has its own `schemaVersion`, initially `1`,
and is a beta format without a compatibility promise. It appears when both `.dt` snapshots can be parsed and
the Git comparison completes. A completed comparison with no declaration changes has an empty `entries` array.
If the working tree has no sources, the report gives the removals under `decisions.review.declarations` alongside
the existing no-sources error message and exit code.
Text output, `dt ask`, `dt show`, and `domaintrail/unstable` retain their existing formats and scope.

```json
{
  "decisions": {
    "review": {
      "declarations": {
        "schemaVersion": 1,
        "entries": [
          {
            "kind": "renamed",
            "declarationKind": "idType",
            "beforeId": "Sales.OrderId",
            "afterId": "Sales.PurchaseId",
            "changes": [{ "item": "type", "before": "Int", "after": "UUID" }],
            "compatibility": "breaking",
            "basis": "id-type-changed"
          }
        ]
      }
    }
  }
}
```

### Identity and structure

`kind` is `added`, `removed`, `changed`, or `renamed`. Additions carry `afterId` and `after`, and removals carry
`beforeId` and `before`. These content objects use the same item names as `changes`, and `changes` is empty for
additions and removals. Changed and renamed entries carry both IDs and put the edited items in `changes` as
`{ item, before, after }`. An absent value in a change is `null`. Sort entries by candidate ID or, for removals,
by base ID, then by declaration kind and change kind. Within an entry, sort changes by item name.

Use ADR 0040's name-derived stable IDs. For declarations supported by ADR 0050, use its comparison pairs, including
declared and inferred moves. An accepted rename or move of a target yields one `renamed` entry with all of its own
content changes. Its `changes` is empty for a pure address change. `renameTracking` remains the source of its
correspondence basis and confidence. Unconfirmed rename candidates retain their addition and removal entries.
Match fields and clauses by local identity within a paired owner and compare resolved references by their
correspondence. Display stable IDs from the relevant snapshot. A reference can keep the same displayed ID while
its target changes when an explicit claim displaces a base declaration.

Targets and changed items are as follows. Each named declaration can carry its inline `label` and `description`
from `///` comments. Split context fragments form one declaration with labels and descriptions collected across
fragments. Multiple distinct values for either item are reported as a sorted array.
Ordinary comments, formatting, file moves, and comparison clauses are excluded from content.

| Target | Additional items |
| --- | --- |
| `context` | `shared`, `terms` (names, labels and descriptions) |
| `aggregate` | `fieldSets`, `initialStates` (including kind), `lifecycleRules` |
| `entity`, `valueObject` | `fieldSets` |
| `idType` | `type` (primitive and optional scale) |
| `field` | `type`, `multiplicity`, `role`, `target`, `unique`, `readonly`, `fromEmitter`, `emitterReference` |
| `state` | Its own label and description |
| `transition` | `from`, `to`, `selection`, `externalReason`, `writes`, `emits` |
| `command` | `factory`, `reaction`, `scope` (kind), `parameters` (ordered), `errors`, `writes`, `emits` |
| `event` | `persistent`, `fieldSets`, `payload` (each effective field's type and multiplicity, keyed by name) |
| `invariant` | `expression`, `externalReason` |
| `requires` | `expression`, `externalReason`, `error` |
| `ensures` | `expression` |

Types are built-in spellings or stable IDs, and multiplicities are `{ form, lower, upper }`. `form` is `single`
or `list`, and an unbounded `upper` is `null`. Expressions are formatted DSL text. Compare set-valued items
without regard to order, including transition source and target sets. Report child edits on the child, with
an event's immediate payload shape also visible on the event. Field entries include declared fields and fields
included with `with` under the consumer's ID. Fields in kinds, field sets, errors, and union variants are in scope
even though their owners are outside the target list. An anonymous ID or primitive constraint uses the invariant
name `valid`. An `ensures` clause uses its command or outcome ID followed by `.ensures`.

Use the outcome ID for a named transition, including `on` cases. Represent shorthand transitions by
`shorthandOutcomeId(command, target)`, one entry per target with all its sources. A named outcome can change its
target in place. A shorthand target without a correspondence appears as a removed or added transition.

### Compatibility

Use the first applicable rule in the following table. An expression-free `invariant` or `requires` also declares
a constraint. Range rules compare a single inclusive `in lower..upper` expression over the same resolved built-in
`Int` or `Decimal` operand with ordered literal bounds. Integer literals must be safe integers and decimal literals
are compared exactly on `Decimal` operands. The range and source-set rules apply when the range expression or source set is the only
non-documentation item that changed on the entry.

| Condition | Compatibility | `basis` |
| --- | --- | --- |
| Either parsed model has static errors in `.dt` sources, or the comparison has an invalid claim or ambiguous declaration identity | `unknown` | `invalid-snapshot` |
| Field removed | `breaking` | `field-removed` |
| State removed | `breaking` | `state-removed` |
| Command removed | `breaking` | `command-removed` |
| Persistent event removed | `breaking` | `persistent-event-removed` |
| Command added | `relaxed` | `command-added` |
| Invariant or `requires` added | `strengthened` | `constraint-added` |
| Invariant or `requires` removed | `relaxed` | `constraint-removed` |
| Resolved field type changed | `breaking` | `field-type-changed` |
| ID base type or scale changed | `breaking` | `id-type-changed` |
| Field switches between single and list | `breaking` | `field-multiplicity-form-changed` |
| Field starts requiring a value (lower bound changes from zero to positive) | `breaking` | `field-made-required` |
| Event stops being persistent | `breaking` | `event-persistence-removed` |
| Persistent event payload loses a field, gains a required field, changes a resolved field type or multiplicity form, or tightens cardinality bounds | `breaking` | `persistent-event-payload-incompatible` |
| Transition both loses and gains a resolved source state | `unknown` | `mixed-source-changes` |
| Transition loses a resolved source state | `breaking` | `transition-source-removed` |
| Transition gains a resolved source state | `relaxed` | `transition-source-added` |
| Comparable range is strictly narrowed | `strengthened` | `range-narrowed` |
| Comparable range is strictly widened | `relaxed` | `range-widened` |
| Comparable range moves one bound in and one out | `unknown` | `mixed-range-changes` |
| Other expression text edit, including adding or removing an expression on a retained declaration | `unknown` | `expression-implication-undecided` |
| All remaining edits, including a pure rename or an edit to a transition target | `unknown` | `no-decisive-rule` |

Keep edits to distinct declarations in separate entries even when their directions differ. An unsplittable mixed edit
gets `unknown`. Treat `unknown` as possibly relaxed in a gate. Arbitrary expression implication requires evidence
and remains undecided by static comparison. A future `dt verify` result can supply evidence for a more precise class.
Neither the classes nor their basis strings affect `dt check` exit codes.

## Alternatives considered

- Add a separate `dt diff` command. The Git comparison and its review already run in `dt check`.
- Infer expression implication in the structural comparison. General implication needs verified evidence.

## Consequences

A consumer can inspect all in-scope changes from one comparison and gate on compatibility classes and their bases.
Conservative rules leave changes such as indirect changes to referenced payload types for review on their own entries.

## Amendment 2027-01-01

Add `function` as a declaration target and advance the beta declaration diff to `schemaVersion: 2`.
A function uses its qualified ID, for example `Loans.judge`, with the usual label and description.
Its `parameters` are ordered and use the same shape as command parameters. Its `result` has a type and
multiplicity, and its `expression` is formatted DSL text. Apply ADR 0050 pairing to functions and their
references. Formatting and file location remain outside the comparison.

After the invalid-snapshot rule, classify a function addition as `unknown` (`function-added`) and a removal as
`breaking` (`function-removed`). A change to its parameter names, order, types or multiplicities, or its result
type or multiplicity is `unknown` (`function-signature-changed`). Otherwise a function body edit is `unknown`
(`expression-implication-undecided`), including edits to a range used as the body of a function. Address-only
and documentation-only edits keep the existing fallback.

Before the decision summary, text output lists changed functions, invariants (including ID and primitive
constraints), requirements, postconditions, selections and values assigned by `changes`. When there are
changed rules, the section also summarizes other declaration edits in one line and points to `--json`.
The comparison shows text changes. It supplies no proof about a rule's results. Unchanged rules that directly
or indirectly call a changed function appear under the function. Errors in either `.dt` snapshot or in rename
tracking make the section incomplete. `--only-open` omits the section in text mode.

### Amendment 2027-01-01: Rule result comparison

Advance the beta declaration diff to `schemaVersion: 3`. Each edited function, invariant, requirement and
postcondition gets a `comparison` when it is in scope for the changed-rules report. A command or transition
with edited selections or assigned values uses `{ kind: "parts", rules: [...] }`. Each part records its rule
kind, stable ID, and comparison. Grouping new or removed commands in text still leaves individual comparisons
available in JSON.

A comparison has `kind: "same"`, `"different"`, or `"not-compared"`. A different result carries
`example: { inputs: [{ name, value }], before, after }`. Input names use the candidate spelling.
Booleans, integers, strings and absence use their JSON representations. Decimal values use
`{ "decimal": "0.125" }` so their precision survives serialization. Enum values use
`{ "enum": "Approve" }`. The example names the inputs read for the two results. The report verifies both
results by evaluating the revisions on the example. Each example describes a single input. Uncompared
results carry a reason code.

The proof uses resolved expressions and the bounded satisfiability check from ADR 0056. Each revision
supplies its own bindings, functions and types. Pair parameters by name or by position for name-only edits.
A field or parameter missing in one revision makes a comparison unavailable when the other rule uses it.
If the proof compares only inputs valid in both revisions, record `domain: "common-inputs"`.
The text states that scope. Unsupported expression shapes, inputs, or constraints can prevent a comparison.
The example search skips partial assignments that rule out a difference or violate an input constraint.
It tries Decimal bounds and short intermediate values before adjacent values at maximum precision.
Work budgets bound the proof and concrete input search to 65,536 units per comparison and 400,000
units across the whole review.

For an edited function, `comparison.callers` carries comparisons for its unchanged direct and transitive
callers. JSON retains those caller IDs. Text counts the callers with the same result, lists verified examples
for callers whose result changed, and keeps the existing caller listing for undecided comparisons. The text
groups edits whose only content change is an equivalent expression after the other edits and shows each on one
line. An equivalent expression can accompany changes to a signature, error, external check, or documentation.
Those entries show the other edits alongside the result comparison.

After structural rules and before the undecided-expression fallback, use a proved same result for
`equivalent` with basis `result-equivalence-proven`. The calling contract and the other semantic items of
the declaration must permit that class. For an edited condition, a verified example in one direction and a
proof ruling out a difference in the other direction gives `strengthened` or `relaxed`, with basis
`condition-implication-proven`. This basis takes precedence over `range-narrowed` and `range-widened`.
The comparison records this direction as well. A restricted or unavailable result comparison retains the
compatibility class and basis established by the structural and range rules. Mixed and undecided edits retain
their existing fallbacks. These comparisons also appear in `--only-open --json`. Exit codes and
`--only-open` text behavior keep their existing rules.

### Amendment 2027-01-01: Value inputs in rule comparisons

Advance the beta declaration diff to `schemaVersion: 4`. The comparison follows value fields through
nested values, optional values, case bindings, and function arguments. Each revision supplies constraints
for its own value types and fields. A candidate example must have a valid completion in both revisions.
For a case, only the active variant needs to satisfy its field constraints and invariants.

The example keeps the `inputs` array of `{ name, value }` objects. A field name is its dotted path
from the input, such as `state.hold.kind`. A presence test on an optional value can report
`{ "present": true }` when the value is present and the result does not need any of its fields.
Uncompared results with reason `unsupported-expression` can carry a `construct` code for the text
explanation. Text omits the comparison line for additions, removals, and edits without a pair of
expressions. JSON retains their comparison reason.

### Amendment 2027-01-02: Open questions about individual rules

Advance the beta declaration diff to `schemaVersion: 5`. A declaration that uses `undecided` to ask about
a single command, function, or state has `declarationKind: "undecided"`. Its content includes the stable
target ID (`target`), the requester's quoted words (`said`), and their date (`on`, in YYYY-MM-DD format),
along with the usual label and description. Apply ADR 0050 pairing to the declaration and its target.
Questions written with `between` keep their existing order-review behavior.

For questions added, removed, or affected by target changes, `decisions.review.declarations.undecidedRules`
lists entries `{ id, target, kind }` sorted by question ID. `added` and `removed` use the stable IDs of the declaration and
its target from the candidate and base snapshots, respectively. `targetChanged` uses the candidate IDs
for a retained question whose target now resolves differently or whose target's contract changed.
The comparison includes changes through direct and indirect function calls and skips callers with a
proved same result across the full input domain. A rename or move that preserves the target and its
meaning leaves the question outside the change. The array is present when it has at least one entry.

An `undecided` declaration entry uses `unknown` with basis `no-decisive-rule` for a reliable comparison.
The invalid-snapshot rule still takes precedence. A consumer gate that treats `unknown` as possibly
relaxed can therefore flag the addition or removal of a question even when the target's contract stays
the same. The `undecidedRules` summaries carry no compatibility class.
