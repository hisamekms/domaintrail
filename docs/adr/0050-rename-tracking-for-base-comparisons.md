# ADR 0050: Rename tracking for base comparisons

- Status: proposed
- Date: 2026-12-14
- Related: [ADR 0040](0040-semantic-ir-and-stable-identities.md) (name-derived identities),
  [ADR 0008](0008-persistent-events.md) (persistent events),
  [ADR 0049](0049-rule-decisions-and-verification.md) (`dt check` exit codes)

## Context

A `dt check --base` consumer needs to tell a renamed or moved declaration from a deletion followed by an addition.
ADR 0040 derives stable IDs from qualified names. Changing a declaration's name or any enclosing name changes its ID,
so matching by ID alone splits the change into two entries. Issue #227 asks for continuity in one comparison. Issue
#226 needs that correspondence to show declaration-level edits made in the same revision as a rename.
[#227](https://github.com/hisamekms/domaintrail/issues/227) · [#226](https://github.com/hisamekms/domaintrail/issues/226)

## Decision

Keep ADR 0040's name-derived IDs. Compute a one-to-one correspondence between the Git base model and the candidate
model in the comparison layer. The consumer can chain the reported pairs across revisions. Infer pairs by default and
use a declaration in the candidate to resolve uncertainty or pair a declaration whose content also changed. When the
evidence is insufficient, preserve the removal and addition. A false correspondence can hide a breaking change.
[Issue #227 decision](https://github.com/hisamekms/domaintrail/issues/227#issuecomment-7695978853)

### Declarations

Allow one optional `renamed from` or `moved from` clause immediately after the declaration name. It precedes any
label, parameter list, type, or body. Allow it on contexts and on every named context-level declaration
(ID types, primitives, verified types, enums, value objects, unions, entities, aggregates, events, errors, field
sets, policies, rules, undecided declarations, and functions). Within aggregates and their kinds, allow it on named
states, kinds, and commands wherever the grammar permits those declarations. The initial scope covers these same
kinds in inference. Fields, parameters, terms, values, variants, invariants, requirements, outcomes, `on` cases,
and `.dtes` declarations are outside this first scope.

A context split across files has one comparison identity and allows a clause on just one fragment. Changing which
file contains that fragment preserves the clause and the context identity.

`renamed from` takes a simple name from the candidate declaration's parent path. `moved from` takes the old
absolute dotted path and requires a different parent path. Use `moved from` for a combined move and rename, including
when the parent path changed because an ancestor was renamed. A context has no enclosing path and accepts only
`renamed from`. A file relocation with the same qualified name is ordinary continuity.

Use the declaration's name rule for the final segment (`FeatureName` for commands and `Identifier` elsewhere).
The owner segments use `Identifier`. A context member's move path is `Context.Name`. A state, kind, or common
command uses `Context.Aggregate.Name`. A command declared in a kind uses `Context.Aggregate.Kind.command`. Keep
`renamed` and `moved` usable as names by admitting them wherever `ID` is currently accepted through the name rules.
The old name is parsed as text and resolved by the comparison against the base snapshot. Ordinary references
continue to use the candidate's names and scoping rules.

```text
context Ordering {
    id PurchaseId renamed from OrderId: UUID

    persistent event PurchasePlaced moved from Sales.OrderPlaced {
        id: PurchaseId
    }
}
```

### Base validation and diagnostics

The codes were renumbered to M054–M060 because ADR 0051 assigned M052 and M053 to lifecycle path checks.

Index declarations by absolute dotted path and declaration kind. The path is a comparison address. Nested addresses
can coincide for distinct grammar namespaces, so resolve the old path by the destination's declaration kind first.
Within that kind the lookup must be unique. A change of modifier, such as `persistent` or `create`, is a content
change. A change of grammar declaration kind, such as ID type to ordinary primitive, is a kind mismatch.

| Code | Severity | Condition |
| --- | --- | --- |
| `M054` | Error | The old name has no matching declaration in the base and the clause fails the stale test below. |
| `M055` | Error | The old name still resolves in the candidate, including a self-claim. |
| `M056` | Error | Multiple clauses claim the same old declaration address and kind, or multiple fragments of a destination context carry clauses. Report each claimant. |
| `M057` | Error | The old path exists in the base in a different declaration kind, or lookup within the required kind is ambiguous. |
| `M058` | Error | `moved from` names the candidate's own parent path. Suggest the same-parent spelling. |
| `M059` | Warning | The clause is stale and can be removed. |
| `M060` | Warning | A persistent event disappears without a valid declaration claiming it. |

When the base resolves the old path, require that its declaration be absent from the candidate in the same
namespace. If a declaration of another kind occupies that path, it also blocks the match when that kind shares the
old declaration's namespace. Validate claims together before accepting any pair. An invalid clause reserves its
destination and any old declaration it resolves, so inference cannot hide the error. Report clause diagnostics at the
clause's source range, with the conflicting declaration as a related location when available. Use Modeling's `Mnnn`
codes in the usual `diagnostics` list and `summary` counts. Errors exit 2, and warnings alone preserve the exit code.

A clause is stale when the old declaration's path is absent from both snapshots and the base already contains the
same clause (same keyword and resolved old path) on the same destination address and kind. This distinguishes a
clause carried forward after a merge from a newly introduced missing source. A stale clause yields no correspondence.
Keep stale clauses on persistent events without `M059`. A reused old name, kind mismatch, or duplicate claim remains
an error. Checks without a base can parse the clause but lack the snapshots needed for these comparison diagnostics.
If either snapshot cannot supply a reliable declaration index, skip correspondence and absence diagnostics and
report the existing load or model errors.

### Inference

Validate explicit claims first, then pair the remaining same-address declarations of the same kind. A valid claim
takes precedence even if its destination's name already exists in the base. In that case, leave the displaced base
declaration available for the removal report. Exclude those displaced declarations, the endpoints of established
pairs, and the declarations reserved by invalid clauses from inference.

Score each same-kind pair from the remaining base and candidate declarations using the following signals.

- **Content (`C`).** Use multiset Jaccard similarity over normalized declaration tokens from the parsed model
  (intersection count divided by union count). Exclude the declaration's own name, comparison clause, source
  locations, comments, and whitespace. Preserve contract details such as members, types, modifiers, and expression
  literals. For split contexts combine the fragment contents without counting the fragment headers repeatedly.
  Normalize self-references to a common marker and resolved references to already paired targets to a common
  identity. When both token lists are empty, use `C = 0`.
- **Parent (`P`).** Use `1` for identical parent paths or parents already paired by name or by declaration, including
  the shared root for contexts. Use `0` otherwise.
- **Local name (`N`).** Use `1` if the last name segment is unchanged and `0` otherwise. This supplies evidence for
  a move even across unrelated parents.
- **References (`R`).** Use multiset Jaccard similarity over incoming and outgoing resolved reference edges to
  already paired declarations. Compare direction, reference role, and the paired endpoint identity. Drop self-edges
  and edges to declaration pairs still under consideration. Use `R = 0` when there are no edges to compare.

Consider a pair a candidate when `C >= 0.50` or `R > 0`. Confidence is a score from `0` to `1`, computed as
`min(1, 0.60*C + 0.15*P + 0.10*N + 0.25*R)`. Accept an inferred pair only when both endpoints have a single
candidate in the same scoring pass, `C` is `1`, and the unrounded score is at least `0.85`. A structural
match needs support from references or a preserved local name under an already paired parent. Explicit claims
have confidence `1` to indicate confirmation,
and their `basis` identifies how that score was assigned. Inference uses fixed anchors from before the scoring
pass so that accepted pairs cannot raise one another's confidence.

For each base declaration with candidate pairs and no accepted pair, report every eligible candidate with its score.
This includes low-confidence singletons and candidates claimed by several base declarations. Leave these
declarations in the removal and addition sets. With zero eligible candidates, report the ordinary removal or addition.

### Comparison output

Add `renameTracking` to the existing `dt check --base --json` report after a completed comparison. Its
`correspondences` array contains `from`, `to`, `declarationKind`, `kind` (`rename` or `move`), `basis`
(`declared` or `inferred`), and numeric `confidence`. Use the dotted comparison addresses for `from` and `to`.
Derive `kind` from the parent paths, including for inferred matches. `ambiguous` contains `from`,
`declarationKind`, and a `candidates` array of `{ to, kind, confidence }`. Emit empty arrays when there are no
items. Sort the outer arrays by `from` and `declarationKind`, and candidates by descending confidence and then
`to`. Include the correspondence and ambiguity summaries in text output and keep them visible with `--only-open`.

Consume each accepted pair as one `renamed` entry in the declaration diff for #226, including moves. The entry
carries the pair's identity and `changes` between the two paired declarations. Use an empty `changes` list for an
address-only change. A simultaneous edit supplies its before and after content in `changes`, and the matched
declarations leave the removal and addition sets. The diff compares contract content with paired references aligned,
and excludes the rename clause. This defines the extension point for #226, which owns the general content-change
representation and compatibility classification.

This fragment illustrates the comparison fields and a possible content change in the #226 entry.

```json
{
  "renameTracking": {
    "correspondences": [
      {
        "from": "Sales.OrderPlaced",
        "to": "Ordering.PurchasePlaced",
        "declarationKind": "event",
        "kind": "move",
        "basis": "declared",
        "confidence": 1
      }
    ],
    "ambiguous": [
      {
        "from": "Ordering.LegacyId",
        "declarationKind": "idType",
        "candidates": [
          { "to": "Ordering.CartId", "kind": "rename", "confidence": 0.75 },
          { "to": "Ordering.DraftId", "kind": "rename", "confidence": 0.75 }
        ]
      }
    ]
  },
  "declarationDiff": {
    "renamed": [
      {
        "from": "Sales.OrderPlaced",
        "to": "Ordering.PurchasePlaced",
        "declarationKind": "event",
        "changes": [{ "path": "fields.id.type", "before": "Sales.OrderId", "after": "Ordering.PurchaseId" }]
      }
    ]
  }
}
```

The initial public output is limited to `dt check --base`. Library exposure follows the API work in
[#230](https://github.com/hisamekms/domaintrail/issues/230).

### Persistent events and tooling

Retain a persistent event's clause after rebasing because persisted records may carry its previous name. The clause
records that name for consumers. Event storage and migration remain application concerns under ADR 0008. When a
persistent event's base address disappears without a valid declared event correspondence, report `M060` even if
inference found a pair. Point at the inferred successor when there is one. Otherwise report the base event's
ref-qualified name and source location so a reviewer can find the removed contract. The warning also covers removals
with no successor and events whose address changed because their context was renamed.

LSP rename adds `renamed from <OldName>` to a supported declaration in the same workspace edit that renames the
definition and updates its references. For a split context, rename all fragments and place the clause on the
fragment where the rename was invoked, or the first fragment by source location if invoked on a reference. For a
declaration that already has a clause, retain its recorded source and
adjust the spelling if the edit changes the relationship to the source parent. A subsequent `dt check --base` validates
the resulting claim against the chosen snapshot. An LSP code action removes an `M059` clause. Add an explicit
`dt fmt --base <ref> --remove-stale-renames` mode that uses the same stale test. Both cleanup paths require an
available comparison and preserve persistent event clauses.

Implementation follow-up includes the `.dt` Langium grammar, parser mappings and formatter, the tree-sitter grammar
and highlight queries, the Live View highlighter, and the Zed extension's copy of the queries and grammar pin.
Update the diagnostics schema and rule documentation with the comparison output and codes.

## Consequences

Existing IDs continue to identify names within each snapshot. A reviewer sees inferred and declared continuity,
alongside candidate pairs that require confirmation. Conservative inference leaves some genuine renames and moves
as removals and additions until the author adds a clause. Models can clean up ordinary clauses once the comparison
base includes the rename, while persistent events can retain the previous name for consumers of stored records.

## Alternatives considered

| Option | Disposition |
| --- | --- |
| A | Keep reporting a removal and an addition. The reviewer identifies the rename or move. |
| B | Write immutable IDs in declarations, or limit them to aggregates and contexts. Rejected. |
| C | Declare `renamed from` or `moved from` in the model and validate the claim against the base. Selected for confirmation. |
| D | Record old-to-new names in an external mapping file. Rejected. |
| E | Infer pairs from declaration structure and report confidence. Selected as the default. |
| F | Record renames performed by the LSP or session runs. Coverage depends on edits going through those tools. |
| G | Store mappings in commit or PR trailers. Squash merges can discard them. |

Consumers need identity within one comparison and handle revision history themselves, so B would add permanent IDs
to the model for a short-lived need. AI rewrites could silently replace or reuse an ID.
[Issue #227 option matrix](https://github.com/hisamekms/domaintrail/issues/227#issuecomment-7695562298)

D would require consumers to receive and govern a second file. With C, confirmation travels with the model source,
including when it is shared without Git. The same clause can retain a persistent event's old name as part of its
contract. A mapping retained across revisions would serve history use cases that the consumer already handles.
[Issue #227 decision](https://github.com/hisamekms/domaintrail/issues/227#issuecomment-7695978853)

## Open questions

- Confirm the clause spelling, placement, path forms, and initial set of supported declaration kinds.
- Review the `0` to `1` confidence scale, signal weights, `0.50` candidate cutoff, `0.85` acceptance threshold,
  and exact-content and mutual-uniqueness requirements against examples with genuine renames and unrelated edits.
- Confirm the carried-clause stale test, formatter options, and how a later rename should handle a persistent
  event's previously recorded name when the selected base already includes the earlier rename.
