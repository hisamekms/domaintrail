# ADR 0054: Mutation testing through the model and the module loader

- Status: accepted (experimental command)
- Date: 2026-12-29
- Related: [ADR 0027](0027-domain-and-application-boundaries.md), [ADR 0041](0041-check-verify-boundary-and-results.md)

## Context

Hand-written mutation tools that inspect generated TypeScript depend on the generator's choice of syntax. The switch from
conditional chains to `switch` in 0.20 broke that assumption. A mutation expressed in the model can reach the same tests
through the ordinary analysis and generation pipeline.

## Decision

Publish `dt mutate` as an experimental command in the CLI help. Its output, set of mutations and options may change
in a minor version. With `"mutate": { "runner": "bun", "tests": ["test/model/**/*.test.ts"] }` in `domaintrail.jsonc`,
`dt mutate --only Context.function` tries one change at a time in the selected function, regardless of its return
type. `--only Context` selects functions and command clauses within the context. Select commands with
`--only Context.Aggregate` or `--only Context.Aggregate.command`. An exact function target takes precedence
over an aggregate with the same target. The runner is either `bun` or `node`, and test files
must resolve inside the workspace. An explicit command after `--` overrides the configured test selection.

With either runner and either way of selecting tests, the baseline and mutation runs skip generated contract and
rule scenario cases registered through the generated `register`. If these cases ran, their generated checks and
rule predicates could call a mutated function, causing their expectations to follow the change. A hand-written
implementation could then disagree and register a kill without an independent assertion. An implementation
that uses generated `decide…` could agree with the changed expectation and let the mutation survive.

Other tests in the same file still run, and users can still import generated test helpers. Ordinary test runs
use the generated files as written. Running the generated cases directly, for example by looping over `cases`
and calling their `run` functions, still executes them. Keep files that do that out of `mutate.tests`.
When generated cases are skipped, the report includes one line explaining why and names the affected configured
files. With an explicit command, the line omits file names.

`--changed <ref>` compares the working tree, including uncommitted changes, with the exact Git commit. Pass a merge
base explicitly when the base branch has moved on. At least one of `--only` and `--changed` is required. Together they
select the intersection, and an unknown `--only` target is a usage error. Compare whole written function declarations
by `Context.function` and whole written commands, including kind cases, by `Context.Aggregate.command`.
Select all eligible clauses of a new or changed command because their evaluation depends on declaration order.
Preserve string literals and claims. Ignore layout, display labels and `///` descriptions. Read revision sources using the same Git adapter as `--base` and parse their syntax without
checking their meaning. Report revision failures as exit 3 with a hint to use `--only`.

Report the resolved commit, selected and removed functions, selected commands, removed clauses (including
those of removed commands), and model call sites in the unselected part of the
model that refer to selected functions. The selection gives no proof about the rest of the model. List selected
functions that have no mutations. With `--changed`, an empty selection or one without any mutations runs no tests
and exits 0. With `--only` alone, finding no candidates remains exit 3.

- Replace each operand of an `&&` chain with `true` and each operand of an `||` chain with `false`. Each written operand
  in a chain of the same operator counts once.
- Replace a ternary condition with `true` and with `false`. When the condition is a logical chain, try its operands
  instead.
- Apply the same condition edits to each conditional branch of `first`, at the written condition or operand.
  Also swap neighbouring conditional branches, leaving `else` last. Skip a swap if the results use the same text
  or if both conditions compare the same expression with distinct literals or enum values using `==`.
- Toggle equality in each `<`, `<=`, `>` and `>=` comparison by replacing only the operator token. Report the edit
  as `comparison boundary`. Skip a comparison that forms the entire condition of a ternary, including one enclosed
  in parentheses. Ternaries that select the smaller or larger operand produce the same result at equality. Comparisons
  in `first` conditions and inside larger ternary expressions remain eligible.
- Negate each arm of a Bool-valued match on an enum or union, including arms with field bindings. For a grouped arm,
  each mutation negates the body for one value and keeps the original body for the remaining values.

- Replace each written command `requires` condition with `true`, once per clause. Keep the clause's name, error,
  payload, order and applicability. A clause shared by states or kinds is one candidate. A separate clause in a
  kind's `on` case has its own candidate. Leave declared checks and literal `true` clauses out.

Leave enum-valued match arms untried. With either selection mode, report the count and affected functions on one
`Not tried` line when there are such arms, including when no mutations run. Count arms inside nested expressions
and count each matched value in a grouped arm. A match, ternary or `first` used as an arm's result does not count
as an arm itself. The conditions of ternaries and `first` already have mutations, so their enum results are outside
this report. The notice has no effect on verdicts, summary counts or the exit code.

Analysis selects function edits from the written expression tree and its type facts, including nested expressions. It uses
the original UTF-16 source ranges to splice edits into in-memory copies of the written
functions. It skips replacements of a literal with the same value and tries each resulting model text once.

Add the variants to their original contexts under fresh names. Analyze the extended model in one pass. Attribute
errors to variants by their source positions, remove those variants, and re-analyze only after removing variants.
Map diagnostics from the copies back to the written source and function names, including text copied or moved by
an edit. Report the verdicts and claims using the original model and candidate order.

Generate the remaining variants together with the ordinary TypeScript generator. A selected function dispatches at
its original entry point to the variant named by the process environment. With no active variant it evaluates its
original body. Keep the variant bodies inside that entry point so that calls through other functions or re-entry
run the active body as well. The temporary declarations do not add exports or appear in reports. The DSL rejects
direct and indirect recursion, and the mutation operators cannot add a call edge.

Modeling checks call sites using declared signatures, so changing a valid body's expressions does not introduce
errors in its callers. Rule analysis treats calls as unknown when evaluating the state grid. Generation can still
depend on a function body outside the function itself. The generated rule command catalogs and dependency data
follow calls that pass an aggregate participant, including calls through helper functions, to find the fields and
states the rule reads. Analyze and generate such mutations on their own so their changes to those artifacts reach
the tests. Use the same fallback when a line-count change shifts command or outcome locations emitted by a
transition validator, or when the batch cannot reliably attribute an error.

For command requirements, the generator emits a switch at the condition in the overlay. The switch bypasses a
single condition wherever the generated check is used, including factories and checks with externally supplied
clauses. Record entry to the generated check, evaluation of a candidate clause and any violation during the baseline.
Evaluation records follow the same short-circuit order and kind and state guards as the original check.
The mutant neither evaluates the replaced condition nor changes the generated error handling. The files written by
`dt generate ts` retain their original contents and exports.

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

The CLI requires a byte-for-byte match at the paths of a fresh generation. Before running the baseline, it lists any
missing, linked or stale files and directs the user to run `dt generate ts`. A preload serves TypeScript at the
generated files' original absolute paths.
Each test process and its children inherit the same overlay and active variant. The preload uses Bun's `onLoad`
plugin or Node's synchronous `registerHooks`. Node can also resolve the generator's relative
`.js` specifiers to known generated `.ts` files when no `.js` file resolves.

The generated files stay as written on disk. At load time the overlay serves temporary copies of the per-context
test modules and the generated `_register.ts` adapter. The copies add code that marks the generated cases'
`run` functions and uses the runner's skip operation when the adapter registers a marked function. Copies made
by `cases` retain their original `run` functions, so registering a flattened or filtered suite still skips its
generated cases. Fail with a runner error if an expected instrumentation site in a generated test module or
adapter cannot be found.

The served copies also mark each generated `ModelSpec` with an enumerable symbol. Object spread preserves the
mark when users extend the spec and replace its commands or validator. `domaintrail/testing` recognizes the mark
in `modelBased` and calls the preload, which uses `AsyncLocalStorage` in Bun and Node to suspend mutation dispatch
and coverage recording inside the call. The scope includes calls through the adapter and implementation in the
same process. When the call returns or rejects, the caller continues with the active variant, and other concurrent
tests retain their own context. Hand-written specs use the active variant. The runner reports when the testing
support imported by an instrumented generated test module lacks the suspension protocol. The workspace must use
compatible support wherever it calls `modelBased` with those specs.

Standalone mutations have no dispatch to the original model and may change other artifacts. Exclude a selected
file or explicit command from these mutations if its baseline ran a marked spec. If the mutation itself triggers
a marked call for the first time, stop that call and discard the invocation's verdict. Report `no coverage` when
no eligible invocation remains. Report the generated model-based checks run against the unchanged model on one
line, with the reason and any affected configured file names. Report standalone exclusions when they occur.

With configured selection, the baseline starts with one run of every matching file against the unmutated model. Instrumentation
at the entry to each selected function records calls in the overlay, including calls through model functions or
in children that inherit the preload environment. Loading a module records no calls. The baseline reports every
failed or timed-out file before returning exit 3. Each mutation runs the files that reached its function, in
increasing order of baseline duration, and stops at the first failure. For a requires mutation, run the files that
evaluated the clause, including when they all satisfied it. A clause that survives reports whether no selected test
violated it or a test violated it but passed without it. In the latter case, check the assertion on the result.
With no usable baseline record, the report makes neither claim. When a selected test called the generated check
but none evaluated the clause, report `no coverage`. A function with no reaching file also has `no coverage`.

If no selected test called a command's generated check, give one notice for that command with the number of
untried clauses and explain that a hand-written implementation may enforce the rules itself. Omit these clauses
from the counts. If only those notices remain, report that no mutation was tried and exit 0. The report gives the baseline file count and duration and names the file that killed
each mutation. Use whole files because separate processes do not share state and the same selection works with
Bun and Node.

The baseline and the mutations each run up to `--jobs <n>` test processes at once. The default is half of
`os.availableParallelism()`, rounded down, with a minimum of one. The limit is a positive integer supplied on the
command line because it depends on the machine. A mutation runs its files sequentially. Shared analysis and
generation run before the baseline. Verdicts are printed as soon as all preceding verdicts are ready.

If a file times out after overlapping another test process in this command, pause new runs, let active processes
finish and retry that file once alone. Use the second result. Also retry an overlapping baseline file that exited
with a failure. If it passes alone, name the file, suggest `--jobs 1` and fail the baseline with exit 3. Report all
such files. Files that share resources with other runs can use `--jobs 1`. A limit set in a test itself can still
fail under load and count as a kill.

With an explicit command, each context with mutations has a baseline that must pass. For functions it must
also load the generated module. For clauses the baseline's call and evaluation records determine which mutations
to try, with the same coverage and reporting rules as configured tests. The preload marks each run when it
serves the selected module. A failed command counts as a kill only if it exits
normally and that mark exists. Explicit commands run sequentially, stream their output and reject `--jobs`.

The process adapter writes one shared overlay and keeps each invocation's records and output file in a private
system temporary directory outside the workspace. Each run gets a POSIX process group. The adapter stops the group
on timeout or exit and stops all active groups on interrupt before removing the directory. Configured runs only show captured output for baseline
failures, baseline timeouts and runner errors. A bounded tail of the output file can be read on process exit
without waiting for descendants to close inherited streams. The default mutation timeout is the larger
of 30 seconds and three times the baseline duration of the file (or context for an explicit command). With
`--timeout`, the specified limit also bounds each baseline. The Bun runner raises Bun's per-test timeout to the
file's limit. Timeouts set by the tests themselves still apply.
Normal completion and SIGINT clean up the directory. SIGKILL can leave the directory and active process groups behind.
The test command runs in the workspace and controls its own writes.

The experiment reports the location, mutation kind, original and replacement text, and verdict for each mutation.
A completed run counts every verdict in one summary across contexts. A timeout contributes to neither the killed nor the survived count.
A swap that fails a test has verdict `killed`. A passing swap counts as `order untested` without affecting the exit
code, since conditions that never hold together can be swapped without changing the result for any input.

- Exit 0 when at least one mutation was valid and the run had no survivors, uncovered mutations, stale claims, timeouts or runner errors.
  Also when `--changed` finds no mutations or every candidate belongs to an unused generated check.
- Exit 1 when a mutation survived, had no coverage or had a stale claim. This takes precedence over mutation timeouts, which still
  appear in the summary.
- Exit 2 when the original model has errors.
- Exit 3 for usage, setup, baseline or runner failures, when all mutations are invalid, or when a timeout occurs
  with no exit-1 verdict. Runner failures take precedence over mutation verdicts.
- Exit 130 on interrupt.

## Spike results

In the initial enum-only spike, the fixture's hand-written test killed the arm it exercised and let the grouped arm
survive with Bun 1.4.4 and Node 24.15.0 and 26.13.0. Workspace hashes matched after a normal run, SIGINT, and SIGKILL.
On DomainTrail's own model (25 sources and 28 generated files), adding a synthetic two-case function in memory and
alternating its mutations averaged 503 ms for full analysis and generation over 20 runs after three warmups.
The median was 497 ms. The measurement excludes the test command.

On a real model with 217 mutations and 17 fast test files, a full command took 74 seconds with one job and 68 with
four. The tests usually ran in under 100 ms in memory. A prototype that analyzed all copies together and generated
once took 2 seconds to prepare all 217 mutations. It rejected the same 13 mutants and generated the same bodies
for the other 204, apart from temporary parameter numbering. The shared overlay replaces the analysis and
generation that used to run for every mutation.

## Rejected alternatives

- Analyzing and generating the whole workspace for every mutation preserved all generated artifacts, but dominated
  the run time even with several test jobs. Keep that path for mutations that can change artifacts outside their
  own function.
- Editing the semantic IR would bypass source analysis and tie operators to the generator's internal representation.
- Rewriting generated TypeScript would keep the dependency on the output's syntax.
- Skipping `modelBased` calls would break user assertions on the report.
- A public flag for users to skip their own model-based tests would depend on them remembering to use it.
- Binding generated expectations to the original model while mutating the implementation would let a kill indicate
  that the implementation departed from the original model. An ordinary regeneration after a wrong model edit
  moves those generated expectations too.
- Copying the project changes path and package resolution and adds work proportional to the project size.
- Swapping the output directory would expose mutants to concurrent readers and could leave them in place after SIGKILL.
- A separate exclusions file would require reviewers to match each claim to its arm in another file.
- A comment would allow a misspelled claim or a claim in the wrong place to pass silently.
- Replacing 63 enum results on one real model found no missing test beyond those the existing mutations had already
  identified. Some replacements were indistinguishable to every caller. Only 5 of the 63 results were match arms,
  so the measurement gives little evidence about them. Reconsider replacements for match arms only if a real mix-up
  in a match arm passes both the existing mutations and the tests.

## Open questions

- If an earlier condition is weakened and the tests miss that change too, a surviving claim can still be wrong.
  How can reviewers detect such claims?
- Callers in hand-written code are outside the model. How could the report help reviewers find them?
- Which test runners and TypeScript build layouts can reliably load an overlay and attest to its use?
- Should a future process adapter support Windows and clean up runs abandoned by SIGKILL?
