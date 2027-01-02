# Changelog

[日本語](CHANGELOG.ja.md)

What changed in each version of domaintrail. The format follows [Keep a Changelog](https://keepachangelog.com/), and
the versions follow [Semantic Versioning](https://semver.org/) (before 1.0.0, a minor version may break models and
code).

**After upgrading domaintrail**, read the **Upgrading** section of every version between the one you had and the new
one, oldest first, and follow its steps. This file is in the package: `node_modules/domaintrail/CHANGELOG.md`.

## [Unreleased]

### Upgrading

- Update `dt check --base --json` consumers for `decisions.review.declarations` at `schemaVersion: 5`. The diff
  includes the `undecided` declaration kind for questions about individual rules and an optional `undecidedRules` array.
  A gate on `unknown` compatibility can flag additions and removals of these declarations.

### Added

- Record a requester's open question about a command, function, or state with `undecided`. `dt show` presents it with
  the current rule, `dt ask` asks for confirmation, and `dt check --base` flags changes to the target.
- Generated command contract tests also draw compared literals, nearby numeric values and related values from the
  same input, using `requires`, `select` and the model functions they call.
- `dt show <function>` lists direct and indirect model uses in text and JSON, including the commands whose
  requirements call it.
- Generated contract tests report when a command accepted none of the inputs tried, with refusal counts and the
  command's `examples` key.

- `dt check` warns with M070 when a command can produce a state value that every command in that
  state refuses for all arguments. The warning names the value, its producing command and the
  refusing requirements. See `dt guide M070`.

### Changed

- `dt show` leads with function labels and shows inputs, possible results, and fixed values. The guide explains how
  to label business decisions and calculations written as functions.
- Generated decisions, including create commands, now throw if a successful result violates an executable aggregate
  invariant. Run `dt generate ts`. If you added invariants after storing records, review those records and repair
  them with a command that returns a valid aggregate or migrate them before deploying the new checks.
- The modeling guide explains how to find invariants, place rules where they must hold, and model stateless decisions
  as functions. It shows how to call a decision from `requires` and explains how to use verified evidence.

## [0.24.0] - 2027-01-02

### Upgrading

- Upgrade every place that runs `dt` before using `null` as a branch result or to clear an optional field in a model, including
  local tools, CI, and editor integrations. `dt` 0.23.0 and older report M009 for a `null` branch and do not support
  `changes field = null`.
- M028 now also reports unreachable source states in transitions written without outcomes, so an
  unchanged model can now fail `dt check`. Fix each M028 finding by adding a path or correcting
  the source. If the state exists only in restored or old data and has no modeled path from
  creation, declare it with `initial`.
- Review new findings even on unchanged models. Fix errors M061, M064, M065 and M066 by correcting
  contradictory type constraints, requirements, result constraints, or `ensures`. Review warnings
  M062, M063, M067, M068 and M069; remove or correct the constant condition, unread parameter,
  redundant rule, overlapping outcomes, or uncovered verified input. A CI job that fails on
  warnings can now fail on an unchanged model; review and resolve these findings before relying on
  that job.
- Run `dt fmt` once and commit any changed `.dt` files; optional field access is now kept together
  as `?.`.
- Run `dt check --for-generation` and fix any errors it reports before generating.
- Then rerun `dt generate ts`. `domaintrail/testing` 0.24 rejects contract tests generated with
  0.23 at load time. For existing models without `?.`, generated files change only in the recorded
  version. If a model uses `?.`, regeneration also updates its spacing in generated doc comments
  and runtime violation messages; update tests that match those messages. A `null` branch is
  generated as plain `undefined`.
- Update `dt check --base --json` consumers for declaration diff `schemaVersion: 4`, the
  `equivalent` compatibility value, comparison data, and function declarations as comparison
  targets.
- `dt verify` is deprecated and will be removed in a later version. If you switch to `dt check`,
  note that exit codes differ: static errors are 1 in `verify` and 2 in `check`; syntax errors are
  3 and 2; missing sources are 1 and 3. `dt check` can also exit 1 for open decisions configured
  to fail. See `dt verify --help`.

### Added

- `dt check` detects contradictions in types and expressions. M061 reports constraints that cannot
  all hold; for example, a value constrained by `amount > 10` and `amount < 5`. M062 warns when a
  condition is always true or false where it runs, and M063 warns when a function parameter is
  never read. For example, `s >= 80 || s < 80` is always true. The check reports only what it can
  prove and stays silent when it cannot decide.
- `dt check` detects contradictions between command rules. M064 reports requirements that cannot
  all hold for a valid source, M065 a result that cannot satisfy a target invariant, and M066 a
  result that cannot satisfy `ensures`. M067 warns about a requirement that never refuses or an
  outcome that can never be selected; M068 reports a verified input selecting multiple outcomes;
  M069 reports one passing requirements but selecting none. For example, requirements `amount > 10`
  and `amount < 5` conflict, and outcomes selected by `amount >= 0` and `amount <= 0` overlap at
  zero. Findings include a concrete input when the check can establish one; it stays silent when
  it cannot decide.
- `dt check --base <ref>` lists changed functions and rules with their old and new text, locations,
  and whether their result is proven the same or differs for an example input. It also reports why
  a result was not compared, such as an added or removed rule, a changed parameter type, an
  unsupported operation, or a comparison limit. Comparisons can be restricted to inputs valid in
  both revisions. Unchanged rules that call an edited function directly or through other functions
  appear under that function: callers with proven equal results are counted together, and each
  compared caller whose result changed gets an example.
- `dt check --base <ref>` lists added and removed `emits` entries and marks removing a guaranteed event as
  promising less; adding an event is not a weaker promise. It reports commands that promise less when a field remains
  in `changes` but loses its stated value, when an `ensures` is removed, or when event multiplicity is loosened to
  allow fewer or more occurrences than before (for example, `E` to `E?` or `E[1..*]`). It lists changed event
  multiplicities. JSON includes the additive `weakenedRules` field.
- A `? :`, `first` or `match` branch can return `null` to express an absent result. At least one
  branch must establish the result type, which is declared optional (`T?`). See
  [Optional and limited values](docs/guide.md#optional-and-limited-values) for optional values,
  guards, and limited values.
- `changes field = null` states that a command clears an optional field, and generated contracts check that value.
  For a non-optional field, M021 names the field and gives a correction hint, such as making it optional with `?` or
  using `changes field = []` for a list that can be emptied. `dt show <Aggregate>.<command> --full` marks a field
  whose value is not stated by the model as `(value not stated)`.
- The guide shows how to reuse generated rules outside the domain layer and how to fix whichever side is wrong when
  the contract and implementation disagree ([generated TypeScript](docs/guide.md#generated-typescript),
  [command events](docs/guide.md#command-events)).

### Changed

- Deprecated: `dt verify`; use `dt check` for the same static checks.
- The beta declaration diff in `dt check --base --json` uses `schemaVersion: 4`, adds
  `equivalent` to `compatibility`, includes rule `comparison` results, and reports functions as
  comparison targets.

### Fixed

- `dt check --for-generation` now reports model errors with the same code, location, and message as
  generation, as well as TypeScript-target errors such as unsupported regex constructs (G001).
- `dt fmt` keeps optional field access together, for example `address?.city`, instead of writing
  `address ?. city`. `dt show` and JSON expression text use the same spacing.
- M028 now reports unreachable source states in shorthand transitions, such as
  `command finish() Shipped -> Done`, as well as in named outcomes.

## [0.23.0] - 2027-01-01

### Upgrading

- Rerun `dt generate ts`. `domaintrail/testing` 0.23 rejects contract tests generated with 0.22 at load time.
  The generated files change only in the version they record.
- If you use `dt mutate`, rerun it and review the new mutations and changed verdicts. A CI job that uses its
  exit code can now fail on an unchanged model. Add tests with their own expected results in files matched by
  `mutate.tests`. Generated suites no longer provide coverage, even in files that contain only those suites. See
  [Mutation testing in practice](docs/guide.md#mutation-testing-in-practice).
- Use `domaintrail/testing` from the same upgraded version wherever your tests call `modelBased`.

### Added

- `dt mutate` replaces each written `requires` condition with `true` in turn. It skips declared checks without
  an expression and clauses already written as `true`. For a surviving clause, the report says whether a
  selected test violated it. If no selected test calls a command's generated check, the skipped clauses get
  one notice with no effect on the exit code.
- Use `dt mutate --only Context.Aggregate` to select an aggregate's commands, or `--only Context.Aggregate.command`
  for a single command. `--changed <ref>` also selects new and changed commands and lists removed clauses,
  including those of removed commands.
- Comparison boundary mutations in model functions switch `<` and `<=` or `>` and `>=`. A comparison that forms
  the entire condition of a ternary is left out, even with parentheses. If a boundary mutation survives, test
  the value at the limit. See [Mutation testing with `dt mutate`](docs/guide.md#mutation-testing-with-dt-mutate).

### Changed

- `dt mutate` skips generated contract and rule scenario cases registered through the generated `register`
  because their expectations can follow the changed model and skew verdicts. Keep files that call the generated
  cases directly out of `mutate.tests`.
- During `dt mutate`, `modelBased` checks with a generated spec run on the unchanged model because their
  expectations follow the changed model. They contribute no mutation coverage, and mutations that require
  separate generation exclude runs that use those specs. Ordinary test runs are unaffected by either change.
  See [Mutation testing in practice](docs/guide.md#mutation-testing-in-practice).

## [0.22.0] - 2026-12-31

### Upgrading

- Before writing the first `first` expression or `@equivalentMutation` annotation, upgrade every place that runs `dt`,
  including local installations, CI, the project lockfile and the editor extension. `dt` 0.21.0 and older report a
  syntax error on a `.dt` file containing either form. They also reject the `mutate` key in `domaintrail.jsonc` as an
  unknown configuration key, so upgrade every place that reads that file before adding the section.
- Rerun `dt generate ts`. `domaintrail/testing` 0.22 rejects contract tests generated with 0.21 when they are loaded.
- Run `dt fmt` once and commit the result. Long expressions have a new layout, so a CI format check otherwise fails.
  Then run `dt generate ts` again: generated files that state source line numbers must reflect the formatted models.

### Added

- Experimental `dt mutate` finds changes to model functions that tests let through. Start with
  `"mutate": { "runner": "bun", "tests": ["test/model/**/*.test.ts"] }` in `domaintrail.jsonc`, then run
  `dt generate ts` and `dt mutate --only Context.function`. Use `--changed <ref>` to select functions changed since a
  Git revision. See [Mutation testing with `dt mutate`](docs/guide.md#mutation-testing-with-dt-mutate) and
  [Mutation testing in practice](docs/guide.md#mutation-testing-in-practice).
- Write `first { condition => result, …, else => fallback }` for priority rules that try conditions in order.
  `dt check` suggests this form for nested `? :` chains. dt 0.21.0 and older cannot read a file with `first` expressions.
- In a function, mark an enum or union match arm whose result is Bool with `@equivalentMutation("reason")` when
  negating it has no observable effect for callers. `dt mutate` still tries the negation and reports the claim for review.

### Changed

- `dt fmt` wraps long expressions to make conditions easier to review. Running it again will reformat `.dt` files
  with long expressions.
- `dt check` warns once for each chain of nested `? :` expressions and suggests `first`. These warnings do not change
  the exit code.

### Fixed

- Update `ws` to 8.23.4 to fix denial-of-service advisories GHSA-8862-65x6-997w and GHSA-25qv-j4h4-x525 in the WebSocket
  server used by `dt open` and related commands.
- In Event Storming canvases, lines use separate tracks, stay behind notes and captions, and no longer cross them. Every
  note is placed, each exception band encloses only its own notes, and large canvases redraw less while the camera moves.

## [0.21.0] - 2026-12-28

### Upgrading

- Rerun `dt generate ts` with 0.21 to refresh your TypeScript. Regenerate any contract tests generated with 0.20 as
  well. `domaintrail/testing` 0.21 rejects those tests at load time.
- Validate or map untyped input before passing it to generated functions. An undeclared value reaching a generated
  `match` can now throw from context functions, rule predicates, command decisions, and direct checks that evaluate
  the match, including invariants, requirements, outcome choices, and postconditions. Use the enum guard or map
  unknown input to a declared case such as `Unknown`. The generated `validate<Aggregate>Transition` still returns an
  invariant violation for a match error during its invariant check. Contract tests still report invalid policy input
  and aggregate invariant failures for malformed match values.
- Rename model elements or functions that `dt check` now reports under M011. For example, `enum Action` now reserves
  `ActionValues`, which clashes with `value ActionValues`. A previously accepted `function Common(): Bool { true }`
  in another context now clashes with the reserved import name of a context named `Common`, even if it is unused.
- Update tools that parse or rewrite generated TypeScript, such as custom mutation tests. These excerpts show the
  old and new output for an enum match and for the optional comparison `note == null`.

  ```ts
  // 0.20
  switch (action as Action) { /* cases */ }
  return !(note !== undefined);

  // 0.21
  const $0 = action as Action;
  switch ($0) { /* cases */ default: return $unexpectedMatch('Review.Action', $0); }
  return !(note != null);
  ```

  In a union match, `reply.kind === 'Yes' ? true : false` now binds the subject to a temporary variable and
  tests `$1?.kind === 'No' ? false : $unexpectedMatch('Review.Reply', $1, 'kind')` after the first arm.
  Aggregate matches with multiple possible states or kinds also test the last arm explicitly.

### Added

- Each enum exports a readonly tuple `<Enum>Values` in declaration order and an `is<Enum>(value: unknown)` type guard
  that checks exact, case-sensitive membership.
- `equivalent` from `domaintrail/testing` compares two pure, synchronous functions over every combination of the
  supplied inputs. It returns the count on success and throws on differences. It works without fast-check.
  The example uses a generated `Review.canProceed` that accepts `Action` and returns true only for `Approve`.

  ```ts
  import { equivalent } from 'domaintrail/testing';
  import { Review } from './generated/index.js';

  const input: unknown = 'Approve';
  if (Review.isAction(input)) console.log(Review.canProceed(input));

  equivalent({
      model: Review.canProceed,
      reference: (action) => action === 'Approve',
      inputs: [Review.ActionValues],
  });
  ```

### Changed

- A generated `match` throws an `Error` for an undeclared enum value or union variant. An aggregate match with
  multiple possible states or kinds throws for an unexpected state or kind. Previously, enum matches returned
  `undefined` and union and aggregate matches fell through to the last case.
- Generated checks and expressions treat a runtime `null` in an optional position as absent, just like `undefined`.
  For example, `isMissing(note: String?)` with body `note == null` returned `false` for a runtime `null` in 0.20
  and now returns `true`. The generated type stays `string | undefined` and the input is preserved. This change
  handles absence only. Validate malformed input such as strings in numeric fields, `NaN`, and unsafe integers
  separately.
- Models can use `==` and `!=` between two optionals or between an optional and a present value if their types
  are compatible, for example `Int?` with `Int` or `Decimal(2)?`. Two absent operands are equal. One absent
  operand and one present operand are unequal. Guard optional operands before ordering comparisons.
- `domaintrail/testing` loads the optional fast-check peer on first use of a helper that needs it. The helpers
  resolve the peer's ESM entry so they share its instance with generated contract tests.

## [0.20.0] - 2026-12-25

### Upgrading

- Rerun `dt generate ts` if you use contract tests generated with 0.19. The tests check their generator version at
  load time, and `domaintrail/testing` 0.20 rejects tests generated with 0.19.
- The whole-model `schemaVersion` changes from 1 to 2 in `dt show --all --format json` and in both the result of
  `checkModel` from `domaintrail/unstable` and its `model`. If your code only accepts version 1, update it to accept
  version 2 and read `case.names` in match expression trees. In rule clause `body` fields, the case field changes
  from `{"variant":"A"}` to `{"names":["A"]}` for a single name and `{"names":["A","B"]}` for a grouped case.
  The same case shape applies to named rule lookups with `dt show --format json` and to Live View payloads
  (`/api/state` or WebSocket).

### Added

- `match` accepts a non-optional enum value. Use bare case names and list every value exactly once. There is no
  default case. If you add an enum value, `dt check` reports M009 in each match that omits it. Compare an optional
  enum subject with `null` first, for example `action != null && match (action) { … }`.
- Use `A | B => ...` to group enum values, union variants, aggregate states, or aggregate kinds that give the same
  result. Grouped cases cannot bind fields. A match over an aggregate uses either state names or kind names
  throughout.

  ```dt
  context Review {
    enum Action { Approve Revise Withdraw }
    function canProceed(action: Action): Bool {
      match (action) { Approve | Revise => true, Withdraw => false }
    }
  }
  ```
- In the language server, go to an enum value's definition from a match case, find its references in match cases
  and qualified uses such as `Action.Revise`, and rename it from a case. Rename updates the declaration and its
  uses, including individual names in grouped cases.

### Changed

- The Zed extension's grammar parses grouped match cases.
- Update the Live View's bundled Lucide icons to 1.94.0.

## [0.19.0] - 2026-12-20

### Upgrading

- Update Node.js if you use a 22.x release before 22.22.2, a 24.x release before 24.15.0, or any 23.x or 25.x release.
  The supported range is now `^22.22.2 || ^24.15.0 || >=26`: use Node.js 22.22.2 or later in the 22 line,
  24.15.0 or later in the 24 line, or 26 or later. npm warns on an unsupported Node.js version and fails when
  `engine-strict` is enabled.

### Security

- Upgrade to `ws` 8.23.2 to fix high severity advisory GHSA-37g9-w4hg-h9qr in the session server.

### Changed

- Update the runtime dependencies `langium` to 4.5.0, `vscode-languageserver` to 11.0.2, and `chokidar` to 6.0.1.

## [0.18.0] - 2026-12-16

### Upgrading

- Run `dt check` again. M052 warns when a state reachable from creation has no graph path to a terminal state, as
  can happen in an intentionally reversible lifecycle. Warnings do not change the exit code. M053 applies only
  when an aggregate declares a lifecycle `rule ... requires` and a graph path bypasses a required command.
- Update `dt check --base --json` consumers to handle `renameTracking` and `decisions.review.declarations` after a
  completed comparison. A renamed or moved declaration can appear as one correspondence in place of a removal and
  an addition. An invalid `renamed from` or `moved from` clause can fail the base check with M054–M058 (exit code 2).
- `renamed` and `moved` remain usable as names.
- Rerun `dt generate ts` to refresh generated contract test helpers.

### Added

- `dt show --all --format json` exports the whole resolved model in one beta JSON document with `schemaVersion: 1`.
  Use `--rev <ref>` with `--all` or a named model lookup to read committed sources at a branch, tag, or commit using
  the current workspace configuration.
- `dt check` checks lifecycle paths per aggregate or kind, with guards ignored. M052 reports reachable states with
  no graph path to a terminal state. Declare `rule Name { requires State: command }` inside an aggregate to require
  a command on every path to a state. M053 shows a shortest path that skips the required command.
- `domaintrail/unstable` exports the async `checkModel(sources, configText?)` for in-memory model checks in runtimes
  such as Cloudflare Workers. Pass source text keyed by workspace-relative paths and optional `domaintrail.jsonc`
  text to get `{ schemaVersion, diagnostics, model }`. The API needs no filesystem and carries no compatibility
  promise before 1.0. [Library API guide](docs/unstable-library-api.md)
- Use `renamed from OldName` or `moved from Old.Qualified.Name` to declare continuity across a Git base comparison.
  `dt check --base` validates clauses, infers pairs when the evidence is strong enough, and reports ambiguous
  candidates in `renameTracking` with `--json`. LSP rename adds the clause for supported declarations. M059 warns
  about stale clauses, and M060 warns when a persistent event disappears without a valid declared successor. Use
  `dt fmt --base <ref> --remove-stale-renames` or the LSP quick fix to remove stale clauses on nonpersistent declarations.
- `dt check --base --json` includes a beta declaration diff at `decisions.review.declarations` (`schemaVersion: 1`).
  It reports additions, removals, changes, and renames or moves with any accompanying content edits. Each entry has
  a `compatibility` class (`breaking`, `strengthened`, `relaxed`, or `unknown`) and a `basis` explaining it.

### Fixed

- Generated contract test helpers for different contexts no longer import each other. Helpers in the same output
  directory use a shared module for input types and arbitrary factories.

## [0.17.1] - 2026-12-06

### Added

- `dt check` warns (M051) when a `matches("...")` pattern has an escaped backslash right before a regular expression
  escape letter, as in `"^[^@\\s]+$"`. Patterns are raw (backslashes are not string escapes), so `\\s` matches a
  backslash or `s`, not whitespace: write `\s`. The guide now spells out that patterns are raw.

## [0.17.0] - 2026-12-03

### Upgrading

- Run `dt check` again. Models that passed before can now fail with M049 (exit code 2) when `never` rules make a policy
  reaction undeliverable. Review the policy and the blocking rules, then correct the model.
- Add `--full` to scripts or agent prompts that read detailed text from `dt show <command>` or `dt show <topic>`. The
  default text is compact. Text parsers for `dt check` should also accept a `reported` count on `open` rows for topics
  that have both open and reported details.
- Update `dt ask --json` consumers to read the required `rows` array, handle `decisionQuestions` entries as objects, and
  read structured `developer.readiness` entries in place of `developer.pathNotes`.
- Rerun `dt generate ts` to refresh generated TypeScript and contract tests.
- The language version remains 1, so existing `.dt` models carry forward without a language migration.
  `undecided`, `between`, `about`, `step`, `target` and `said` remain usable as names.
- The new question ledger used by `dt ask --record` and `--asked` is stored outside the repository by default. Run
  `dt ask --revisit` to put deferred questions back on the requester sheet. There is no automatic “still undecided?” prompt.

### Fixed

- Generated contract test arbitraries use direct list-length bounds from invariants. When input generation exhausts
  its retries, the failure names the rejecting invariants and shows the exact `arbitraries` override to supply.
  Reversed equality such as `3 == value.length` also tightens length hints for domain primitives.

### Added

- `dt ask --asked` recognizes identically worded questions when their identity changes only in binding status,
  binding route or emissions. Record an explicit requester deferral with `undecided` and use
  `dt ask --revisit` to bring it back for review. Deferred items stay open, including under `open: "fail"`.

- **Requester sheets** can record exact question identities with `dt ask --record`. Use `--asked` to distinguish
  new rows from questions previously recorded and still open. The ledger defaults to `asked/<base>.json` in the
  workspace's state directory outside the repository, one file per base (or `no-base.json` without `--base`).
  Workspace state is under `$XDG_STATE_HOME/domaintrail/`, with `~/.local/state/domaintrail/` as the fallback
  when `XDG_STATE_HOME` is unset, including on macOS. On Windows it is under `%LOCALAPPDATA%\domaintrail\state\`.
  Set `DOMAINTRAIL_STATE_DIR` to replace the state root, or pass a file to either flag. A successful `--record`
  prints `Recorded sheet N in <path>` to stderr for both default and explicit files. The ledger is advisory.
  `dt check` continues to report every open obligation.

- Requester sheets ask about immediate and settled outcomes where follow-ups can change the result. The sheet
  groups failure questions by delivery and distinguishes local conditions from rule refusal. With `--asked`,
  it marks matching delivery failures as covered and links open timing and outcome rows to related earlier
  questions. Each related row still needs an answer to the specific relation it asks about.
  The developer section lists model facts that can change the questions.

- `dt check --only-open` lists remaining open decisions in text or JSON and preserves diagnostics and exit codes.
  The JSON `lines` array includes unresolved obligations even when every decision in the topic has an answer.

- M049 reports when `never` rules make a policy reaction undeliverable, including after intervening commits.
  `dt check --base` reports narrowed delivery for policies that still have a viable path.

- Opt in with `rules.dependencies` to generate standalone TypeScript command dependency descriptors and see
  coordination pairs and adapter hints in `dt show <command>`. Add `--full` for reads and commands that can change
  them. Use `dt check --base` or `dt show <command> --base <ref> --full` to review changed entries.

### Changed

- `dt ask` reports immediate admission guard gaps as open developer hints and keeps any other unresolved conditions
  on the requester sheet. With `--base`, it flags conditions from added or changed rules written for another topic
  and groups items closed without an exact ledger entry by declaration.
- `dt ask --asked` points narrowed admission and outcome questions to an unambiguous whole question on an earlier
  sheet. Narrowed rows stay open and repeated recordings point to the earliest sheet. Opting into rule tests preserves the ledger scope.
- Requester ledgers use the `dt-asked/2` format. `dt ask --record` exits with code 3 if the destination ledger uses a
  different format.

- `dt ask --json` now requires a `rows` array with one entry per exact identity. `decisionQuestions` contains row
  objects instead of strings, and `externalReactions` entries include an `identity`. The text sheet groups
  equivalent questions across orders and delivery paths while retaining every identity in JSON and the ledger.
  `developer.readiness` replaces `developer.pathNotes` with structured facts containing `kind`, `subject` and `effect`.
  `rows` can include the annotation `related to an earlier preview` for current questions linked to earlier
  wording. The JSON totals include `related` and `covered` when those counts are positive.
- Generated rule scenario diagnostics name the adapter hook or option, show a short TypeScript example, and link
  to `npx dt guide rule-scenarios`, which includes a complete adapter.
- Multiline hints appear in `ruleScenarioSummary()` under `unsupported`, `modelGaps`, and `unsupportedComparisons`,
  and in `TestCase.skip`, `unsupportedReason()`, and `adapter.report`. A never-exercised failure lists up to
  the three most frequent reasons with their counts. The generated `_register.ts` prints `[unsupported]` warnings
  and shows only the headline for skipped cases.

- `dt show` summarizes command contracts and decision topics by default. Use `--full` for payloads, generated
  declarations, dependency detail, paths and rule evidence. JSON still includes full details.
  Compact topic text labels each item's status and `unknown:` terms, lists near misses on obligation lines,
  and puts binding and skipped-scenario notes under `Scenario notes`.

- `dt check` text includes a `reported` count on `open` rows when a topic has both. Policy narrowing shows up to
  three lost routes and a count of any remaining routes. Reaction marker changes that affect asked paths retain the
  direction and path count. Removals and delivering policy changes stay separate, and additions with no path effect
  can share one row.

- `commandRuleRefusals` omits a participant's factory when the rule only tests that participant's absence
  (for example, `i == null`). Creating it can satisfy a presence test such as `i != null`.

## [0.16.0] - 2026-12-01

### Added

- Cross-aggregate rules describe what must hold for instances sharing a root. Use `never` to forbid coexistence,
  state entry or a field change, `allow p.command while guard` for conditional acceptance, and `settled` for conditions
  at quiescence. A rule can pair `allow` with `settled`. The checker reports invalid bindings, impossible guards and
  conflicting clauses. Rule readings appear in `dt show <Rule>`, `dt check --explain` and the Live View.
- Declare correlation with `references order: OrderId -> Order unique` and event roles such as
  `references orderId: OrderId -> Order from emitter`. Policies can infer a to-one route, select one with
  `by order = orderId`, fan out with `by order all`, or delegate selection with `by application`. Generated decisions
  check emitted roles and factory assignments. Required policy contract tests check membership and fan-out completeness.
- Mark policy-only commands with `reaction command` or `reaction create command`. Decision analysis excludes direct
  starts for these commands and reports the assumed delivery paths. The checker flags missing delivering policies
  and linked Storming actors or external systems that start the command. Generated contexts export `reactionCommands`.
- `dt check` reports open, reported and answered decisions, including obligations around equal values, commit timing,
  skipped or repeated effects and lost reactions. `dt ask` produces requester questions by topic and ordering, with
  missing facts for developers. `dt ask --json` includes question text and covered item IDs, and `--lang ja` gives
  Japanese prompts. `dt show <topic>` shows the findings, evidence and missing facts. With `--base <ref>`, the commands
  prioritize acceptance or refusal changes, lost answers and changed refusal reasons. Configure `rules.default` or
  `rules.contexts` with `off`, `questions` (default) or `tests`. Set `open: "fail"` to gate in-scope open decisions.
- Generated TypeScript exposes pure `holds<Rule>` predicates, clause-aware descriptors, and typed
  `ruleRefused` constructors with a `commandRuleRefusals` catalog. With rule tests enabled, `scenarios(adapter)`
  checks actual refusal reasons, eligible acceptances, policy delivery, duplicate delivery and paired commits.
  Schedules cover checks before and after draining reactions and overlapping reads. The suite reports unsupported
  cases and fails clauses that receive no required exercise. See `dt guide rule-scenarios`.
- Outcome contracts support `changes field = expr` and `ensures { … }` over parameters, `before`, `after` and,
  in `ensures`, `emitted.Event.field`. Generated checks enforce these contracts and preserve unlisted fields.
  Generated bound decisions run postconditions automatically and throw on a violation. Generated contract tests
  include T7 for postconditions.
- Generated `validate<Aggregate>Transition` checks one observed transition against availability, requirements,
  choices, postconditions, invariants and event contracts. Generated specs and an application adapter also drive
  model-based tests of reachable sequences and invalid attempts, with shrinking and seed/path replay. Coverage
  reports distinguish verified, failed, unverified and unreachable transitions, outcomes and checks, with optional
  JSON output. See `dt guide model-based`.
- Expressions support optional chaining, null coalescing, ternaries, list literals and spread, `map`, `filter`,
  `sum`, Int and exact Decimal arithmetic, half-even rounding, and `match` on unions and aggregate states or kinds.
  Contexts can define pure typed functions, including functions taking an aggregate of that context.
- `dt migrate domain` updates legacy syntax, completes missing `changes` entries and preserves owned-entity
  identity comparisons. A successful workspace-wide run records the model language version in `domaintrail.jsonc`.
  Set `generate.ts.domain` to generate an opt-in `oxlint.domain.json` that checks the selected domain code for
  effectful imports, clock/randomness/I/O globals and unsafe type assertions.

### Changed

- Outcomes must list every required field they make exist, including `id` on creation. Unlisted newly available
  optional fields start as null. Owned-entity equality compares all fields, including in generated equality helpers,
  membership and uniqueness checks. Generated equality short-circuits on identical references.
- Generated command function types end in `Command`. Contexts expose bound constructors that run model requirements
  and outcome choices and build declared errors when their fields can be inferred. Int-backed IDs and primitives
  return a `Result` even without declared invariants.
- `dt check` and `dt generate ts` distinguish model errors from operational errors. Generation reports changed
  TypeScript exports after the first run. With an implicit root, generation stops if config discovery finds a
  nested workspace, and suggests how to select it.
- `dt guide` and `dt init` share a model-first workflow. `dt init --apply` writes agent guidance for new workspaces
  and prints additions for existing files. With TypeScript generation configured, `dt show <Element>` lists
  generated exports and flags missing or stale modules.

### Removed

- The DSL drops `and`, `or`, `not`, `implies`, `exists` and the function forms of collection and string operations.
  Dot access to a field named `length` is also removed.
- Generated public indexes drop the generic `decide`, `decideNamed` and `decideByKind` constructors in favor of
  command-specific constructors.

### Fixed

- Generated checks reject fractional Int values and validate inline Int fields and transition inputs and events.
- M029 and M030 show a named-outcome conversion for commands with alternative target states. M006 explains
  when to use one transition per source state or split the outcomes by choice.

### Upgrading

1. Preview with `dt migrate domain --dry-run`, then run `dt migrate domain` without file arguments in each workspace.
   Save the resulting `"language": 1` with the model. Review missing fields added to `changes` and assign a value
   when the model determines it. Apply these replacements manually wherever migration reports an unrewritten use.

   - `ready and not blocked or override` → `ready && !blocked || override`
   - `p implies q` → `!(p) || q`
   - `exists(note)` / `!exists(note)` → `note != null` / `note == null`
   - `count(xs)`, `length(text)`, `matches(text, "r")` → `xs.length`, `text.length`, `text.matches("r")`
   - `all(xs, x => p)`, `any(xs, x => p)` → `xs.every(x => p)`, `xs.some(x => p)`
   - `contains(xs, x)`, `unique(xs, x => key)` → `xs.includes(x)`, `xs.unique(x => key)`
   - Entity identity `a == b`, `xs.unique()`, `xs.includes(e)` → `a.id == b.id`, `xs.unique(x => x.id)`, `xs.some(x => x.id == e.id)`
   - Create or transition omitting a newly required field → Add `changes field = field` if a same-named parameter supplies it, or `changes field` if the implementation supplies it.

   For identity-based distinct keys, use `key.id` when the key is an entity. Rename fields accessed as `record.length`
   to a name such as `record.size`. Rename a user-declared `integer` invariant on an Int-backed type and any
   declaration colliding with the generated `check<Command><Aggregate>Ensures`, `<Aggregate>Transition` or
   `validate<Aggregate>Transition` names. Rename collisions with `TransitionViolation`, `TransitionValidation`
   or `EventContract` as well.

2. Update scripts that branch on exit status. Both commands return `0` on success.

   - `dt check` model errors (`1` → `2`)
   - `dt check` missing sources (`1` → `3`)
   - `dt check` invalid config (`2` → `3`)
   - `dt check` in-scope open decisions configured to fail (No gate → `1`)
   - `dt generate ts` model errors (`1` → `2`)
   - `dt generate ts` missing sources or blocked output (`1` → `3`)
   - `dt generate ts` invalid config (`2` → `3`)

   If a script reads the last line of `dt check` as the diagnostic summary, switch to `dt check --json` and read
   `.summary`. Text now appends a `decisions:` block with counts, topic rows and a possible `next:` line. Read
   `.decisions.categories` for the decision data. For example, replace `dt check | tail -n 1` with
   `dt check --json | jq '{summary, decisions: .decisions.categories}'`. Set a context's entry to
   `{ "level": "tests", "open": "fail" }` to gate open items. With `--base <ref>`, only introduced or affected
   open items can trigger the gate. Reported lines do not trigger it.

3. Run `dt check`, then `dt generate ts` to refresh TypeScript and configured contract tests. Update handwritten
   command types and `declared` keys from `AddItemOrder` to `AddItemOrderCommand`. Replace generic runtime calls
   with their generated bound constructors and remove duplicate expression-backed checks from handlers.

   ```ts
   // Before
   const add = decide<Shop.AddItemOrderDecision>(Shop.OrderShape, { Draft: addItem })
   // After
   const add = Shop.decideAddItemOrder({ Draft: addItem })
   ```

   Pass body-less requirements or external choices in the second argument, for example
   `{ checks: { externalRule: predicate } }`. Supply `rejects: { requirementName: buildError }` there if a required
   error field cannot be inferred. Handle Int-backed constructors as results, for example replace
   `const id = makeOrderId(raw)` with `const id = unwrap(makeOrderId(raw))` in a fixture using your test helper.
   In application code, branch on `result.ok` before reading `result.value`. Pass the full aggregate to
   `checkOrderCommon` when a common invariant matches on `this`. If an assignment from a development model fails
   M021, move `changes x = e` to the named outcomes that have `x` and make `e` match each target type. Use fresh
   lambda and match binding names in outcome contracts in place of `before`, `after` or `emitted`.

4. When adopting rules, set `rules.contexts.<Context>` to `"tests"` to emit scenarios and register
   `register(Billing.scenarios(adapter))` with the generated test runner. In resolved-model JSON, read each
   `rule.clauses[]` entry's `form` and `body`. For readers built against the development format, change
   `read(rule.form, rule.body)` to `for (const { form, body } of rule.clauses) read(form, body)`.
   An `allow` paired with `settled` has two entries.

5. For an application guard modeled as a `never` clause, replace the old application error with the generated
   reason. Use the offending command, the rule ID and the root key, and keep the rule ID for API error mapping.

   ```ts
   // Before
   if (cancelled) return { ok: false, error: { type: 'OrderCancelled' } }
   // After
   if (cancelled) return { ok: false, error: Billing.ruleRefused('Invoice.pay', 'Billing.CancelOrPay', orderId) }
   ```

   In a scenario adapter, pass the application's actual error and decision input to the awaited observer.
   For adapters built against the development format, replace the bare `error` field.

   ```ts
   // Before
   await observe({ ...attempt, at: 'refusedAttempt', error: result.error })
   // After
   await observe({ ...attempt, at: 'refusedAttempt', input, reason: { kind: 'domain', error: result.error } })
   ```

   Include actual `input` on commit observations too. Report operational refusals with
   `reason: { kind: 'technical', reason }` and retry or absorb recoverable conflicts in success controls so they
   can commit. Supply `netEffect(family, item)` for comparisons with a fresh post-drain baseline and
   `equalValueInput(command, family)` for equal-value cases. Pass the invocation's explicit input through to the
   application. A refusal with an unrelated error earns no credit, and the suite fails a clause when no case
   supplies the evidence it requires. See `dt guide rule-scenarios` for adapter hooks and evidence requirements.

## [0.15.0] - 2026-11-22

### Added

- Kinds of an aggregate: `kind Name { … }` declares a kind the aggregate is made as and keeps for its life, with its own
  fields, invariants, commands (its create commands among them) and `on` cases that decide a common command for it. The
  aggregate is a sum of its kinds with a common part, not inheritance: a kind adds to the common fields, invariants and
  commands and never overrides them. A common command has its behaviour in itself, or in an `on` case in every kind,
  never both. See ADR 0037 and `dt guide kinds`.
- `dt check` rules for kinds. M030 (errors) covers:
  - a common behaviour mixed with kind cases, or a kind without its case;
  - an `on` case for a command that is not common, or for a factory;
  - a common `create command`, or a kind without one;
  - a field named `kind`, or a kind named like a state;
  - the transition shorthand where the aggregate has both kinds and states.

  M031 (warnings) covers:
  - kinds that declare nothing (a readonly enum field says the same);
  - a field that every kind declares the same (it is a common field);
  - `on` cases that are alike in every kind (the behaviour is common);
  - a state that no kind reaches;
  - optional fields that an aggregate without kinds requires only for some values of an enum field (the shape of kinds).

  A kind's fields are in scope only inside the kind (M010), and only its commands change them (M021, M028).
- Generated TypeScript for kinds:
  - a type per kind, and per kind and state, tagged with `kind`; `PickupSite` is the union of its kinds;
  - an `is<Kind><Aggregate>` guard;
  - commands of a kind that take only that kind's aggregate;
  - for a common command decided per kind, a contract keyed by kind (`{ Store: …; Center: … }[S['kind']]`) and a
    decision with one function per kind, implemented with the runtime's new `decideByKind`.

  Through `anyState<Aggregate>Commands`, a command of another kind returns the new `CommandNotForKind`
  (`{ type: 'CommandNotForKind', aggregate, command, kind, expected }`). Unlike `CommandUnavailable`, it never passes,
  because a kind never changes. Through the command's own type, another kind throws, as a caller's bug.
- Date and time types (ADR 0038, `dt guide dates`):
  - `Date`, `Time`, `YearMonth` and `DateTime`: values on a calendar or clock, without a time zone;
  - `ZonedDateTime`: a date and time in a time zone, as RFC 9557 text such as `2026-12-01T10:00:00+09:00[Asia/Tokyo]`.
    Its offset must be the zone's at that time, and it orders by instant;
  - `TimeZone`: an IANA time zone, which only equals.

  Values of one type compare with each other and with string literals of that type. `dt check` checks those literals:
  `"2026-02-30"` is not a `Date`. Values of different types never compare (M009): convert them in your code, where the
  time zone is known, and pass the result in as a parameter. In TypeScript each type is branded canonical text
  (`PlainDate`, `PlainTime`, `PlainYearMonth`, `PlainDateTime`, `ZonedDateTime`, `TimeZone`). The runtime makes values
  with `parseDate`, `parseTime`, `parseYearMonth`, `parseDateTime`, `parseZonedDateTime`, `parseTimeZone`,
  `parseTimestamp` and `timestampOf`, and has `instantOf` and `zonedCompare` for zoned values. Temporal reads and prints
  the same text; the generated code does not depend on it.
- A path in `changes` (`changes schedule.plannedDate`) is reported by M021 with what to write instead, instead of two
  syntax errors.

### Changed

- `Timestamp` is generated as branded canonical text (`2026-11-22T09:30:00.000Z`, UTC with milliseconds), no longer as
  a JavaScript `Date`. It crosses JSON and `structuredClone` as it is, and compares with `<` and `===`.
  `JSON.stringify` of a `Date` writes the same text, so stored JSON stays readable.
- `readonly` may be written on the fields of a kind.

### Removed

- The lifecycle selector of 0.13.0 (a `readonly` enum field with `transitions for kind == E.X { … }`). Kinds replace it.

### Upgrading

- **`Timestamp`**: regenerate the TypeScript, then fix what the compiler reports:
  - make a `Timestamp` with `timestampOf(new Date())` or `parseTimestamp(text)`, not `new Date()`;
  - compare with `<` and `===`, not `getTime()`;
  - write `t`, not `t.toISOString()`;
  - where you calculate with dates, use `new Date(t)`, then `timestampOf(…)` to get back.

  A clock that feeds `Timestamp` parameters returns `timestampOf(new Date())`. Data stored as JSON reads back unchanged.
  A store whose driver returns `Date` objects (a database column of a date type) needs `parseTimestamp` (or
  `timestampOf`) where it loads a `Timestamp`. In contract test options, examples give `Timestamp` values as strings.
- **`transitions for`**:
  - rewrite `readonly kind: E` with `transitions for kind == E.X { on c { … } }` as `kind X { on c { … } }`, and keep the
    enum only if something else uses it;
  - move each create command into its kind, one per kind;
  - move the fields that only one value of the enum has into that kind, without `?`;
  - a common command whose outcomes were common and grouped at once: give its common outcomes to every kind's case.

  In the implementation, a common command decided per kind uses `decideByKind` with one function per kind. The JSDoc of
  its generated decision says so.
- **New keywords**: `kind`, `Date`, `Time`, `YearMonth`, `DateTime`, `ZonedDateTime` and `TimeZone`. Rename a declaration
  that has one of these names. A field named `kind` stays valid, except in an aggregate with kinds. `transitions` is no
  longer a keyword.
- **New generated names**: `<Kind><Aggregate>`, `is<Kind><Aggregate>`, `<Command><Aggregate>NotForKind` and the runtime's
  date and time names. If `dt check` reports M011 for one of them, rename your declaration.

## [0.14.0] - 2026-11-18

### Added

- For every command that takes an aggregate with states, generated TypeScript derives where the command can be called
  from its source states (per kind with a lifecycle selector), with no new DSL syntax:
  `can<Command><Aggregate>(aggregate)` narrows an aggregate to the command's input, and
  `anyState<Aggregate>Commands(commands)` calls your commands on an aggregate in any state. A call in a state that is
  not a source state returns `CommandUnavailable` without calling the command:
  `{ type: 'CommandUnavailable', aggregate, command, state, expected }`, plus `kind` with a lifecycle selector. Its
  `type` never equals a declared error's, so code that handles any command can tell state rejections apart.
  `available<Aggregate>Commands(aggregate)` lists the commands callable in the aggregate's state, and
  `<Aggregate>Availability` holds the source states as data. For example, use
  `Sales.anyStateOrderCommands(commands).cancel(order, params)` instead of narrowing `order` by hand. See ADR 0036
  and the guide's "Commands in any state".

### Changed

- A command called through a cast in a state that is not a source state throws an `Error` naming the state and the
  source states. `decide` used to throw a `TypeError`. A `decideNamed` command used to run its decision and return an
  aggregate of the target state without the source state's fields; it now throws before the decision runs.
- `decideNamed` takes a fourth argument, `{ availability, command }`, for a command that takes an aggregate with
  states. The argument is required by its type; factories and aggregates without states take none. A command name
  that the availability does not have throws when the command is made.
- Runtime helpers named only in doc comments are no longer imported by generated modules, so a label such as
  "Availability" no longer causes an unused import.

### Upgrading

- Regenerate TypeScript, then add `{ availability: <Context>.<Aggregate>Availability, command: '<command>' }` as the
  fourth argument of each `decideNamed` call whose command takes an aggregate with states. The JSDoc of the generated
  `<Command><Aggregate>Decision` shows the exact argument. For example:
  `decideNamed<Sales.ShipOrderDecision>()(Sales.OrderShape, { shipped: 'Shipped' }, decision, { availability: Sales.OrderAvailability, command: 'ship' })`.
- The generated names `<Aggregate>Availability`, `can<Command><Aggregate>`, `<Command><Aggregate>Unavailable`,
  `<Command><Aggregate>FromAnyState`, `<Aggregate>CommandsFromAnyState`, `anyState<Aggregate>Commands` and
  `available<Aggregate>Commands` are new. If `dt check` reports M011 for one of them, rename your declaration.
- If your code caught the `TypeError` of a call in a wrong state, catch the new `Error` instead, or call the command
  through `anyState<Aggregate>Commands` and handle `CommandUnavailable`.

## [0.13.1] - 2026-11-13

### Fixed

- When Claude Code or Codex cannot start because of an executable format error (`ENOEXEC`), `dt open` now identifies
  the command, startup stage, OS and error code, with guidance to inspect or reinstall the executable or use another
  agent or no agent. This covers startup checks and cold turns; warm Claude startup logs the same diagnostic.

## [0.13.0] - 2026-11-13

### Added

- Generated TypeScript contexts with commands export `commandErrors`: a literal-typed map from
  `'<Aggregate>.<command>'` to the error `type` values declared by that command's `errors` and `requires … else`.
  Commands without declared errors have an empty array. For example, use `Sales.commandErrors['Order.confirm']` to
  document possible decision errors; primitive constructors and verified factories are outside this catalog.
- `dt knowledge list` searches the configured knowledge store with `--query`, repeatable `--about`, `--when`, `--kind`
  and `--origin` filters, plus `--perspective`, `--session`, `--bookmarked` and `--retired exclude|include|only`.
  Results are newest first; `--limit` and `--cursor` page through them. `dt knowledge show <id> --history` shows an
  item and available earlier versions. For example, run `dt knowledge list --query delivery --bookmarked --json` or
  `dt knowledge show kn_00000001 --json`. Each command's `--json` emits one JSON document, including an error document
  on failure.
- `dt knowledge edit <id>` opens a JSON document in `VISUAL` or `EDITOR` for the item's title, text, labels and
  `about` references. Keep its `id` and `version` unchanged. A changed edit checks the opened version atomically;
  if another write changed the item, it refuses the stale edit and asks you to reopen the editor. Saving unchanged
  content leaves the version and audit unchanged.
- `dt knowledge retire <id> --reason replaced --replaced-by <id>` and `unretire` manage retirement; `proposals`,
  `approve <proposal-id>` and `dismiss <proposal-id>` handle retirement proposals. `delete <id>` confirms the item's
  ID and title interactively; scripts must pass `--yes`. `restore <id>` can recover a deleted item before the store
  sweeps it. For writes, the files store defaults to the OS username; Cloudflare requires `--actor <name>`. CLI actor
  names are self-asserted and recorded with a `cli:` prefix, not verified Cloudflare Access identities.

### Changed

- Knowledge corrections can supply an expected item version. The files and Cloudflare stores reject stale
  corrections without changing the item or audit; the Cloudflare API returns HTTP 409 for a version conflict.
  Existing callers that omit the expected version retain their behavior.

## [0.12.0] - 2026-11-11

### Changed

- Generated domain errors now use their bounded context in the `type` tag (`Sales.EmptyOrder`), including generated
  `Invalid…` errors from IDs and domain primitives. Error interfaces keep their names within each context module.
- Generated event `type` tags and command result `events` keys use qualified names such as `Sales.OrderPlaced`.
  Same-named events in different bounded contexts can now be emitted by one command.

### Upgrading

- Regenerate TypeScript, then update error constructors, `type` comparisons, and error response handling from
  `EmptyOrder` / `InvalidOrderId` to `Sales.EmptyOrder` / `Sales.InvalidOrderId` (using your context names). Generated
  contract tests now expect these qualified tags. Domain errors in the collaboration and knowledge HTTP APIs also use
  qualified tags on the wire; API-owned errors keep their existing tags.
- Regenerate TypeScript, then change event literals, `switch` cases, subscribers, and result keys to qualified names.
  For example, use `{ 'Sales.OrderPlaced': { type: 'Sales.OrderPlaced', ... } }`.
- Persisted event data consumed outside DomainTrail needs its short tags migrated or normalized when read. Existing
  DomainTrail session outbox rows are normalized on read; newly written rows use qualified tags.

## [0.11.0] - 2026-11-10

### Added

- `dt check --no-knowledge` skips diagnostics for the files knowledge store while keeping model, storming and journey
  checks. `dt check --scope dtes` reports only Event Storming diagnostics; it still reads the `.dt` model to resolve
  `ref`s and fails if model syntax prevents that check or no `.dtes` file is found. Both options also work with JSON
  output, so an AI agent can ask for findings relevant to its current edit.

### Changed

- Repository maintenance: added commitlint and prek hooks for commit messages and staged files, and updated `ws`.

### Fixed

- Generated `_runtime.ts` now type-checks with `strict` and `noUncheckedIndexedAccess`, including choice, list and
  decimal helpers.
- Contract tests generated into separate context packages now type-check when one context uses another context's
  arbitraries and the referenced context has `@externalCheck` declarations. The required external checks for
  `contract` remain required.

### Upgrading

- If you disabled `noUncheckedIndexedAccess` or excluded generated contract tests from TypeScript checking to work
  around these errors, update domaintrail, run `dt generate ts` again, then restore those checks. Run the generated
  contract tests after supplying the declared external checks your model requires.

## [0.10.0] - 2026-11-10

### Added

- **Kind-specific aggregate lifecycles and named command outcomes** (`dt guide kind-lifecycles`, ADR 0035): a required
  `readonly` enum field can select a lifecycle through `transitions for`; `initial` identifies its starting states.
  Named `outcome`s give each result its own target, changes and events, even when results share a target. `select`
  expressions distinguish results from the same source; a decision outside the DSL can declare a reasoned
  `@externalCheck`. The State View can show one kind at a time, and `dt show` lists its valid states and outcomes.
- **Generation readiness checks**: `dt check --for-generation` reports unresolved natural-language `select`,
  `requires` and `invariant` decisions as errors; `dt generate ts` runs this gate before writing. External checks
  require typed implementation slots and generated contract tests.
- **Collaborative Event Storming guidance**: distributable Big Picture and Design Level examples, optional
  `dt check --storming-level design-level` advice, and an invitation to choose a Design Level scope after the journey
  advances. A command issued by an actor can use `on Event` to express Event → Actor → Command without a policy.
- **Project-shared knowledge bookmarks** in the files and Cloudflare stores: mark or unmark an item and filter the
  list to bookmarks. The mark survives correction, extraction and retirement. A separate Knowledge screen opens a
  searchable list beside the full detail and its actions; the sidebar remains available beside the canvas.
- **Codex as an agent for `dt open`, `dt collab` and `dt agent`** with `--agent codex`, including read-only copies of
  approved external paths. Custom Claude Code `agent.run.allowedTools` rules are not supported for Codex.
- **`dt init` for AI-first setup**: a noninteractive, project-aware layout plan in text or versioned JSON, with
  evidence and unresolved decisions. `dt init --apply` creates `domaintrail.jsonc` only for a new single-package
  workspace without existing model files; it preserves existing settings and sources. In a monorepo, choose the
  generated TypeScript owner before editing the configuration. Independent products need separate roots.

### Changed

- In chat, a human answer appears after its AI question and the resumed AI work after that answer, with their thread
  links. Typing in the message composer no longer rerenders the whole page and chat stream for each character.
- At Design Level, a command or policy at the same position in several lanes is drawn once with lines to each lane's
  event. When the design already connects an exception's branch events, the redundant branch line is omitted while
  its selectable label remains.

### Fixed

- The reply action on a Solo AI run card is anchored to that card and revealed on hover, focus or touch.
- A command's undecided handler now asks “What handles it?”; its issuer still asks who acts. Codex can list an
  approved read-copy directory using the trailing slash shown in its prompt.

### Upgrading

1. **Review model decisions before generating.** Legacy commands with one target remain accepted. A legacy
   multi-target transition such as `Pending -> Approved | Rejected` cannot be generated until its alternatives have
   named outcomes. Move command-level `changes` and `emits … when` to the corresponding outcomes and give every
   competing outcome a `select` rule. For example:

   ```dt
   // before
   command review() {
     Pending -> Approved | Rejected
   }
   // after: replace result with the actual decision available in your model
   command review(approved: Bool) {
     outcome approved: Pending -> Approved
       select { approved }
     outcome rejected: Pending -> Rejected
       select { not approved }
   }
   ```

   An expression-free `requires` or `invariant` needs an executable expression or a reasoned
   `@externalCheck("why this decision is external")`; the annotation is an obligation, not a check. Run
   `dt check --for-generation` to find remaining blockers. For a kind-specific lifecycle, add a required `readonly`
   enum selector, applicable `initial` states and `transitions for` groups. See `dt guide kind-lifecycles`.
2. **Implement external obligations and run generated tests.** An external check needs its generated typed slot and
   contract tests enabled with `generate.ts.tests`; generation fails if those tests are disabled. After changing the
   model, run `dt generate ts`, update implementations for named outcomes, and run the generated tests. Regenerate
   even when the model did not change: contract tests generated by 0.9 do not load with another minor version.
3. **If using the Cloudflare knowledge store**, apply `0004_bookmark.sql` and deploy the new Worker and page as its
   template README's Upgrade section describes. Existing items start unbookmarked. The `files` store needs no
   migration.

## [0.9.0] - 2026-11-07

### Added

- **Following** (`docs/live-view.md`, ADR 0026's appendix): only the reader and whom the reader follows move the
  reader's camera. The AI is followed from the ○ / ◉ left of its status in the app bar or from its row in the
  participants; while followed, a run's changes are brought into view (in the view that draws them). Sending a request
  to the AI (a message for it, an answer, a pick, the facilitator's AI に送る, an approved proposal of one's own) follows
  it on the sender's page only. A participant is followed from their row: the page opens the storming, level, timeline
  and exceptions' layer they are on and fits what their canvas shows. Any move of the reader's own stops following; one
  followee at a time; a thin frame in the followee's colour shows it. A participant's presence now carries the camera.
- **Hiding the resolved hotspots** (ADR 0032 §10): 「解決済みを表示」 in the Event Storming 絞り込み, on by default, per
  viewer; off, the resolved hotspots and their lines are not drawn and their places are left empty — no sticky moves.
  Each sticky they are on keeps a green ✓ in its corner (left of its 「k/n」), which tells what was agreed on hover and
  selects the hotspot; the sticky's detail lists all its hotspots whatever the filter. `dt export svg
  --resolved-hotspots hide` draws the same. Going to an element the view does not draw (the palette, a `#select=` link,
  the knowledge, the detail, a chat's reference, a turn's marks) shows it first, then selects it.
- **Retiring knowledge** (廃止, ADR 0031 §12): an item that no longer holds is retired, not deleted — its text, sources
  and versions stay — with a reason (置き換わった, with the item that replaces it; 当てはまらなくなった; 誤り) or
  none, 元に戻す for 10 seconds, and 廃止を取り消す. A retired item leaves the lists, a sticky's detail and the dots
  (廃止も表示 shows it faded), and the AI no longer reads it: the answerer and the runner start
  `dt mcp --without-retired`, and the extractor gets only the retired items' titles and reasons. **The AI proposes,
  people decide**: the extractor and the review of a run (below) propose to retire an item, or to undo a retirement,
  with a reason and evidence, in 廃止の候補 at the head of the ナレッジ list (承認 / 却下, never in the chat); a
  dismissed proposal comes back only on new evidence; an AS-IS item is never proposed for differing from the TO-BE.
  The Worker's page retires and decides too. `dt mcp`'s `knowledge_for_element` and `knowledge_search` take
  `include_retired`. The `files` store keeps a `retired:` map in the item's file and the proposals in
  `knowledge/proposals/`; the `cloudflare` store needs the Worker's migration 3 (see Upgrading).
- **探す** in the middle of the app bar (`docs/live-view.md`): a button shaped like a search field (🔍 探す ⌘K, Ctrl K
  elsewhere), in both worlds, opening the palette that ⌘K opens. Empty, it lists the actions on the selected sticky and
  the five last selections; typed, the matching actions, then what it finds in both worlds, a section each with its
  count — the stickies of every storming and the domain model's contexts, elements, commands and states. It matches the
  label and the name (the ID) only: equal first, then starting with it, then holding it, then the name only (shown
  marked); eight per section, 「ほか n 件」 for the rest. A sticky whose `ref` names a model element has it hung under it.
  Picking one goes there, taking away what hides it (a level, the exceptions, a main flow, the 絞り込み, the contexts
  narrowed, the catalog's filter) and saying so for a moment.
- **The review at a run's end** (`dt guide session`, ADR 0034): a run that changed stormings is checked before it ends —
  dt's rules on its diff (a hotspot resolved while the sticky it is on stayed as it was, a sticky changed under a
  hotspot left open, a former label or name another sticky still has, a new sticky with another one's label), then one
  more turn of the same run over the neighbourhood of what it changed (the hotspots on it, one relation away, and the
  decisions and rules about them, never AS-IS nor retired), in which the AI fixes what is at odds within the request and
  says why for what it keeps. The run card shows 見直し — what was found, fixed and kept — and the
  facilitator's 見直しを頼む while something is left. What the review finds at odds with knowledge goes to the next
  extraction as a conflict, and an item it finds no longer holds becomes a 廃止の候補. A renamed sticky's knowledge
  follows the new name. On by default; `agent.run.review: false` turns it off.

### Changed

- **`reads` is written on the row of whoever decides** (ADR 0032 §9; see Upgrading): a policy `reads` the read models it
  looks at (「〜が起きたら、〜を見て、〜を出す」), and a command a policy issues has no `reads` (**S030**, an error whose
  hint names the policy). A policy issues one command (**S031**, an error: split it, one policy per command). `dt fmt`
  orders a policy's clauses `on`, `reads`, `issues`, `by`. `dt migrate dtes` also rewrites `.dtes` files of 0.8: it
  moves the `reads` of a command a policy issues to that policy, with its comments.
- **The Design Level draws a read model before whoever reads it**: read model → the policy's note (in both layouts, a
  read model column between events and policies), no longer read model → command. Every `reads` line says, in
  Japanese, 「「B」は「A」を見て判断する」.
- **The Event Storming canvas carries a timeline, and the exceptions are a layer over it** (ADR 0032 §11,
  `docs/live-view.md`): the breadcrumb is the storming › すべて or one main flow (the trunk through every stage is one;
  no picker for a storming with one), and one main flow is drawn in the layout of すべて, the other main flows and the
  exceptions branching off them left out where they stood — no sticky moves; a stage with nothing drawn keeps its
  frame, dashed. Beside the breadcrumb, the toggle ↳ 例外 (in the exceptions' pink, with how many) includes the
  exceptions (the default) or not — the former 「例外を表示」, out of the 絞り込み now — and its ▾ emphasizes one: its
  path stays dark, the rest goes faint, nothing moves. A lane's label on the canvas emphasizes its exception too. The
  emphasis is close to a selection: never remembered, followed nor printed; its ×, a second Escape or a press on the
  empty canvas ends it. The navigator's rows show the same canvas: a stage's row brings its frame into view, a main
  flow's row puts it on the canvas, an exception's row emphasizes it.
- **`dt export svg`** (see Upgrading): `--timeline <ID>` draws one main flow, by the ID of any of its timelines, in the
  layout of every flow; `--exceptions include|exclude` (`show` and `hide` are still taken, as their earlier names). The
  heading says すべて or the main flow, and 例外を含む / 例外なし.
- **The camera no longer moves for a run's changes** unless the reader follows the AI: the marks and the bar
  (「ほかに n 件の変更 →」) say where they are (it moved when none was in view).
- **The AI**, deciding what answers a hotspot, changes the sticky and writes the hotspot's resolution, both.
- **The app bar on a narrow window**: under 40rem the workspace's name goes and 探す is its magnifier alone; at a
  phone's width the brand's name, the extraction switch and the words of the AI's state go.

### Removed

- `reads` in a command a policy issues: an error (S030), moved by `dt migrate dtes`.
- **The view of a stage and the view of an exception**: a stage is a frame on the canvas, an exception is emphasized
  on the layer. `dt export svg --stage` is gone, and `--timeline` no longer takes an exception (see Upgrading).

### Fixed

- A run no longer fails as an agent error, with the subscriber claiming no further run until restarted, when dt writes
  `domaintrail.journey.json` while the run runs (the facilitator acting on the journey, an approved request, an
  interview's brief settled): the run's check of the files the agent changed skips it.
- ⌘K no longer matches a sticky by its kind or its storming: a word in a storming's name (「注文」 in 「注文から入金まで」)
  listed every sticky of it.

### Upgrading

`.dtes` files of 0.8 with `reads` in a command a policy issues, or a policy issuing several commands, no longer check.
Commit first, so that each step is a diff to review.

1. **Move `reads` to the policies:**

   ```sh
   dt migrate dtes --dry-run   # lists what would be moved and what is left
   dt migrate dtes             # rewrites in place; exits 1 if something is left
   ```

   It moves the `reads` of a command issued by exactly one policy to that policy, with its comments:

   ```dtes
   // before (0.8)
   command IssueInvoice "請求書を発行する" {
     reads OrderTotal // 合計を見て請求額を決める
     handledBy Invoice
     emits InvoiceIssued
   }
   policy BillConfirmedOrder "注文が確定したら請求する" {
     on OrderConfirmed
     issues IssueInvoice
   }
   // after (0.9)
   command IssueInvoice "請求書を発行する" {
     handledBy Invoice
     emits InvoiceIssued
   }
   policy BillConfirmedOrder "注文が確定したら請求する" {
     on OrderConfirmed
     reads OrderTotal // 合計を見て請求額を決める
     issues IssueInvoice
   }
   ```

   What it lists as left, to change by hand, then run it again:
   - **S031**, a policy that issues several commands (the `reads` of its commands are left where they are): split it,
     one policy per command, each `on` the same events.

     ```dtes
     // before: S031
     policy BillConfirmedOrder {
       on OrderConfirmed
       issues IssueInvoice, RequestShipment
     }
     // after
     policy BillConfirmedOrder {
       on OrderConfirmed
       issues IssueInvoice
     }
     policy ShipConfirmedOrder {
       on OrderConfirmed
       issues RequestShipment
     }
     ```

   - **S030**, the `reads` of a command several policies issue (not copied to each): write it in the policy that looks
     at it — in each, when they all do — and remove it from the command.

     ```dtes
     // before: S030
     command RemindPayment {
       reads Unpaid
       handledBy Invoice
       emits PaymentReminded
     }
     policy RemindWhenOverdue {
       on PaymentOverdue
       issues RemindPayment
     }
     // after (and the same in the other policy that issues RemindPayment, if it looks at Unpaid too)
     command RemindPayment {
       handledBy Invoice
       emits PaymentReminded
     }
     policy RemindWhenOverdue {
       on PaymentOverdue
       reads Unpaid
       issues RemindPayment
     }
     ```

   As in 0.8.0, what nobody has decided is never guessed: put an open hotspot on the policy, asking it.
2. **Run `dt fmt`** once and commit it apart: a policy's clauses are ordered `on`, `reads`, `issues`, `by` (a policy
   `by` an actor gets its `by` last).
3. **`dt export svg --stage <ID>`** is an error: drop it to draw every flow, with the stage's frame in it, or use
   `--timeline <ID>` for a main flow. `--timeline` with an exception's ID is an error too: draw every flow (its
   exceptions included by default). `--exceptions hide` / `show` still work; write `exclude` / `include`.
4. **The `cloudflare` knowledge store**: apply the Worker's migration `0003_retirement.sql` and deploy the new Worker,
   as its README's Upgrade says (`dist/knowledge-worker/README.md`): copy the new `worker.js`, `page/` and
   `migrations/`, `npx wrangler d1 migrations apply knowledge --remote`, then `npx wrangler deploy`. Until it is
   deployed, 廃止する and the proposals get 404. The `files` store needs nothing.
5. **Regenerate** with `dt generate ts`: the generated contract tests fail to load with another minor version.
6. **Config**: nothing to change. `agent.run.review` is new and on by default (one more turn for a run that changed
   stormings); set it to `false` to turn the review off. The Live View's remembered choices of a storming's view are
   read anew: a stage as every flow, an exception's timeline as every flow with its exceptions, 「例外を表示」 off as the
   exceptions excluded.

## [0.8.1] - 2026-11-06

### Fixed

- A run no longer fails as an agent error, with the subscriber claiming no further run until restarted, when the
  `files` knowledge store writes `knowledge/` while the run runs (an extraction, people's corrections and deletions, the
  sweep). The run's check of the files the agent changed skips that directory, and the agent may not edit it: the agents
  read knowledge through dt.

## [0.8.0] - 2026-11-06

### Added

- **Knowledge from the sessions** (`dt guide knowledge`, ADR 0031): what is said and found in a session — why, how
  often, who said so, what the AI found — kept item by item apart from the `.dtes` and `.dt` files, tied to the
  stickies it is about. An item has a title (one short line), a Markdown text (with images), labels (`when` AS-IS / TO-BE, `kind`,
  `origin` 発言 / 合意 / 調査 / 推測, an optional `perspective`), the stickies it is `about`, its sources with a short
  quote of each message, versions, and the items it conflicts with.
  - **Extraction in the session**: a third role of the AI, the extractor (`agent.extract`: `model`, `gateModel`,
    `timeout`, `effort`; no tools), turns the talk into items soon after it: after 30 seconds of quiet following a
    person's message, after each answer of the AI and at the end, at most once a minute. Three stages keep the stronger
    model for when there is something to extract: surely-nothing messages stop it without any model, then a light model
    (Haiku by default) decides whether there is a finding. New items and new sources apply at once; updates and
    conflicts are held until confirmed by the next extraction or by quiet, and dropped at the end. Each extraction's
    stages and costs are recorded. Off unless `knowledge.extraction.enabled`; the facilitator switches it for the
    session with the 💡 in the Live View's app bar.
  - **Two stores** (config section `knowledge`: `store`, `project`, `url`, `extraction`): `files` (the default), one
    Markdown file per item in the workspace's `knowledge/`, kept in git; and `cloudflare`, a Worker you deploy from
    the template shipped in the package (`dist/knowledge-worker/`: D1, R2 and Cloudflare Access; its README is the
    deploy and upgrade runbook), for projects where personal data may be spoken. dt sends the Access service token
    from `DOMAINTRAIL_KNOWLEDGE_CLIENT_ID` and `DOMAINTRAIL_KNOWLEDGE_CLIENT_SECRET`; `knowledge.url` and
    `knowledge.project` are security-relevant settings you approve. `dt check` reports an item file that does not
    read (K001) and an item about a sticky no storming has (K002, warning).
  - **In the Live View** (`docs/live-view.md`): a dot on each sticky with knowledge and a mark for a conflict; a
    sticky's items in its detail, newest first or by kind, each closed to its title and labels and opening to its text,
    its labels as the ナレッジ tab's filter chips (a press shows the tab filtered by it), quotes, other stickies, versions
    and images; the ナレッジ tab with search and filters; 直す, 画像を付ける and 消す; a conflict side by side with
    ホットスポットにする and 食い違いではない.
  - **Deleting**: an item is hidden from everyone at once, with 元に戻す for 10 seconds; the store's sweep then removes
    every version and image and puts the source messages on the project's redaction log, which every dt of the project
    follows to redact them in its own session database. With `files`, the item stays in git's history.
  - **`dt mcp`** (`dt guide mcp`): an MCP server over stdio for Claude Code, read-only: `knowledge_for_element` (a
    sticky, or a `.dt` element through the stickies that `ref` it), `knowledge_search` and `knowledge_get`.
  - **`dt publish`** (`dt guide publish`): each storming's published form (stickies, links and layout, with the commit
    and date of the drawing) to the `cloudflare` Worker, run by CI when `main` changes, the destination pinned with
    `DOMAINTRAIL_PUBLISH_URL` and `DOMAINTRAIL_PUBLISH_PROJECT`; `--prune` removes the stormings the workspace no
    longer has, `--out` writes the forms as files. The Worker serves a **read-only page** behind the same Access: the
    canvas of a published storming with the knowledge, the ナレッジ list, the items about stickies missing from the
    drawing, and correcting and deleting as in a session.
- **People edit the stickies in place** (ADR 0033, `docs/live-view.md`), without an AI run: one set of actions on the
  selected sticky, in its toolbar, its … / right-click menu, keys (Enter, F2, Esc, ⌘⇧C) and the ⌘K palette —
  チャットに追加, 編集, ナレッジを見る, ドメインモデルで見る, このタイムラインで見る, ホットスポットを付ける, 解決を書く / 解決を直す and
  リンクをコピー (a `#select=` link). 編集 changes a sticky's label and name (with every reference to it, all relations
  included) or a hotspot's question; 解決を書く writes a hotspot's resolution (emptying it reopens the hotspot); a new
  hotspot is written at once and named in the background by the light model. dt rewrites only the tokens concerned in
  the `.dtes`. Any participant may edit. Each edit is a person's revision: listed in AI の作業 and in the chat,
  revertible, and marked on the canvas. An edit made during a run is applied again if the run dropped it; when the run
  reworded the same text, people choose AI の文言のまま or 人の文言にする. The AI is given the people's edits and keeps
  their wording. The detail's back button and the browser's Back return from ドメインモデルで見る and このタイムラインで見る.
- **What a run changed, on the Event Storming canvas** (`docs/live-view.md`): after a run that changed the stormings,
  the stickies it added or changed get the rings 新 / 変 (a changed one with its former label struck through) and the
  removed ones a dashed ghost marked 削除, until the next such run or 印を消す. A bar counts them and leads to those out
  of view (ほかに n 件の変更 →); 図で見る on a run's changes (in the chat and in AI の作業) shows that run's marks. Marks
  are per viewer.
- **`.dtes`**: `readmodel R { from <event> }` (the events a read model is fed from), `event E { from <external> }` (an
  event that arrives from outside, without a command of ours), a hotspot `on` any sticky (not only events), a policy
  `by` an actor (a rule a person applies by hand), and a command `handledBy` an external system (see Changed).
- **`dt migrate dtes`** (`--dry-run`, or the files to migrate): rewrites `.dtes` files of 0.7.0 to the new relations,
  then lists what it could not rewrite and the errors `dt check` still reports (see Upgrading).
- **Rules for the Design Level** (`dt guide storming-rules`), errors with a fix in their hint: S023 (`actor` / `target`
  of 0.7.0), S024 (a command without its issuer, `handledBy` or `emits`), S025 (`by` on a command a policy issues),
  S026 (a relation written twice), S027 (an actor, external system, aggregate or read model no relation names), S028
  (an event both emitted and `from` an external system). S024, S027 and S008 are off for an element while an open
  hotspot is `on` it; `dt check` lists those elements, and the Live View draws the missing issuer or handler as a dashed
  note 誰が処理する？. S029 points at an event nothing produces.
- **Infos**: a third severity besides errors and warnings (S029), which changes no exit code; `info` in the JSON of
  `dt check --format json` with `summary.infos`, and Information in the language server.
- **`dt check` warns** about a `union` none of whose variants has a field (M026: write an `enum`) and a field or
  parameter named `…Id` / `…Ids` typed `String`, `UUID` or the ID type's base while the ID type or the aggregate exists
  (M027: type it with the ID type, or `references`).
- `dt guide` topics `dsl-quick` and `dtes-quick`: the syntax of `.dt` and of `.dtes` on one screen, each a checked
  example, also given to the AI when it works on those files.
- `dt guide` topic `knowledge` (with `mcp` and `publish`).

### Changed

- **The `.dtes` relations follow Event Storming's grammar** (ADR 0032; see Upgrading): a command holds its whole row,
  `by` (who issues it: an actor or an external system), `reads` (the read model the issuer looks at), `handledBy` (who
  handles it and produces its events: an aggregate or an external system, exactly one) and `emits`. `by` replaces
  `actor`, and `handledBy` replaces `target`. `by`, `handledBy` and `from` are keywords and no longer valid IDs. A
  syntax error suggests the keyword meant (`handledby` → `handledBy`). S003 and S006 hint at the relation meant (`by`
  an aggregate → `handledBy` it, `reads` an event → a read model `from` it, …).
- **`dt fmt` orders a body's clauses** (`ref`, `by`, `reads`, `handledBy`, `emits`, `on`, `issues`, `from`, `status`,
  `resolution`, `level`, each with its comments) and merges a relation written in several clauses into one list
  (`emits A` + `emits B` → `emits A, B`) unless a comment is on one of them.
- **The Design Level is drawn as the grammar reads** (`docs/live-view.md`), in both layouts: read model → issuer →
  command → handler → event → policy → command, the actor beside its command, one handler note where commands handled by
  the same element lead to one event. The lines have three looks — 流れ (a solid arrow), 時間 (a dashed arrow) and 問い
  (a hotspot's line, without a head). At Design Level, the time order is shown by the placement, with lines only for an
  exception's branch and `then`.
- **Selection and lines on the Event Storming canvas** (`docs/live-view.md`): selecting a sticky no longer dims
  the others. The copies of the same sticky are numbered 「k/n」, one out of view is pointed at by an arrow at the
  canvas's edge (pressing it moves there), and the detail steps through them (「同じ付箋 n 件 ‹ k/n ›」). Hovering or
  pressing a line shows its two ends (each in its kind's colour, with its label; pressing one moves there) and what the
  relation means in plain words, in place of the line's former tooltip. An open hotspot's undecided slot is joined to
  its command by a 問い line.
- **The AI** follows the DSL's idioms (a closed set of values is an `enum`; another aggregate is referred to by its ID
  type; each aggregate and entity has an ID type of its own), and never guesses a `.dtes` relation nobody gave: it
  asks with a hotspot on the element.
- **The Live View's left column** (`docs/live-view.md`): the tree with the detail under it, a splitter between them.
  The reader folds the tree (▾ in its head line, dragging the splitter to the top, or ↑ / ↓ on it), which shows what is
  selected while folded; never automatically, and kept like the other sizes. 問題 and 差分 show no detail. The detail
  no longer closes (its close button and rail are gone). The column widens to half the window (it stopped at 560px).
- The AI's texts on a run card (its answer, summaries, and a question asked without choices) are shown as Markdown,
  like the answerer's messages.
- The chat's notice of an update out of sight (「…」が更新されました, AI が回答しました) has a × that closes it without
  jumping.

### Removed

- The `.dtes` relations `actor` and `target` in a body: errors (S023), rewritten by `dt migrate dtes`.

### Fixed

- The detail's back button names a storming element by its label when labels are shown (it showed the ID).

### Upgrading

`.dtes` files of 0.7.0 with commands no longer check: migrate them, then decide what `dt check` asks. Commit first, so
that each step is a diff to review.

1. **Rewrite the relations:**

   ```sh
   dt migrate dtes --dry-run   # lists what would be rewritten and what is left
   dt migrate dtes             # rewrites in place; exits 1 if something could not be rewritten
   ```

   In every command it changes the keyword only, keeping comments and layout:

   ```dtes
   // before (0.7.0)
   command ConfirmOrder "注文を確定する" {
     actor Customer
     target Order
     emits OrderConfirmed
   }
   // after (0.8.0)
   command ConfirmOrder "注文を確定する" {
     by Customer
     handledBy Order
     emits OrderConfirmed
   }
   ```

   What it lists as not rewritten: `actor` / `target` in another element than a command (move the relation into the
   command it belongs to, or remove it), and a file that does not parse, usually because an element is named `by`,
   `handledBy` or `from` (rename it and its references, then run it again).
2. **Run `dt check` and decide what is left.** These are design decisions, not rewrites. Write what is known; **what
   nobody has decided is never guessed** — do not invent an actor, an aggregate or an event to silence an error: put an
   open hotspot on the element, asking it.
   - S024, a command without `handledBy` (the most common after the migration), without an issuer or without `emits`:

     ```dtes
     // before: S024
     command ConfirmOrder {
       by Customer
       emits OrderConfirmed
     }
     // after, when the handler is known
     command ConfirmOrder {
       by Customer
       handledBy Order
       emits OrderConfirmed
     }
     // after, when it is not (the hotspot the error's hint gives): S024 is off while it is open
     hotspot ConfirmOrderOpen "誰が処理する？" {
       on ConfirmOrder
     }
     ```

     A command a policy `issues` needs no `by`.
   - S025: remove `by` from a command a policy issues; a person who also issues it by hand is another command `by`
     that person (or the policy is `by` that person).
   - S026: remove the repeated relation. S027: name the element in the relation where it takes part, remove it, or put
     a hotspot on it. S028: an event that comes `from` an external system is not also emitted by a command (write
     `handledBy` the external system in that command, or make two events).
   - S003 / S006: follow the hint (`by` an aggregate → `handledBy`; `reads` an event → a `readmodel { from … }`).
   - S029 is an info: no change is needed. `dt check` exits 0 when only warnings and infos are left.
3. **Run `dt fmt`** once and commit it apart: it reorders the clauses and merges repeated relations.
4. **Readers of `dt check --format json`** accept the severity `info` and `summary.infos`.
5. **`.dt` models** may get the warnings M026 and M027:

   ```dt
   // before: M026, M027
   union Status { Draft {} Sent {} }
   customerId: String
   // after (as the warnings' hints say)
   enum Status { Draft Sent }
   references customer: CustomerId -> Customer
   ```

6. **Regenerate** with `dt generate ts`: the generated contract tests fail to load with another minor version.
7. **Config**: nothing to change. The sections `knowledge` and `agent.extract` are new; extraction of knowledge is off
   until `knowledge.extraction.enabled` is set (or the facilitator turns it on with 💡 for a session).

## [0.7.0] - 2026-11-04

### Added

- **Event Storming** (`.dtes`, `dt guide storming`, ADR 0024): stormings as text next to the `.dt` model — events,
  commands, policies, actors, external systems, aggregates, read models, hotspots, timelines and groups, with `ref`s to
  the model's events, aggregates and commands. `level design` keeps an event out of Big Picture; `stage … after …`,
  `exception` and `then` lay a storming out in time order, the stages left to right, one straight main flow and the
  exceptions below. Rules S001–S022 check the storming and its `ref`s (`dt guide storming-rules`). `dt check`, `dt fmt`
  and `dt lsp` (diagnostics, formatting, hover, outline, go to definition) take `.dtes` files, which the default
  `sources` now find; `dt generate ts` reads the `.dt` files only.
- **Modes: the Live View with the chat and an AI** (`dt guide session`, ADR 0030; the AI is Claude Code):
  - `dt open` — the Live View for you alone, signed in with a one-time link (`dt open link` prints another); every
    message goes to the AI. `dt open --host <address>` serves a read-only Live View, without the chat.
  - `dt collab` — a collaboration session: several people on the same Live View, a chat about the model's and the
    stormings' elements (`#` names elements, `@` people), replies, votes and reactions; the facilitator decides what
    changes. Identity `dev` (a name, on loopback), `access` (Cloudflare Access) or `link`: `dt collab --tunnel`
    starts a Cloudflare quick tunnel, people join with an invite link (`dt collab invite`) and the facilitator lets
    each one in.
  - `dt agent` — the AI on the running session, from another terminal or machine (`dt collab agent-link` pairs it);
    `dt open` and `dt collab` start one in process when `claude` is usable.
  - Each message to the AI is triaged: a question gets a read-only answer, a request becomes a run that edits the
    `.dt` / `.dtes` files, or a change proposal the facilitator approves. The AI is given the session so far and the
    view each message was sent from.
  - Every run leaves a revision of the workspace. The facilitator reverts one work item from its card (only its
    changes, keeping later ones), or restores an earlier state from the collab menu.
  - The **AI work** tab: what waits for an answer, runs, is queued and is done, what a running run is doing, and the
    changes of each work item in the model's words.
  - Config sections `open`, `collab`, `agent`, `classifier` (an optional Cloudflare classifier for the triage) and
    `templates` (`dt guide session-config`).
- **`/` commands in the chat**: `/es:start` and `/model:start` start an interview, one question at a time, with
  choices to pick (one sends at once, several are checked, "other" is always offered; everyone sees them, the starter
  answers), ending in a brief the facilitator confirms. For the storming in view, `/es:exceptions`, `/es:gaps`,
  `/es:levels` and `/es:names` list candidates (exceptions, missing events, events to move between levels, labels to
  rename) to check and apply in one run, and `/es:recap` sums up the session. `/guide` shows a map from the brief to
  the goal, what the files show at once, and the AI's advice with actions; its suggested commands get a star in the
  `/` list. Templates, built in and the team's, put the beginning of a message in the composer. Anyone runs the
  commands; the facilitator approves what changes files.
- **The journey file** (`domaintrail.journey.json`, `dt guide journey`, schema in `schema/journey.schema.json`): what
  the work in the workspace is for and how far it has come — one Event Storming journey per storming and named
  modeling journeys (patterns `Whole`, `FromStorming`, `OneContext`, `Review`), with their briefs, goals and marks.
  It is tracked by git and written by dt only. Rules J001 (the file reads against its schema, error), J002 and J003
  (a journey names a missing storming or context, warnings).
  - The session has one current journey: its chip in the app bar opens the journeys panel (brief, map, goal, done,
    archive, the other journeys); a participant's change is a request the facilitator approves.
  - The chat records what people do as small rows (goals, marks, journeys switched, requests and their decisions).
    Confirming a brief or completing a journey posts a note with the next step and its buttons.
  - The AI's answers, commands and runs get the current journey; runs keep within its scope and level, and ask
    before going beyond it.
- **The Live View's new layout** (`docs/live-view.md`): an app bar with the world switch (domain model / Event
  Storming, each remembering its view), the current journey and the problems; a left column with the navigator over the
  detail (the inspector) and a splitter between them; the chat as a column at the right; and one view bar over the
  canvas for every view (view switch, subject, level, filter, export). The Event Storming world has its own navigator
  (stormings, stages, timelines) and a detail for a storming's elements. A text size setting (four steps), and an
  empty view says how to start its world.
- **Printing and exporting** (`docs/live-view.md`): printing draws the current diagram alone, fitted to one page, with
  a heading line; the view bar's Export menu prints and saves PNG, a portable SVG (plain shapes and text, for browsers,
  Figma and Inkscape) and PDF, optionally with the heading and the legend. "Close up the gaps" lays every diagram out
  more compactly.
- **`dt export`** (`dt guide export`): `dt export svg` draws a Live View diagram as the same SVG without a browser
  (deterministic, for documentation built in CI); `dt export sources` writes the `.dt` and `.dtes` files and the
  config as one ZIP archive, also offered in the Live View's menu (Download sources (.zip)).
- **`dt session prune`**: lists (and with `--yes` removes) the state of workspaces that no longer exist, or with
  `--older-than <days>` that are unused.
- **`domaintrail.local.jsonc`**: a git-ignored override merged into the config; read paths outside the workspace for
  the AI (`agent.read.paths`) are taken from it only. Changes to security-relevant settings ask for approval at start
  (remembered in `~/.config/domaintrail/trust.json`; `--yes` without a terminal).
- **DSL**: the declaration keywords may name fields, parameters, terms, commands and discriminators, and any keyword
  may name an enum value or a union variant; value objects and unions may be recursive when each has a finite value
  (M012); value objects take field sets (`with`).
- **Generated TypeScript** (ADR 0028): `check<Aggregate>Common`, the aggregate's own invariants checked once; contract
  tests draw recursive types (`generate.ts.tests.maxRecursionDepth`, default 4, or per type); and
  `generate.ts.contexts.<Ctx>.module`, so that contexts generated into different packages import each other.
- `dt guide` topics: `storming`, `storming-refs`, `storming-views`, `storming-rules`, `storming-practice`,
  `modeling-practice`, `journey`, `export` and `session` (with `session-config`, `session-revisions`,
  `session-agent`). The AI is given the ways of working and may run `dt guide`.

### Changed

- **Generated TypeScript** (ADR 0028; see Upgrading):
  - A command takes its parameters as one object after the aggregate, typed `<Command><Aggregate>Params`
    (`cancel(order, { reason })`); decisions, requirement checks and contract-test inputs take it too.
  - An ID or domain primitive on `UUID` checks the form (RFC 9562): `make<Name>` returns
    `Result<Name, Invalid<Name>>` with the invariant `uuid`, and an invariant of its own cannot be named `uuid` (M002).
  - The slot of an aggregate's invariant declared without an expression takes `<Aggregate>Common`.
  - The contract tests import their support from `domaintrail/testing`, a subpath of the package, and check at load
    that it matches the domaintrail that generated them; fast-check is an optional peer dependency.
  - Generated checks read like the model (`A && !B` for a violated `A implies B`, the lambda names of the `.dt`,
    `'…'` strings), and the target of `references` is a `@see {@link …}`.
- **M025** (error): a context's description (`///`) is written once across its files. A second one was dropped
  silently, depending on the file names; now each later one is reported with the place of the kept one.
- **dt keeps its files outside the workspace** (`dt guide config`): the session, the server's address and the record
  of `dt generate ts` in `~/.local/state/domaintrail/<workspace>/` (`$XDG_STATE_HOME`, or `DOMAINTRAIL_STATE_DIR`),
  the layouts in `~/.cache/domaintrail/<workspace>/` (`$XDG_CACHE_HOME`); on Windows under `%LOCALAPPDATA%`. The
  first command that uses them moves an existing `.domaintrail/` there.
- The model in the Live View payload and in `dt show --format json` has a new shape: `{ contexts, elements }` lists
  in declaration order, each element a variant by `kind`, enum values as `{ name, label }`, binary operators by name
  (`eq`, `and`, …). The generated TypeScript does not change because of it.
- Node.js 22.13 or later is required (22.12 before).
- The Live View draws its diagrams with React Flow instead of tldraw, so they stay on screen behind any https origin:
  a drag always pans (`H`, the hand tool, is gone), Shift + drag draws a selection box, and tldraw's other shortcuts
  are gone; `+`, `-` and `Shift+0/1/2` stay.
- The Live View has the DomainTrail logo and one colour system for both themes: Event Storming notes in their
  conventional colours, the model's kinds by hue, shape and stereotype, and selection, changes and diagnostics as
  overlays that never recolour a node.
- Each canvas keeps its own legend toggle, hidden by default.
- Names show by their label by default; a missing or blank label falls back to the name.

### Removed

- `dt view`: use `dt open` (`--port`, `--host`, `--base` as before). It now fails, naming the replacement.
- The `view` section of `domaintrail.jsonc`: it is `open`. A config with `view` is refused when loaded, saying where
  each key went.
- `tests/_testing.ts` in the generated contract tests (replaced by `domaintrail/testing`); one written earlier is
  removed by `dt generate ts`.

### Fixed

- A reload of the Live View comes back to the world, storming and view shown before, and draws its first frame where
  the layout settles (the columns, the app bar and the view bar no longer move after it).
- The language server reads the sources in the order `dt check` does (by code point).
- The Live View's source highlights a keyword after `.` as a name.
- Generation refuses a symbolic link on every directory it writes to.
- Internal: the code is split into contexts, capabilities, the platform, the shared kernel and apps, with boundaries
  checked by tests (ADR 0025, ADR 0027); contributors see `CONTRIBUTING.md`.

### Upgrading

Upgrade Node.js first if needed (22.13 or later), then the config, then the model, then generate and fix the code.

1. **`dt view` → `dt open`.** Replace it in scripts and docs; its options are the same:

   ```sh
   dt view --port 8080 --base main   # before (0.6.0)
   dt open --port 8080 --base main   # after (0.7.0)
   ```

   In `domaintrail.jsonc`, rename the section `view` to `open` (dt refuses the old one until you do):

   ```jsonc
   "view": { "port": 8080 }   // before
   "open": { "port": 8080 }   // after
   ```

   If the config sets `sources` and you add stormings, list a `.dtes` glob too (`"**/*.dtes"`); the default finds both.
2. **`.domaintrail/` moves out of the workspace.** Run `dt open` or `dt generate ts` once: it prints
   `Moved .domaintrail/ to ~/.local/state/domaintrail/<workspace>/` and deletes the emptied directory. Stop any
   `dt view` of the older version first. The record of `dt generate ts` is not moved: after the next run, delete by hand
   the generated files of earlier runs that it no longer writes (a moved output directory, a removed context). The
   `.domaintrail` entry in `.gitignore` may then be removed. In CI or containers, set `DOMAINTRAIL_STATE_DIR` to a
   writable directory if the home directory is not.
3. **M025.** Where a context split across files has `///` above `context X` in more than one file, merge them into
   one (keep it in `context.dt`, with the context-wide types) and delete the others:

   ```dt
   // before: sales/order.dt and sales/customer.dt both had
   /// Orders and customers.
   context Sales { ... }
   // after: only sales/context.dt has the ///; the other files write `context Sales { ... }` without it
   ```

   Run `dt check` until it exits 0 (M011 also reports an element whose name clashes with a new generated name, such as
   `<Command><Aggregate>Params`).
4. **Regenerate** with `dt generate ts`, then type-check and fix the code:
   - **Command parameters are one object.** Callers and implementations name each parameter:

     ```ts
     // before (0.6.0)
     orderCommands.cancel(order, reason);
     orderCommands.place(id, customer);
     cancel: decide<Sales.CancelOrderDecision>(Sales.OrderShape, { Draft: (order, reason) => … }),
     // after (0.7.0)
     orderCommands.cancel(order, { reason });
     orderCommands.place({ id, customer });
     cancel: decide<Sales.CancelOrderDecision>(Sales.OrderShape, { Draft: (order, { reason }) => … }),
     ```

     The same holds for hand-written requirement checks and the examples given to contract tests
     (`[order, { reason }]`).
   - **IDs and primitives on `UUID` return a `Result`.** Handle it; a value that is a UUID by construction may be
     unwrapped, a failure being a bug. Fixtures and tests must use UUIDs:

     ```ts
     // before (0.6.0)
     const id = Sales.makeOrderId(crypto.randomUUID());
     // after (0.7.0)
     const made = Sales.makeOrderId(crypto.randomUUID());
     if (!made.ok) throw new Error(`not a UUID: ${made.error.value}`);
     const id = made.value;
     ```

     Rename an invariant of your own named `uuid` on such a type (M002).
   - **Invariants without an expression on an aggregate**: type their implementation (the `…DeclaredChecks` slot)
     with `<Aggregate>Common` instead of a state's type.
   - **Contract tests**: import `cases`, `suite`, `Suite` and `TestCase` from `domaintrail/testing` (no longer from
     the generated `tests/_testing.ts` or `tests/index.ts`); keep `domaintrail` and `fast-check` as dev dependencies.
     After every later upgrade of domaintrail, run `dt generate ts` again: the generated tests fail to load with
     another minor version.
5. **Readers of the model's JSON** (`dt show --format json`, or the Live View's payload) read the new shape:
   `contexts` and `elements` are lists (find an element by `name` and `context`, not by key), elements are told apart
   by `kind`, and an enum value is `{ name, label }`.

## [0.6.0] - 2026-10-28

### Added

- **Comparing the Live View with a git revision** (`docs/live-view.md`): the 比較対象 menu in the header, or the heading
  of the changes pane, picks what additions, changes and removals are shown against — the previous save (the default)
  or a git revision: a branch, a tag, one of the latest commits or any revision typed in. `dt view --base <ref>` starts
  with one. The diagrams mark the fields of their nodes, and the inspector marks the rows of its 構造, 状態遷移 and 振る舞い
  tabs (added, changed, removed struck through, with the former value of a changed one).
- **Getting started** in English and Japanese (`docs/getting-started.md`, `docs/getting-started.ja.md`), with the
  README reorganized around it.
- The changelogs are in the package (`node_modules/domaintrail/CHANGELOG.md`, `CHANGELOG.ja.md`), and `dt guide` tells
  agents to follow their Upgrading steps after an upgrade.

## [0.5.0] - 2026-10-24

### Added

- **Policies** (`dt guide reactions`, ADR 0022): `policy P when Event -> Aggregate.command` — when the event happens,
  the command of the policy's own context is eventually run. M023 checks the event, the aggregate and the command, and
  warns about the same reaction twice. Each policy generates the type of its handler, from the event to the command's
  input (`<Command><Aggregate>Input`). With `generate.ts.policies: "required"` (default `"optional"`, also per context
  in `generate.ts.contexts`), `<Context>PolicyHandlers` is generated and the contract tests take it and check that every
  event resolves to an input the command accepts. The context map counts a policy as an event dependency.
- **Verified types** (`dt guide verified`, ADR 0023): `verified X of T for C? errors E` — the evidence of a check made
  outside the aggregate (an email address nobody else uses). Only its async factory, `Make<Name>`, written by you, makes
  it; commands take it as a parameter. M024 keeps verified types to command parameters.
- **Payload names** (ADR 0021): M022 warns when an event or error field likely takes its value from a differently
  named source (a parameter, one of its fields, or a field of the aggregate before / after the command).
- **Zed extension** (`editors/zed`) and a **tree-sitter grammar** (`tree-sitter-domaintrail`): highlighting, outline and
  `dt lsp` in Zed; the grammar for other tree-sitter editors (`dt guide editors`).
- **Linting against casts** (`dt guide lint`): how to make every domain type without `as`, and how to enable
  `no-unsafe-type-assertion` with oxlint or typescript-eslint. `dt generate ts` prints a hint (`hints` in
  `--format json`) when no oxlint or ESLint config mentions the rule; `"lintHint": false` turns it off. The JSDoc of
  IDs, domain primitives and verified types names the way to make them.
- `parseDecimal(text)` in the generated runtime: the one place that makes a `Decimal`.
- `dt guide policies`: how to write rules that depend on a changeable policy.
- `examples/shop` is a complete project: every aggregate implemented, an application layer (use cases, repositories, an
  event store, policies, a verified type's factory), tests and a demo, described in its README.
- Language server: commands can be renamed.

### Changed

- Every command that collects the workspace's files (`check`, `generate`, `view`, `fmt`, `show`, `lsp`) skips what the
  `.gitignore` files (of the root, its subdirectories and its parents up to the repository's top) and
  `.git/info/exclude` ignore. `"respectGitignore": false` turns it off; files named on the command line are never
  skipped.
- When the language server finds no config file, the first `.dt` file opened below a config makes that config the
  workspace.

### Fixed

- A domain primitive over `Int` or `Decimal` can be compared with the numbers `count()` and `length()` compute.

### Upgrading

1. If `.dt` files of your model are in a directory that `.gitignore` ignores, they are no longer part of the
   workspace. Move them, or set `"respectGitignore": false` in `domaintrail.jsonc`. Run `dt check` and compare the
   file count with before.
2. M011: `parseDecimal` is now a runtime name. Rename an element of your model with that name.
3. Run `dt generate ts`. If it prints the lint hint, follow `dt guide lint` (or set `"lintHint": false`), and replace
   casts to domain types in your code with `make<Name>` / `parseDecimal`.
4. New warnings may appear: M022 (rename the event or error field after its source, or the source after the field).
   Warnings do not fail `dt check`.

## [0.4.0] - 2026-10-24

### Added

- **`requires`** on commands (`dt guide requires`, ADR 0017): `requires name { expr } else Error` — the command is
  accepted only if the expression holds, otherwise it returns the error (M019).
- **`changes`** on commands (`dt guide changes`, ADR 0019): the fields a command may change (M021).
- **`emits` with multiplicities and `when`** (`dt guide events`, ADR 0018): `X?`, `X[0..*]`, `X[1..*]`, `X[n..m]`, and
  `X when Draft ->` / `X when -> Completed` for events of some outcomes only.
- **`unique` and `contains`** in expressions, and invariants without an expression, stated in words only (M018; ADR
  0016).
- **Decisions and `decide`** (`dt guide decide`): each command is implemented as a `<Command><Aggregate>Decision` — per
  source state, the outcome's `set` and `events` — and `decide(<Aggregate>Shape, decision)` from the runtime makes the
  aggregate. The compiler names a missing event, an extra event, and a field the command may not set.
- **Generated checks and constructors** (ADR 0020): `check<Name>` / `check<Command><Aggregate>Requires` from the
  invariant and requirement expressions, and `make<Name>` for every ID and domain primitive.
- **Generated contract tests** (`dt guide tests`): with `generate.ts.tests` (`runner`: `bun`, `vitest`, `jest` or
  `node`; `out`), `dt generate ts` writes fast-check suites per context that check the constructors, the requirements,
  the invariants after each command, the events and purity. They need `fast-check` in your project.
- **`dt fmt`**: one canonical layout for `.dt` files, keeping every comment (`--check` for CI); also LSP formatting.
- **`dt show <name>`**: one element, state, command or context resolved, with who uses it (`--format json`).
- **`dt lsp`**: a language server with the diagnostics of `dt check`, definition, references, hover, outline,
  completion and rename.
- **Hints** on diagnostics (did you mean …, and what to change), and `--format json` for `check` and `generate ts`
  (schema in `schema/diagnostics.schema.json`).
- `@see <file>:<line>` on every generated declaration, pointing back to the DSL.
- Runtime helpers `outcome(value)` (`{ to, aggregate, events }`) and `eventList(events)` for code that handles any
  command.
- M020 (warning): a `create command` without a parameter of the aggregate's ID type.

### Changed

- **`emits X` means exactly one `X`** when the command succeeds (it meant "may emit"), and nothing on an error.
- **Command results are keyed by outcome**: `{ Confirmed: { aggregate, events: { OrderConfirmed } } }` instead of the
  tuple `[aggregate, events[]]`; events are keyed by name and have no order. A command without events has `NoEvents`.
- Commands are pure: IDs and times come in as parameters (factories take their ID).
- `ok` infers its type from the contract only, so an extra event in the literal is reported.
- Without `changes`, a command changes no common field.
- Generated modules export values (`<Aggregate>Shape`): import them as values, not with `import type`.
- `dt guide` prints a quick reference and the list of topics; `dt guide <topic>` one section, `dt guide <rule>` one
  rule, `dt guide --all` the whole guide.
- `[0..1]` is the same as `?` and `[1..1]` the same as no multiplicity.
- The Live View shows the multiplicity and `when` of each event, `requires` and `changes`, and hints in the problems
  pane.

### Removed

- `byState` and the `<Command><Aggregate>ByState` types (0.3.0): every command is implemented with `decide`.

### Upgrading

Change the model first, then generate, then the code. The full rules are in `dt guide events`, `dt guide changes` and
`dt guide decide`.

1. **Events.** `emits X` is now exactly one `X` on every success. For each `emits` entry, decide when the event
   happens and write it so:

   ```dt
   // before (0.3.0): "may emit"
   command changeNote(note: String?)
     Draft -> Draft, Confirmed -> Confirmed
     emits NoteChanged
   command cancel(reason: CancelReason)
     Draft | Confirmed -> Cancelled
     emits OrderCancelled, RefundRequested
   // after (0.4.0)
   command changeNote(note: String?)
     Draft -> Draft, Confirmed -> Confirmed
     changes note
     emits NoteChanged?                    // at most one; X[0..*] for any number
   command cancel(reason: CancelReason)
     Draft | Confirmed -> Cancelled
     emits OrderCancelled,
           RefundRequested when Confirmed -> // only from Confirmed
   ```

2. **Factories take their ID, commands take the time.** Add a parameter of the aggregate's ID type to each
   `create command` (M020 warns until you do), and a `Timestamp` parameter where the implementation read the clock:

   ```dt
   create command place(customer: CustomerId) -> Draft            // before
   create command place(id: OrderId, customer: CustomerId) -> Draft // after
   ```

   Callers make the ID (`make<Name>(crypto.randomUUID())`) and pass it in.
3. **`changes`.** Add `changes f1, f2` to every command that changes a field common to its source and target states
   (or any field of an aggregate without states). Without it, the generated decision does not let the command set the
   field.
4. **Optionally `requires`.** A check that returns an error before anything changes can become
   `requires name { expr } else Error`; the generated `check<Command><Aggregate>Requires` and the contract tests then
   check it.
5. **Reserved names (M011).** `decide`, `Decide`, `Shape`, `NoChanges`, `outcome`, `eventList`, `NoEvents`, `Outcome`,
   `EventOf`, `sameOptional`, `sameList` and `distinct` are runtime names, and `<Command><Aggregate>Decision`,
   `<Aggregate>Shape` are generated: rename elements whose names clash. Run `dt check` until it exits 0.
6. **Regenerate and rewrite every command with `decide`.** Return the outcome's `set` (the fields in `changes` and the
   target state's new fields; a factory sets every field, optional ones as `undefined`) and its `events`, keyed by the
   target state (by the aggregate's name without states). One handler per source state, also with one source; a
   factory is a single function:

   ```ts
   // before (0.3.0)
   import { byState, ok, type Sales } from '../generated/domain/index.js';
   export const orderCommands: Sales.OrderCommands = {
       place: (customer) => {
           const order: Sales.DraftOrder = { state: 'Draft', id: crypto.randomUUID() as Sales.OrderId, items: [], customer };
           return ok([order, [{ type: 'OrderPlaced', orderId: order.id }]] as const);
       },
       confirm: (order, at) =>
           ok([{ ...order, state: 'Confirmed', confirmedAt: at }, [{ type: 'OrderConfirmed', orderId: order.id, confirmedAt: at }]] as const),
       changeNote: byState<Sales.ChangeNoteOrderByState>({
           Draft: (order, note) => ok([{ ...order, note }, []] as const),
           Confirmed: (order, note) => ok([{ ...order, note }, []] as const),
       }),
   };

   // after (0.4.0)
   import { Sales, decide, ok } from '../generated/domain/index.js';
   export const orderCommands: Sales.OrderCommands = {
       place: decide<Sales.PlaceOrderDecision>(Sales.OrderShape, (id, customer) =>
           ok({ Draft: { set: { id, items: [], customer, note: undefined }, events: { OrderPlaced: { type: 'OrderPlaced', orderId: id } } } }),
       ),
       confirm: decide<Sales.ConfirmOrderDecision>(Sales.OrderShape, {
           Draft: (order, at) =>
               ok({ Confirmed: { set: { confirmedAt: at }, events: { OrderConfirmed: { type: 'OrderConfirmed', orderId: order.id, confirmedAt: at } } } }),
       }),
       changeNote: decide<Sales.ChangeNoteOrderDecision>(Sales.OrderShape, {
           Draft: (order, note) => ok({ Draft: { set: { note }, events: {} } }), // with `emits NoteChanged?`, give it when the note changes
           Confirmed: (order, note) => ok({ Confirmed: { set: { note }, events: {} } }),
       }),
   };
   ```

7. **Callers** read the keyed result: `result.value.Confirmed.aggregate` / `.events.OrderConfirmed`, or, in code that
   handles any command, `outcome(result.value)` → `{ to, aggregate, events }` and `eventList(events)`.
8. Type-check (`tsc --noEmit`). When the contract and the implementation disagree — an event that cannot always be
   emitted, a field that must change — change the DSL (`X?`, `changes`), not the implementation.
9. Optionally enable the contract tests (`generate.ts.tests`, `dt guide tests`) and run `dt fmt` once.

## [0.3.0] - 2026-10-19

### Added

- Handlers per source state: a command whose targets depend on its source state also gets
  `<Command><Aggregate>ByState`, implemented with `byState({...})` from the runtime (ADR 0015).
- The State View draws one edge per transition, and the inspector shows a row per transition.

### Changed

- **Commands list their transitions** instead of `from … to …` (ADR 0014): `Draft -> Confirmed`,
  `Draft | Confirmed -> Cancelled`, `Draft -> Draft, Confirmed -> Confirmed`; a factory has one transition without
  sources, `-> Draft`. A state is the source of one transition per command (M006). `from` and `to` are no longer
  keywords.
- The generated contract of a command whose targets depend on its source state is generic over the input state, so a
  `Draft` gives a `Draft` and a `Confirmed` a `Confirmed`.

### Fixed

- The `bin` paths of the package are written so that `npm publish` does not warn about them.

### Upgrading

1. Rewrite each command's `from … to …` as transitions:

   ```dt
   // before (0.2.0)
   create command place(customer: CustomerId) to Draft
   command confirm(at: Timestamp) from Draft to Confirmed emits OrderConfirmed
   command changeNote(note: String?) from Draft | Confirmed to Draft | Confirmed
   // after (0.3.0)
   create command place(customer: CustomerId) -> Draft
   command confirm(at: Timestamp) Draft -> Confirmed emits OrderConfirmed
   command changeNote(note: String?) Draft -> Draft, Confirmed -> Confirmed // say which source goes where
   ```

   `from A | B to C | D` becomes `A | B -> C | D` when every source may end in every target; prefer the precise
   transitions.
2. Run `dt check`, then `dt generate ts`. A command whose targets depend on its source state has a generic contract:
   implement it with `byState<Ctx.<Command><Aggregate>ByState>({ Draft: (…) => …, Confirmed: (…) => … })` instead of
   a type assertion.

## [0.2.0] - 2026-10-18

### Added

- **Field sets** (`dt guide field-sets`, ADR 0013): `fields Name { ... }` declares plain fields that aggregates,
  entities and events take on with `with A, B` (M016). Shared contexts may hold them. They generate an interface that
  the elements extend.
- Generated unions per context: `DomainEvent` (every event), `Aggregate` (every aggregate) and `<Aggregate>Event` (the
  events an aggregate's commands emit).
- M017 (warning): an event emitted by an aggregate's command has no field of that aggregate's ID type.
- The guide explains domain vs technical fields, and attaching technical metadata with envelopes.
- Live View: a filter bar in the catalog (text, kinds, contexts); field sets in the explorer, catalog, inspector and
  structure diagram.

### Changed

- Live View: catalog cards put the badges above the heading and the label over the name; the catalog's section links
  are gone (the filter finds a section).

### Upgrading

1. M011: `DomainEvent`, `Aggregate` and `<Aggregate>Event` are generated names now. Rename an element of a context
   whose name clashes with them, then run `dt check`.
2. `fields` and `with` are keywords; they are still allowed as field and parameter names.
3. Address the new M017 warnings by adding the aggregate's ID to its events (`orderId: OrderId`).

## [0.1.0] - 2026-10-18

The first published version.

### Added

- The DomainTrail DSL: bounded contexts, aggregates with states, entities, value objects, IDs, domain primitives,
  enums, unions, commands (`from … to …`), events (`persistent`), errors, shared contexts, labels and descriptions,
  and invariant expressions; rules M001–M015 and L001–L003.
- The `dt` CLI (also installed as `domaintrail`), on Node.js 22.12 or later: `dt check`, `dt generate ts` (TypeScript
  types and command contracts, one output directory per context with `generate.ts.contexts`), `dt view` and
  `dt guide`.
- `domaintrail.jsonc` (`sources`, `generate.ts`, `view`) with its JSON Schema in `schema/domaintrail.schema.json`.
- The Live View (`dt view`): the context map, the structure diagram (three levels), the catalog, the state diagram,
  the inspector with the source, problems and changes, updated on every save; in Japanese or English, light or dark.

[Unreleased]: https://github.com/hisamekms/domaintrail/compare/v0.24.0...HEAD
[0.24.0]: https://github.com/hisamekms/domaintrail/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/hisamekms/domaintrail/compare/v0.22.0...v0.23.0
[0.22.0]: https://github.com/hisamekms/domaintrail/compare/v0.21.0...v0.22.0
[0.21.0]: https://github.com/hisamekms/domaintrail/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/hisamekms/domaintrail/compare/v0.19.0...v0.20.0
[0.19.0]: https://github.com/hisamekms/domaintrail/compare/v0.18.0...v0.19.0
[0.18.0]: https://github.com/hisamekms/domaintrail/compare/v0.17.1...v0.18.0
[0.17.1]: https://github.com/hisamekms/domaintrail/compare/v0.17.0...v0.17.1
[0.17.0]: https://github.com/hisamekms/domaintrail/compare/v0.16.0...v0.17.0
[0.16.0]: https://github.com/hisamekms/domaintrail/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/hisamekms/domaintrail/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/hisamekms/domaintrail/compare/v0.13.1...v0.14.0
[0.13.1]: https://github.com/hisamekms/domaintrail/compare/v0.13.0...v0.13.1
[0.13.0]: https://github.com/hisamekms/domaintrail/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/hisamekms/domaintrail/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/hisamekms/domaintrail/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/hisamekms/domaintrail/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/hisamekms/domaintrail/compare/v0.8.1...v0.9.0
[0.8.1]: https://github.com/hisamekms/domaintrail/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/hisamekms/domaintrail/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/hisamekms/domaintrail/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/hisamekms/domaintrail/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/hisamekms/domaintrail/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/hisamekms/domaintrail/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/hisamekms/domaintrail/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/hisamekms/domaintrail/compare/b9f56885cde82f404bbf6b558f43b8ecb6254dfe...v0.2.0
[0.1.0]: https://github.com/hisamekms/domaintrail/tree/b9f56885cde82f404bbf6b558f43b8ecb6254dfe
