# ADR 0049: Rule decisions and verification

- Status: accepted
- Date: 2026-12-01
- Amends ADR [0024](0024-event-storming-dsl.md) and ADR [0041](0041-check-verify-boundary-and-results.md)
  (`check` and `generate` exit codes). `dt verify` keeps 0041's 0/1/3 for its static prerequisite.
- Amends [ADR 0048](0048-correlation-and-cross-aggregate-rules.md) for rule clauses, decision closure and execution evidence.
- See [ADR 0027](0027-domain-and-application-boundaries.md#authorization) for actor declarations.

## Context

A cross-aggregate rule can state refusal or the eventual state. Review also needs to capture explicit acceptance
and distinguish an agreed answer from something inferred from the model or observed in a running application.
A policy-only command changes which starts the requester needs to consider. A refusal needs a domain identity
that survives through implementation and review.

## Decision

- **Rule clauses.** A rule has a single `never`, `settled`, or `allow` clause, or an `allow` immediately followed
  by `settled`. The two clauses share the name, label and participant binding and have distinct clause identities.
  `allow p.command while G` uses a mandatory guard reading another participant. It states acceptance for an
  otherwise eligible command. `settled` concerns quiescence and a state `never` can express the same relation
  at commit time.
- **Closure.** Recompute decisions from declarations on every run. Closure requires answers in the model and discharge of every
  closable obligation on each path and order in the item. An evaluated basis means the detector determines the answer
  from the model. A stated basis records a relevant declared answer with unknown terms. Scenario credit measures
  execution separately. Conditional and change-dependent refusals leave the paired outcome available for analysis.
  Equal-value, commit-time, skipped-effect, repeated-effect and lost-reaction obligations keep the uncovered
  business effect visible. Keep unresolved decisions visible and report obligations that no clause can close in
  the requester's words. A proven M049 policy delivery conflict is a static contradiction for the requester
  to resolve and discharges no closure obligation. Record only answers the requester gave. Never weaken or add a rule to remove a report line.
- **Reaction commands.** `reaction command` and `reaction create command` declare an optional, unenforced
  assumption that policies alone start the command. The detector excludes direct starts on that assumption and
  reports the paths it excluded. A modeled policy must target the command (M048). An actor or external issuer
  on a storming `ref` contradicts it (S035), so direct paths remain. Known policy-only issuers can suggest the marker
  (S036). Keep first-class actors on `.dt` commands deferred per ADR 0027. Revisit when Collaboration shows the
  participant/role pair repeating. Storming evidence through `ref` can supply an actor's wording to `dt ask`.
- **Refusal identity.** Whenever a `never` rule causes a refusal, return the generated `RuleRefused` as its domain
  reason. It carries the rule ID, clause, command and root. The application maps the rule ID to its API code or
  status. Review highlights renamed and removed refusal reasons because they can affect that mapping.
- **Technical refusals.** A scenario adapter reports the actual domain error or an explicit technical reason.
  The oracle checks domain claims against the modeled binding and input where possible. Technical refusals are
  counted separately as unsupported evidence under any scenario credit. All-unsupported runs earn no credit and cannot
  establish that the implementation exercises the clause. Success controls require a successful commit, so their
  adapters must retry or absorb recoverable technical conflicts.
- **Commands.** `dt check` runs static checks and summarizes decisions, `dt ask` renders requester questions,
  and `dt show <topic>` explains evidence. `--base` puts changed decisions and obligations in review scope.
  `dt verify` is reserved for TLA+ verification and currently runs the static prerequisite only. Rule levels are
  `off`, `questions` and `tests`. Generated scenarios exercise implementation behavior.
- **Check policy and exit codes.** Each context can set `open: "report" | "fail"`, defaulting to `report`,
  independently of its rule level. With `--base`, only introduced or affected open decisions can fail the
  check. Reported lines never fail it. `dt check` exits 0 on success, 1 for configured in-scope open decisions,
  2 for static errors, and 3 for configuration, I/O or usage errors, including missing sources. `dt generate ts`
  uses 0 for success, 2 for model errors, and 3 for operational errors.

## Alternatives considered

- Requiring starter declarations for every command would force teams to inventory entry points before getting
  useful decisions. An optional marker lets the default analysis ask about direct starts.
- A `needs` clause would add a second way to express a condition at commit time. State `never` already expresses
  the violation the application must prevent.
- Signature-changing decision reads would couple generated decisions to cross-aggregate loading. Keep the binding
  and enforcement at the application boundary and test it through observed commits and refusals.
