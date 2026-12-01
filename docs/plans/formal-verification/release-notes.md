---
status: draft
---

# Release notes in progress (formal verification and language revision)

The repository's changelogs list released versions only. Each change of this work that users see records its entry
here; at release, the entries become the version's CHANGELOG.md and CHANGELOG.ja.md sections.

## Added

- `dt check` counts the reaction commands assumed to be policy-only. JSON and `dt show <topic>` include the
  delivering policies and the affected paths. The developer section of `dt ask` includes one line per
  assumption. Base summaries highlight changed assumptions.

- `dt ask` asks up to one business question per order in a topic, using its initiating and emitting commands.
  Follow-up steps and alternate direct steps appear separately, and partially answered orders summarize the
  decisions already made. With `--base`, new and existing affected topics share one numbered list.
  The developer section lists distinct missing facts and counts persistent open items outside the change.
  `dt ask --json` includes each question's text and covered item IDs. Use `--lang ja` for Japanese prompts.
- `dt show <topic>` displays findings, decisions, evidence and missing facts for one topic. See `dt guide decisions`
  for the check, ask and show workflow and JSON output.

- Opt-in generated domain purity lint (ADR 0047): set `generate.ts.domain`, run `dt generate ts`, then extend
  `<generate.ts.out>/oxlint.domain.json` from the project's oxlint config. It checks the selected files for effectful
  imports, clock/randomness/I/O globals and unsafe type assertions.

- Model-based aggregate tests use generated specs and an adapter to exercise implementations. The `sequences` property
  runs reachable command sequences; `rejections` injects an invalid command into a generated prefix. Both properties
  shrink variable-length command descriptors, report the property seed and replay path in `ModelBasedError.mbt`, and
  accept `{ property, seed, path }` to replay a failure. `weights` controls command selection and weight `0` disables
  a command. `endOnFailure: true` skips shrinking for kill-only checks and reports the first failing case. Run details
  report successful transition steps and how often availability or requirements rejected candidates.
- Coverage in `ModelBasedReport` distinguishes `verified`, `failed`, `unverified`, and `unreachable` transitions,
  outcomes, and stable check IDs. Requires checks count held and enforced evidence; outcome checks count evaluation for
  the observed branch, choices count when evaluated for a declared outcome, and invariants count on resulting
  aggregates. Reachability starts at create outcome targets. `formatCoverage(report)` formats a status/kind/ID/source
  table, and `coverage: { file }` writes JSON. A failing run attaches coverage to `ModelBasedError.mbt` and adds a
  coverage-file write failure as a note; a successful run's file write failure is a plain error naming the file.
- The shop Order model adapter is a worked application-level example: it calls the real use cases, in-memory
  repositories, and event store, then observes repository snapshots and newly published events. The harness can only
  detect stray changes to IDs it knows; the generated validator does not currently verify the `command` and `state`
  fields of a `CommandUnavailable` result. See `dt guide model-based`.

- `dt migrate domain [files...] [--dry-run]` rewrites `.dt` files to the new syntax: `and` → `&&`, `or` → `||`,
  `not x` → `!x`, and `p implies q` → `!(p) || q`, with parentheses only where the meaning needs them. Comments and
  layout stay, and a second run changes nothing. It also rewrites `count(xs)` and `length(s)` to `.length`,
  `all`/`any` to `.every`/`.some`, `contains(xs, x)` to `xs.includes(x)`, `unique(xs, …)` to `xs.unique(…)`, and
  `matches(t, "r")` to `t.matches("r")`, and `exists(x)` / `!exists(x)` to `x != null` / `x == null`.
- `dt migrate domain` also completes `changes`: it adds each field an outcome makes exist and does not list, as
  `f = f` when the command has a parameter of that name and as `f` (value left open) otherwise, and prints each
  outcome it completed. Review the bare entries: write `f = …` where the model decides the value.
- `dt migrate domain` also rewrites each comparison of owned entities to the `id` it compared, so that a model keeps
  its meaning: `a == b` → `a.id == b.id` (and `!=`), `xs.unique()` → `xs.unique(x => x.id)`, an entity key of
  `xs.unique(x => key)` → `key.id`, and `xs.includes(e)` → `xs.some(x => x.id == e.id)`. Value objects, unions and
  IDs are left as they are. A comparison it cannot rewrite is listed as "not rewritten", to rewrite by hand.
- `"language"` in `domaintrail.jsonc`: the DomainTrail language version of the workspace's model (absent: 0).
  `dt migrate domain` runs each step that changes what a model means once, for the versions newer than the recorded
  one, then records the version reached (not with `--dry-run`, with files given, or while a file does not parse).
  Version 1 is the entity comparison rewrite above. `dt init` writes the current version, so a new model has no step
  to run.

- Generated postcondition checks (ADR 0043): `check<Command>Ensures(aggregate?, params?, value)` returns the first
  postcondition a command's success value violates, as a `Postcondition` (`id`, `outcome`, `kind`, `field`, `source`),
  or `undefined`. Per outcome it checks each `changes x = e`, then the frame — a field the outcome does not list in
  `changes` is the input's (`kind: 'unchanged'`), an optional field it makes exist without listing it is absent, and the kind is the input's —
  then each `&&`-conjunct of `ensures`. Values compare as `==` does (Decimals by value, lists element by element,
  value objects, owned entities and unions by their fields, dates and times by their canonical text). A command
  without a generated postcondition check has no postcondition work in its bound constructor. The command and decision
  types document each `ensures` with an `@ensures` line. The generated `decide<Command><Aggregate>` constructor
  always supplies `check<Command>Ensures` whenever the check emitter generates it; callers cannot disable it. A
  violated postcondition throws `DomainTrail postcondition violated: <id>: <source>`, with the `Postcondition` as
  `cause`. It is a bug of the decision, not a domain error. The runtime also exports `SuccessOf<Command>`, the success
  value of a command.
- The Semantic IR gives `before` and `after` a `frame` symbol (they have no IR type).

- `dt check`, `dt ask` and `dt show` surface unresolved equal-value, commit-time, skipped-effect,
  repeated-effect and lost-reaction obligations. Topic detail shows the clause that discharges an obligation
  and related clauses that leave it open. The check counts open and answered items once each. Reported lines
  include obligations no model clause can resolve and stated answers whose terms are still unknown.

- Generated scenario descriptors identify individual clauses and expose `when` predicates for
  forbidden actions and `while` predicates for allowed actions. `ruleScenarioSummary(suite)` reports
  credited cases and guarded checks of complete bindings at paired commits, along with net-effect
  comparisons, unsupported reasons, technical refusals, model gaps, and policies refused by a rule. The generated runner reports
  unsupported cases with their reasons and fails clauses with no exercise.
- Repeated-effect scenarios witness two policies reaching the same target from distinct origins.
  An adapter can supply `netEffect` for comparisons with a fresh post-drain baseline and
  `equalValueInput` for a value-equal attempt. An unavailable comparison leaves the scenario's
  other checks credited.

- Declare a cross-aggregate `rule` over instances that share a root. `never` can forbid coexistence, entry into
  a state, or a field value changing. `settled` states what must hold when pending work for that family is done.
  M041–M044 check the binding, expression, detectable vacuity, and settled scope. `dt show <Rule>`,
  `dt check --explain`, and the Live View show the rule's generated reading beside its label.

- Generate a pure `holds<Rule>` predicate and a `<Rule>RuleDescriptor` with binding, observation points,
  matched question items, static regions, positive controls and the scenario adapter contract. Descriptor data
  is generated in a companion `<Context>.rules.ts` file. The relevant command decisions show the rule reading
  as stated, not tested. The guide and the change loop in
  `dt guide` and `dt init` explain how to record and implement agreed answers and report items still open.

- Declare static correlation with `references order: OrderId -> Order unique` and an event role such as
  `references orderId: OrderId -> Order from emitter`. A policy can bind automatically through one declared
  to-one route, select a route with `by order = orderId`, declare fan-out with `by order all`, or pin
  application selection with `by application`. A factory binding requires a parameter assignment to the reference
  in each creation outcome. `dt check` reports M038–M040, and `dt show` and the Live View model expose the
  resolved binding. For an unpinned policy with an application-selected target, `dt show` and the editor give
  routing guidance.
- Generated TypeScript decisions check `from emitter` against each actual emitted payload, using the created
  record for factories and the pre-commit record for other commands. Handler JSDoc describes the resolved binding.
  `Postcondition.kind` gains `'events'` for emitted-payload violations.
  A `by ref all` handler returns one input per matching target. Required policy contract tests take
  `<Context>Correlations` lookups for existing targets, check to-one membership and fan-out completeness, and
  report multiple matches on a to-one route. Factory tests check the handler's event-to-parameter mapping, and
  the generated decision enforces the parameter assignment on the created record.

- State conditional acceptance with `allow p.command while G`, alone or followed by `settled` in the same rule.
  Rule readings show both clauses and M045 checks the allowed forms and guards. Mark a policy-only command with
  `reaction command` or `reaction create command`. M048 checks that a policy targets it. The resolved model
  exposes each rule's clauses and each command's reaction marker.

- M046 reports provable conflicts between `allow` and `never` and guards that cannot hold in a command's source
  state or kind. M047 warns when overlap is uncertain or when no reachable policy outcome can satisfy the paired
  `settled` clause. S035 reports a storming actor or external system starting a linked reaction command. S036
  suggests the marker when the storming references with a known issuer show a policy-targeted command issued only by policies.
- Generated TypeScript exposes `RuleRefused`, a per-context `commandRuleRefusals` catalog, and a typed `ruleRefused`
  constructor for refusals caused by `never` clauses. These are available at every rule level. Applications must
  return the generated reason for these refusals with the offending command and root binding key. Command decision signatures stay
  the same. The shop uses these reasons when it blocks cancellation or payment.
- Generated contexts list marked commands in `reactionCommands`. Their decisions and bound constructors name
  the delivering policies in JSDoc.

## Changed

- Decision analysis keeps the full policy path and excludes direct starts for commands marked `reaction`.
  Direct alternatives remain open when the model has no answer for them. The developer section of `dt ask`
  lists those alternatives and traces that stop at a reaction command. Requester questions use an actor's label
  when the storming references identify one actor for the command.

- `dt check` includes compact decision counts alongside diagnostics. With `--base <ref>` it reviews the resolved
  Git base and working models. `dt check --base <ref> --json` and `dt show <topic> --base <ref>` group binding and
  decision changes by topic and use IDs to refer to shared evidence. Coverage includes unchanged rules that gain
  or lose answers, matching rules with zero static credit, and edited rules without a matching finding.
- Set a context's `rules.contexts` entry to `{ "level": "tests", "open": "fail" }` to make its in-scope open
  decisions fail the check. The default is `"report"`. With `--base`, persistent open items outside the change are counted separately.

- Configure rule levels with `rules.default` and `rules.contexts.<Context>`. `questions` is the default. `off`
  suppresses topics whose target and emitter contexts are all off while keeping static rule checks. `tests`
  adds generated rule scenarios. Keep `generate.ts.tests` for test output and runner settings.

- Register the generated `scenarios(adapter)` suite to witness rule commits,
  refused attempts, family quiescence, seeded unrelated-family controls and unchanged snapshots after duplicate
  delivery. Passing serial cases covers the tested orderings and delivery schedules. Stale reads require the
  separately reported overlapping schedule. An adapter can explicitly report unsupported scope or overlapping
  reads. The suite fails a clause that never gets exercised. Shop uses a per-family lock and rechecks the guard
  before saving to keep concurrent cancellation and payment mutually exclusive.
  See `dt guide rule-scenarios` and the Shop example.

- Generated scenarios require a second-command refusal only when the descriptor credits that decision.
  Zero-credit cases report `admission not asserted (no rule answers it)` and still check the rule and positive
  controls. A delivered reaction normally requires a commit. An observed refusal or an explicit no-op with a
  target ID can witness delivery. The oracle checks the claimed reason and the target's eligibility. Record-level
  snapshots match sibling commits to each affected record.

- M029 prints one named-outcome body per command with a choice of target states and lists any required
  `initial` declarations for aggregates without kinds. Fill in each `select { … }` with the condition for its
  outcome. When the command can keep its state, the hint also shows the self-transitions. M030 prints the same
  named-outcome conversion for commands in aggregates with kinds.
- M006 explains that a repeated source state needs one transition per source or named outcomes with choice rules
  when the command can end in several states.
- M001 points invalid `.state` reads and bare state names to `match` cases where applicable. An attempted state assignment in
  `changes` explains that the transition determines the target state.
- `dt generate ts` reports export additions and removals per changed context after the first generation. Text lists up to 20
  names per context and gives separate overflow counts. `--format json` includes the full changes in `exports`.
- When config lookup finds nothing at the root or above, `check` and `generate` look up to two directories below. If they find
  a config, `check` and `generate` with an explicit `-r` warn. With an implicit root, `generate` stops before writing.
  The message shows commands relative to the working directory and suggests creating `domaintrail.jsonc` at the root
  to keep using the defaults there.
- Generated constructors for IDs and domain primitives based on `Int` check integrality and return a `Result`,
  even for types with no declared invariants. A non-integer reports `integer`. Constructor contract tests now try
  non-integers.
- Inline `Int` fields get `integer.<field>` entries in generated invariant checks. Types with inline `Int` fields
  now export `check<Name>` even when they have no declared invariants. Transition validation also checks inline
  `Int` parameters and emitted event payload fields.
- Out-of-scope `this` reports where the aggregate is available.
- Generated `ensures` checks widen scalar fields to their declared types in comparisons after `changes` narrows them,
  so the checks compile under strict TypeScript.
- `dt fmt` puts spaces around ternary `?` and `:` operators, including nested conditionals.
- `dt init --apply` creates an `AGENTS.md` with concise DomainTrail guidance and a `CLAUDE.md` containing `@AGENTS.md`
  for a new workspace. If either file already exists, init preserves it and prints the section or reference line to add.
  Modeling agent prompts now summarize the pure-command, verified-evidence, generated-decision and app-layer guidance;
  `dt guide` remains canonical.
- The `AGENTS.md` guidance from `dt init --apply` now gives agents a model-first workflow, directs them to look up
  generated TypeScript with `dt show <Element>`, and recommends looking up guide topics or diagnostic codes as needed.
- With `generate.ts` configured, `dt show <Element>` lists generated TypeScript exports as `kind Name :line` under their module paths,
  shows command implementation declarations, and flags stale or missing modules. Context lookups show module
  paths and export counts. JSON includes the metadata in `ts`.
- `dt guide` now prints a short introduction, the same five-step change loop as `dt init`, and grouped topic names.
  Use `dt guide quick` for the syntax cheat sheet.
- The guide has an `app-layer` topic covering generated command-availability helpers, application I/O, failures and
  generated tests, with examples from `examples/shop`. Shop use cases now use generated availability helpers; the
  guide distinguishes those checks from state narrowing used to read a state's fields. The shop policy keeps its
  event-implied `Confirmed` narrowing.
- Corrected the `requires` topic: arithmetic expressions are supported, as documented in the expression reference and
  generated checks.

- Generated contexts with commands reserve `<Aggregate>Transition` and `validate<Aggregate>Transition` (M011). The
  runtime names `TransitionViolation`, `TransitionValidation`, and `EventContract` also collide with declared names.

- Generated context modules expose `validate<Aggregate>Transition`, a relational oracle for one observed command
  transition. It composes availability, requirements and declared errors, choices, postconditions, resulting invariants,
  and exact event contracts without running the command decision; violations include model source sites and observed
  values where available. T4 and transition validation share the same event multiplicity helper. Regenerate generated
  TypeScript and contract tests with `dt generate ts` to use the new validator and shared event checker.

- Outcome `ensures` can now check emitted event payloads with `emitted.Event.field`. Branch-specific events narrow with
  `match (after)`, `match (before)` or a kind case. `E?` is an optional event and `E[0..*]` / `E[1..*]` are event lists.
  Unavailable events report M001 with readable events and emitting branches in the hint; generated postcondition
  checks validate the payload at runtime.

- Generated contract tests now include T7 for command postconditions: `changes x = …`, fields that must remain
  unchanged, and `ensures`. Failures report the outcome, kind, field, source text, input and success value.

- A command's generated function type is now `<Command><Aggregate>Command` (for example, `DraftRotationCommand`) so a
  command may share a state's or kind's name. Derived names such as `<Command><Aggregate>Params` and
  `<Command><Aggregate>Decision` are unchanged.
- `modelBased(spec, adapter, options)` returns `Promise<ModelBasedReport>`, with a report for each property that ran
  (`sequences` and `rejections`) and merged coverage. Generated `<Aggregate>ModelSpec`s now include state names,
  optional `kindOf` for aggregates with kinds, and per-command source, outcome, and check metadata. Regenerate generated
  tests with `dt generate ts` after upgrading.
- M011 no longer reports a command named like a state or a kind of its aggregate (`command draft` beside `state Draft`,
  `command pilot` beside `kind Pilot`).
- In generated contract tests, the slot for a command's requirements without an expression is keyed by the command type
  name: `declared: { Sales: { FinishOrderCommand: { known: … } } }` (was `FinishOrder`), so it no longer clashes with
  a type of that name. The slots of types keep their names.
- Logical operators are `&&`, `||` and `!`. `and`, `or`, `not` and `implies` are no longer DomainTrail syntax:
  `dt check` reports each one. Write an implication "if A then B" as `!(A) || B`. On the right of `||`, an optional that
  the left side shows present when it does not hold is narrowed, so `!exists(note) || note.length > 0` checks as
  `exists(note) implies …` did.

- Collection and string operations are methods: `xs.length` (lists and strings; in code points for strings),
  `xs.every(x => p)`, `xs.some(x => p)`, `xs.includes(x)`, `xs.unique()`, `xs.unique(x => key, …)`,
  `text.matches("pattern")`. `count`, `length`, `all`, `any`, `contains`, `unique` and `matches` as functions are no
  longer syntax: `dt check` reports each one. `x.length` is always the size of a list or a string: a field named
  `length` is no longer read through `.`.
- An optional value is compared with `null`: `x != null` replaces `exists(x)`, and `x == null` replaces
  `!exists(x)`. `x != null` narrows `x` on the right of `&&`, and `x == null` on the right of `||`. `exists` is no
  longer syntax, and `null` is valid only in such a comparison.
- `x?.f` reads a field of an optional value (absent when the value is), and `a ?? b` gives `a` when it is present, else
  `b` of the same type. Both compile to TypeScript's own `?.` and `??`.
- `test ? a : b` is a value or a condition by case: `days <= (express ? 2 : limit)`. Its branches see what the
  test shows: `note != null ? note.length > 0 : true`.
- Arithmetic: Int `+ - *` and Decimal `+ - * /` (exact; `/` rounds half-even to the larger declared scale). A
  Decimal declares its scale with `Decimal(n)` on fields, parameters and primitives, and `/` needs it. A divisor
  must be shown non-zero where it is divided by. The generated checks compute Decimals exactly with the runtime's
  `decimalAdd`, `decimalSub`, `decimalMul` and `decimalDiv`. `x.round(n)` rounds a Decimal half-even to `n` digits
  after the point. A Decimal of known scale larger than a declared `Decimal(n)` it is placed in (a field in
  `changes x = …`, a function's result or argument, a list element) is an error (M009) until it is rounded; a smaller
  scale widens. Before, `hours * rate` (scale 4) returned as a `Decimal(2)` checked clean.
- Lists: `[a, b]`, `[...xs, x]`, `xs.map(x => e)`, `xs.filter(x => p)`, `xs.sum(x => e)` and `xs.sum()`. A Decimal
  sum is exact.
- Functions: `function name(p: T, …): R { expr }` in a context is a pure, typed function of its parameters (a
  predicate when it returns Bool), called as `name(args)` from its context and, from a shared context, from every
  context. No recursion or call cycles (M032). Each becomes an exported TypeScript function.
- `match (u) { Variant { fields } => value, … }` over a union value: one case per variant, each once (a missing,
  unknown or repeated variant is an error), each case of one type, reading the variant's fields by name. It compiles
  to conditionals on the discriminator.
- `match` over the aggregate's state: `match (before) { Draft => …, Confirmed { confirmedAt } => … }` in
  `changes x = …` and `ensures` (one case per source state of the outcome), `match (after) { … }` in `ensures` (one per
  target state), and `match (this) { … }` in `requires`, `select { … }` and the aggregate's own invariants (one per
  source state of the command, or per state of the aggregate). A case reads the fields of its state it names, and
  narrows `before` and `after` together (they are of one transition). With kinds, the cases may name the kinds instead
  (never both in one `match`; nest one inside the other); the cases follow the (kind, state) pairs the aggregate can be
  in, so a common command decided per kind from other states (a Store from `Paused`, a Center from `Active`) has, in
  the Store case, only `Paused`. `this` is only a `match` subject: `this.x` is an error (write `x`), and `this` is not
  in scope in `changes`, `ensures`, a create command's rules and the invariants of one state or kind. `this` is
  reserved: a field or command parameter of an aggregate (M030), a lambda parameter or a binding (M021) named `this` is
  an error. The generated checks test `state` / `kind`, and in
  `check<Command>Ensures` the case of the branch's source and target state is chosen at generation. The check of the
  common invariants (`check<Aggregate>Common`) takes the aggregate (`Order`, was `OrderCommon`) when one of them
  matches on `this`.
- Functions of the aggregate: a function's parameter may be an aggregate of its context, `function isOpen(o: Order):
  Bool { match (o) { Draft => true, Confirmed => true, Cancelled => false } }`, called as `isOpen(this)` in
  `requires`, `select { … }` and the aggregate's invariants, and as `isOpen(before)` / `isOpen(after)` in `changes` and
  `ensures`. In the function the aggregate is in any state, so `match (o)` has a case for every state (or kind); `o.x`
  reads a common field anywhere and a state's field in its case. The argument must be the aggregate itself, by its name
  (an ID or another aggregate is M032), and a list or optional aggregate parameter, one of another context or an
  aggregate result is M032. The generated function takes the aggregate's type (`o: Order`), which every state type is
  assignable to.
- The aggregate (`this`, `before`, `after`) is not a value: a case of `match` or a branch of `? :` that gives it is
  M009 (`match (after) { Cancelled => before }.total` crashed generation before).
- An optional field read through the aggregate is narrowed by its comparison with null: `before.note == null ||
  before.note.length > 0`, `after.note != null && …`, `o.note != null && …` (it was M009).
- A function's name is unique among the functions and the elements of its context, and its parameters' names among
  them (M002). The Semantic IR declares functions (kind `function`) and their parameters (`Sales.discounted(amount)`).
- Outcome contracts: `changes x = expr` gives a field's value after an outcome (over the parameters and `before.x`),
  and `ensures { … }` states a relation the result satisfies (over `before.x`, `after.x` and the parameters). A create
  outcome may list `id`. The generated `check<Command>Ensures` checks them (see Added).

- An outcome lists in `changes` every non-optional field it makes exist: a create every field of the new aggregate
  (`id` included; its common fields, its kind's and its target state's), a transition the fields new in its target
  state. The value stays optional: `changes f` says the field is set without saying to what, `changes f = expr` gives
  it. An optional field not listed starts as null. `changes` on a create command is no longer an error, and a field
  of the target state may be listed on a transition into it. `dt check` reports a missing field (M021).
- `==` and `!=` compare owned entities by all their fields, as value objects (ADR 0042); before, they compared only
  `id`. `xs.unique()` and `xs.includes(e)` over entities follow the same equality, and so does the generated
  `equal<Entity>`: two entities with the same `id` and another field are no longer equal. The Semantic IR's
  comparison kind for entities is `entityStructural` (was `entityId`). Compare IDs to compare identity: `a.id == b.id`.

- Decision results distinguish evaluated answers from stated answers and record scenario credit separately.
  Conditional refusals and acceptances leave the paired outcome available for analysis.

- `dt check --base`, `dt ask --base`, and `dt show <topic> --base` put refusal and acceptance flips, lost answers,
  and refusal reason changes first. Obligation changes follow, including changes to the discharging clause or
  whether the model can close the obligation. The review also tracks reaction markers, truncated traces, new
  S035 conflicts, and command writes that change the coverage of an untouched rule.
- Topic detail shows before and after rule clauses with their readings. JSON includes the decision rows used by
  the text output. With `--base`, only open items in scope can make `dt check` exit 1.
- Scenario tests verify the domain reason of each refusal against the model and the binding at the
  attempt. A checked reason earns refusal credit for its own clause. A direct refusal can also exercise
  an independently established step rule when the claimed competing state rule needs missing data.
  An eligible attempt that an `allow` clause covers must succeed, including attempts during delivery and overlapping reads.
  Reaction commands run through their delivering policies. Pre-drain scenarios check all applicable
  `never` clauses of the family before queued work can repair a violation.

- **Identity and collection performance:** generated equality checks now take the identity shortcut when both values
  are the same reference, and generated distinct checks use `Set` keys for supported values. With deep rebuilt values,
  the corrected benchmark measures structural equality of 1,000 owned entities at about 15.1 microseconds (about 14.7
  microseconds handwritten), and the shop invariant check at about 49.4 microseconds. The only valid comparison with
  the former harness is the shop `checkOrder` row: 5.7 milliseconds before versus 41 microseconds in its original
  after run. The corrected harness was also run against the `origin/feat/formal-verification` generator for the other
  baseline rows. See [runtime benchmark](bench.md) for results and limitations.

## Breaking

- `dt check` and `dt generate ts` now use exit 2 for model errors and exit 3 for operational errors.
  `dt check` reserves exit 1 for open decisions configured to fail. See [Upgrading from 0.15.0](#upgrading-from-0150)
  for the old and new codes.
- M002 rejects a declared invariant named `integer` on an ID or domain primitive based on `Int`.

- Regenerate generated TypeScript and contract tests with `dt generate ts` to refresh the model specs and their metadata.
- **Bound command constructors (ADR 0046):** regenerate TypeScript and replace generic runtime calls with the
  command-specific constructor. Move requirement logic out of handlers; supply only external predicates and
  unbuildable error payloads through required `extras.checks` / `extras.rejects`. Postconditions now run automatically.
  For example, the old call:

  ```ts
  addItem: decide<Shop.AddItemOrderDecision>(Shop.OrderShape, {
      Draft: (order, params) => {
          if (Shop.checkAddItemOrderRequires(order, params) === 'duplicateSku') return err({ type: 'Shop.DuplicateSku', sku: params.item.sku });
          return addItem(order, params);
      },
  }, {}, { ensures: Shop.checkAddItemOrderEnsures }),
  ```

  becomes:

  ```ts
  addItem: Shop.decideAddItemOrder({
      Draft: (order, params) => addItem(order, params),
  }),
  ```

  `DuplicateSku.sku` is built from `params.item.sku` because the name and type match. Sources must be present for
  required error fields; `on`-case checks can read kind fields after narrowing, while common requirements can use only
  fields available across their applicable kinds and states. Optional error fields without a source are omitted. If a
  required field cannot be built this way, add a `rejects` callback. A requirement without an expression, or an
  external choice check, needs `extras.checks`; if no extras are needed, omit the second argument. For custom checks,
  for example: `Ctx.decideCommandAggregate(handlers, { checks: { externalRule: (aggregate, params) => predicate(...) } })`.
- No `dt migrate` step is needed for the command type rename: `dt migrate` changes `.dt` syntax, not generated TypeScript
  names. Regenerate TypeScript and update handwritten references to command function types to add the `Command` suffix.
  Rename the requirement keys in `declared` of contract tests the same way (`FinishOrder` → `FinishOrderCommand`).
- Run `dt migrate domain` in each workspace, then `dt check`, then `dt generate ts`. The generated checks keep their
  behaviour; their JSDoc shows the new spelling. Run it on the whole workspace (no files given): it rewrites the
  comparisons of owned entities to `id` and records `"language": 1` in `domaintrail.jsonc` (it creates the file when
  the workspace has none). Commit that change with the sources: later runs then leave a structural `a == b` as
  written. A workspace without the key is taken as version 0, and its entity comparisons are rewritten.
- A context with a type or value named `check<Command>Ensures` (for example `checkConfirmOrderEnsures`) collides with
  the generated postcondition check (M011): rename it. `Verify` and `ChoiceVerifier` are runtime internals and are no
  longer reserved names; generated context indexes expose bound command constructors instead.
- `dt check` reports more outcome contracts (M021): a `changes x = e` of the shorthand form is checked against `x` in
  every target that has it (before, a value of another type passed when not every target had `x`), and must have one
  target that has `x`; a field of the source of another type in the target is new there and must be listed;
  `before` / `after` cannot name a lambda parameter or a `match` binding in `changes` and `ensures`.

## Upgrading from 0.15.0

Update scripts that inspect `dt check` or `dt generate ts` exit codes. Both commands still exit 0 on success.

| Command | Condition | 0.15.0 | New exit code |
|---|---|---|---|
| `dt check` | Model errors | 1 | 2 |
| `dt check` | Missing sources | 1 | 3 |
| `dt check` | Configuration error | 2 | 3 |
| `dt check` | In-scope open decisions configured to fail | — | 1 |
| `dt generate ts` | Model errors | 1 | 2 |

`dt check` now prints a `decisions:` block after the diagnostic summary, with open, reported and answered counts,
topic rows when relevant, and a `next:` line when there is a follow-up. Use `dt check --json` and read `decisions`
if a script needs these details. Use `dt ask` to prepare questions for the requester and `dt show <topic>` for
evidence. Open decisions are reported by default. Set `open: "fail"` on the relevant target or emitting context to
gate them. With `--base <ref>`, only introduced or affected open decisions can fail the check. Reported lines never
affect the exit code.

When adopting rules, regenerate with `dt generate ts`. Enable a context's generated rule scenarios with
`rules.contexts.<Context>: "tests"`. In resolved-model JSON, read each rule's `clauses[]` for its clause forms and
bodies. The shape is `rule.clauses[]` in place of top-level `rule.form` and `rule.body`, and an `allow` followed by
`settled` has two entries.

Every application refusal caused by a `never` rule must return the generated `<Context>.ruleRefused(...)` reason.
It carries the rule ID, clause, qualified command and root key. Keep the rule ID available for mapping to your API
code or status. A different domain error used in place of this reason is a model gap and earns no credit. If no
case earns the required evidence, the generated suite fails the clause as never exercised.

A payment guard that used an application-specific error can return the generated reason when modeled as
`Billing.CancelOrPay`.

```ts
// Before
if (orderIsCancelled) return { ok: false, error: { type: 'OrderCancelled' } };

// After
if (orderIsCancelled) {
    return { ok: false, error: Billing.ruleRefused('Invoice.pay', 'Billing.CancelOrPay', orderId) };
}
```

When wiring a scenario adapter, report the same domain error the application returned. A refusal observation uses
`reason` in place of a bare `{ at: 'refusedAttempt', error }`.

```ts
await observe({ ...observation, at: 'refusedAttempt', input, reason: { kind: 'domain', error: result.error } });
```

- Report operational refusals with `reason: { kind: 'technical', reason }`. They are unsupported evidence under
  any scenario credit. Retry or absorb recoverable technical conflicts in success controls so they can commit.
- Await the observer at the refusal or commit boundary and report the actual decision `input` in both cases.
  The oracle uses it to check local requirements, match standalone controls and resolve factory join keys.
- Supply `netEffect(family, item)` on the adapter or session for delivery-order and pre-drain comparisons.
  Return comparable, family-relative effects outside the rule's participants for comparison with the matched
  post-drain baseline.
- Supply `equalValueInput(command, family)` on the adapter or session for equal-value cases. Seed the fixture so
  the relevant field can keep its value and pass the invocation's explicit input through to the application.
