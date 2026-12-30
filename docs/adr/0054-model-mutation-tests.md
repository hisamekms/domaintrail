# ADR 0054: Mutation testing through the model and the module loader

- Status: proposed
- Date: 2026-12-29
- Related: [ADR 0027](0027-domain-and-application-boundaries.md), [ADR 0041](0041-check-verify-boundary-and-results.md)

## Context

Hand-written mutation tools that inspect generated TypeScript depend on the generator's choice of syntax. The switch from
conditional chains to `switch` in 0.20 broke that assumption. A mutation expressed in the model can reach the same tests
through the ordinary analysis and generation pipeline.

## Decision

The hidden experimental command `dt mutate --only Context.function -- <test command…>` tries one change at a time in
the selected function, regardless of its return type. `--only Context` selects every function of that context. Both forms
run the baseline once.

- Replace each operand of an `&&` chain with `true` and each operand of an `||` chain with `false`. Each written operand
  in a chain of the same operator counts once.
- Replace a ternary condition with `true` and with `false`. When the condition is a logical chain, try its operands
  instead.
- Apply the same condition edits to each conditional branch of `first`, at the written condition or operand.
  Also swap neighbouring conditional branches, leaving `else` last. Skip a swap if the results use the same text
  or if both conditions compare the same expression with distinct literals or enum values using `==`.
- Negate each arm of a Bool-valued match on an enum or union, including arms with field bindings. For a grouped arm,
  each mutation negates the body for one value and keeps the original body for the remaining values.

Analysis selects the edits from the written expression tree and its type facts, including nested expressions. It uses
the original UTF-16 source ranges to splice parenthesized replacements into a fresh set of in-memory sources for
each run. It skips replacements of a literal with the same value and tries each resulting model text once. The CLI
re-analyses the workspace and uses the same TypeScript output calculation as `dt generate ts`. Invalid mutations
produce ordinary model diagnostics.

An arm may claim that its negation is equivalent with `@equivalentMutation("reason")` on its own line before the
arm. The claim needs a non-blank reason and covers one value in a Bool-valued enum or union match inside a function.
Grouped arms must be split before annotating one of their values. The annotation belongs to the source model and has
no effect on evaluation or generated TypeScript expressions.
Branches of `first` reject the annotation.

The runner still tries the negation. A passing test command gives it the verdict `claimed`. A test failure gives it
the verdict `stale claim` and asks the author to remove the annotation. Mutations of expressions inside the arm and
the `invalid`, `timeout` and `error` verdicts follow the ordinary rules. The final report lists each claim with the
function, value, edit, reason, verdict and the call sites the model resolves to that function. It identifies the
limits of the caller list so the report can be reviewed in a pull request.

The CLI requires a byte-for-byte match at the paths of a fresh generation and a passing baseline in which the test
command loads the selected context module. A preload serves TypeScript at the generated files' original absolute paths.
It uses Bun's `onLoad` plugin or Node's synchronous `registerHooks`. Node can also resolve the generator's relative
`.js` specifiers to known generated `.ts` files when no `.js` file resolves. The preload marks each run when it serves
the selected module. A failed command counts as a kill only if it exited normally and that mark exists. Generated
contract tests are loaded from disk so their expectations do not follow the changed model.

The process adapter keeps overlays and marks in a private system temporary directory outside the workspace, runs one
POSIX process group at a time, and stops the group on timeout or interrupt. The default mutation timeout is the larger
of 30 seconds and three times the baseline's duration. With `--timeout`, the specified limit also bounds the baseline.
Normal completion and SIGINT clean up the directory. SIGKILL can leave the directory and current process group behind.
The test command runs in the workspace and controls its own writes.

The experiment reports the location, mutation kind, original and replacement text, and verdict for each mutation.
A completed run counts every verdict, including `claimed`, `stale claim` and `invalid` separately. Usage, setup or
runner errors exit with 3. A survivor, stale claim or timeout exits with 1. The command exits with 2 if the original
model has errors. Once the baseline passes, invalid mutations contribute diagnostics and counts. If every mutation
is invalid, the command reports that nothing was tested and exits with 3. A swap that fails a test has verdict
`killed`. A swap that passes has verdict `order untested` and its own count, since swapping conditions that
never hold together can preserve the result for every input. A completed run with only kills, upheld claims and
`order untested` among the valid mutations exits with 0.

## Spike results

In the initial enum-only spike, the fixture's hand-written test killed the arm it exercised and let the grouped arm
survive with Bun 1.4.4 and Node 24.15.0 and 26.13.0. Workspace hashes matched after a normal run, SIGINT, and SIGKILL.
On DomainTrail's own model (25 sources and 28 generated files), adding a synthetic two-case function in memory and
alternating its mutations averaged 503 ms for full analysis and generation over 20 runs after three warmups.
The median was 497 ms. The measurement excludes the test command.

## Rejected alternatives

- Editing the semantic IR would bypass source analysis and tie operators to the generator's internal representation.
- Rewriting generated TypeScript would keep the dependency on the output's syntax.
- Copying the project changes path and package resolution and adds work proportional to the project size.
- Swapping the output directory would expose mutants to concurrent readers and could leave them in place after SIGKILL.
- A separate exclusions file would require reviewers to match each claim to its arm in another file.
- A comment would allow a misspelled claim or a claim in the wrong place to pass silently.

## Open questions

- Do these mutations expose enough gaps in hand-written tests to justify making the command public?
- If an earlier condition is weakened and the tests miss that change too, a surviving claim can still be wrong.
  How can reviewers detect such claims?
- Callers in hand-written code are outside the model. How could the report help reviewers find them?
- Which test runners and TypeScript build layouts can reliably load an overlay and attest to its use?
- Should generated contract suites be excluded by default even though their files stay fixed during a run?
- Should a future process adapter support Windows and clean up runs abandoned by SIGKILL?
