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
the selected function, regardless of its return type.

- Replace each operand of an `&&` chain with `true` and each operand of an `||` chain with `false`. Each written operand
  in a chain of the same operator counts once.
- Replace a ternary condition with `true` and with `false`. When the condition is a logical chain, try its operands
  instead.
- Negate each arm of a Bool-valued match on an enum or union, including arms with field bindings. For a grouped arm,
  each mutation negates the body for one value and keeps the original body for the remaining values.

Analysis selects the edits from the written expression tree and its type facts, including nested expressions. It uses
the original UTF-16 source ranges to splice parenthesized replacements into a fresh set of in-memory sources for
each run. It skips replacements of a literal with the same value and tries each resulting model text once. The CLI
re-analyses the workspace and uses the same TypeScript output calculation as `dt generate ts`. Invalid mutations
produce ordinary model diagnostics.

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
A completed run reports the count of each verdict. Exit precedence is 3 for usage, setup or runner errors, then 1
for a survivor or timeout, then 2 for invalid models, then 0 when all mutations were killed.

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

## Open questions

- Do these mutations expose enough gaps in hand-written tests to justify making the command public?
- Should `invalid` affect the exit code now that removing a presence check commonly makes a model invalid?
- How should users exclude mutations equivalent to the original?
- Which test runners and TypeScript build layouts can reliably load an overlay and attest to its use?
- Should generated contract suites be excluded by default even though their files stay fixed during a run?
- Should a future process adapter support Windows and clean up runs abandoned by SIGKILL?
