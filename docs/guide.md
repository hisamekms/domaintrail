# DomainTrail guide

Write rules in a model, check it, generate TypeScript. Handwrite the rest.

<!-- topic: quick -->
## Quick reference

The syntax cheat sheet for `.dt` models and the CLI commands used with them.

**The loop.** Edit `.dt` files, run `dt fmt` and `dt check`, then send open decisions with `dt ask`.
Record the answers, run `dt generate ts`, implement the generated contracts, type-check and run tests.
Update generated files by editing the model and regenerating. See [Workflow](#workflow).

**The DSL at a glance** (one file of a valid workspace):

```dt
// library/loan.dt
context Library "図書館" { // a bounded context; "…" is a label (表示名)
  id LoanId: UUID // an ID type
  id BookId: UUID
  value Period { // a value object
    days: Int
  }
  function maxRenewals "更新回数の上限"(): Int { 2 }
  aggregate Loan "貸出" {
    id: LoanId // identity (required)
    book: BookId
    owns period: Period
    renewals: Int
    note: String? // ? = optional
    invariant renewalsLimited { renewals >= 0 && renewals <= maxRenewals() } // holds in every state
    state Lent
    state Overdue
    state Returned {
      returnedAt: Timestamp // only in this state
    }
    create command lend(id: LoanId, book: BookId, period: Period) "貸し出す"
      -> Lent
      changes id = id, book = book, period = period, renewals
      emits BookLent
    command renew(extension: Period)
      Lent -> Lent
      requires underLimit { renewals < maxRenewals() } else RenewalLimitReached
      changes period, renewals
      emits LoanRenewed
    command markOverdue() Lent -> Overdue
    command giveBack(at: Timestamp)
      Lent | Overdue -> Returned
      changes returnedAt
      emits BookReturned,
            FeeCharged? when Overdue ->
      errors BookDamaged
  }
  event BookLent {
    loanId: LoanId
    book: BookId
  }
  event LoanRenewed {
    loanId: LoanId
    period: Period
  }
  event BookReturned {
    loanId: LoanId
    returnedAt: Timestamp
  }
  event FeeCharged {
    loanId: LoanId
    days: Int
  }
  error RenewalLimitReached
  error BookDamaged
}
```

**The contract keywords:**

- `owns x: T` holds an entity or value. `references x: XId -> X` stores another aggregate's ID. Add `unique`
  when at most one owner may hold each present ID.
- In an event, `references f: XId -> X` declares which aggregate the field identifies. `from emitter` ties the
  ID to the emitter's identity or reference. Use `from emitter.ref` to select a reference explicitly.
- `invariant name { expr }` — holds whenever the aggregate (or, inside a `state`, that state) exists.
- Compare optional values with `left == right`. Return `Int?` with `known ? count : null` (`dt guide optional-values`).
- `state S { … }` — what changes in its life (own fields); `kind K { … }` — what is fixed at creation (`dt guide kinds`).
- `initial S` — declares one starting state. Repeat `initial` for each starting state.
- `create command c(…) -> S` — makes a new aggregate; it takes the new ID as a parameter (commands are pure).
- `A | B -> C` — the command runs in `A` or `B` and ends in `C`.
- `Issued -> Issued, Paid -> Paid` — write one transition per state when the command keeps the current state.
- Several target states for the same input need named outcomes with `select` choice rules for generation (`dt guide kinds`).
- `requires name { expr } else E` — the command is accepted only if; otherwise it returns `E` (the first one failing).
- A rule over a changeable policy: an invariant over a policy kept on the aggregate, or `requires` (`dt guide policies`).
- `changes a, b` — the fields it may change; without `changes`, no common field (a target state's new fields are set).
- `emits X` — exactly one `X` on success; `X?` at most one, `X[1..*]` one or more; `X when A -> B` only then.
- `errors E` — errors it may return besides those of `else`; on an error it emits no event.
- `verified V of T for C? errors E` — evidence of a check outside the aggregate, as a parameter (`dt guide verified`).
- `policy P when E -> A.c` — when event `E` happens, command `A.c` eventually runs (`dt guide reactions`).
  Use `by id` or `by ref` to choose the target key, `= f` to select an event field, `all` for fan-out,
  or `by application` to leave target selection to the handler.
  Use `dt check` to find open decisions and `dt ask` to review them with the requester (`dt guide decisions`).

- `undecided U "Question" { about command A.c said "No decision." on 2027-01-02 }` — record a requester deferral (`dt guide undecided`).

**The commands:**

- `dt init` — propose source, knowledge and TypeScript output locations (`--format json` for AI; `--apply` writes them).
- `dt guide` — the change loop and topic names. Use `dt guide quick` for this reference, `dt guide <topic>` for one
  section, `dt guide <rule>` for a rule (e.g. `dt guide M010`), or `dt guide --all` for the full guide.
- `dt fmt` — format the `.dt` and `.dtes` files in place (`--check` for CI).
- `dt migrate dtes` — rewrite `.dtes` files of earlier versions (v0.1: `actor`, `target` in a command → `by`,
  `handledBy`; 0.8: the `reads` of a command a policy issues → that policy's `reads`).
- `dt migrate domain` — rewrite `.dt` files to the current language, keeping their meaning (`--dry-run` lists): the
  TS-like syntax, `changes` completion, and once per workspace the steps newer than its `"language"` version (1:
  entity comparisons → `id` forms), then records that version.
- `dt check` — check the model, stormings, journey and file knowledge and summarize decisions. Use `--base <ref>`
  to review a change, `--only-open` to recheck open decisions, and `--json` for structured output.
  `--no-knowledge` skips knowledge.
  `--scope dtes` reports only storming diagnostics, uses `.dt` for refs and skips journey and knowledge checks.
- `dt generate ts` — check and write TypeScript and any configured contract tests. Report export changes per context (20 names, then counts).
- `dt mutate` — find gaps in tests of model functions and command requirements (experimental, `dt guide mutate`).
- `dt ask` — a Markdown sheet for the requester. Use `--base <ref>` for questions about a change, `--lang ja` for
  Japanese or `--json` for structured output.
- `dt show <name>` — look up a resolved model element, command, state or decision topic. Commands and topics
  start with a summary. Use `--full` for the detailed text or `--json` for the full structured output.
- `dt lsp` — language server over stdio: the diagnostics of `dt check`, definitions, references, hover, rename.
- `dt knowledge` — list, show and manage items (`dt guide knowledge`); `dt mcp` — read-only knowledge over stdio (`dt guide mcp`).
- `dt publish` — the stormings to the knowledge store's Worker, for its read-only page; run by CI (`dt guide publish`).
- `dt open` — the Live View in the browser, with a chat to the AI; it runs until Ctrl+C, so run it in the background.
- `dt export sources` / `svg` — the sources as one ZIP, for someone without the repository; a diagram as an SVG file.

**When the contract and the implementation disagree**, follow `@see` on the generated type to the declaration, decide
from the business rule which side is wrong, and fix that side. Never loosen or tighten the contract only to make a test,
type or check pass: that includes removing a value or an `ensures`, changing `emits E` to `emits E?`, or adding a
`requires`. If the business rule does not say which side is right, show a concrete case where they differ and ask; if
the requester leaves it open, record that with `undecided` (`dt guide undecided`). Do not choose a side yourself. Never
emit an event or set a field only to satisfy the types.

**Never cast to a domain type** (`as X`): make it with `make<Name>`, `parseDecimal` or a factory (`dt guide lint`).

**After upgrading DomainTrail**, follow the Upgrading steps in `node_modules/domaintrail/CHANGELOG.md`.

<!-- topic: workflow -->
## Workflow

| Step | Command and action |
|---|---|
| Written | Edit the model first, run `dt fmt`, then `dt check` and fix static errors. Use `--base <ref>` against the starting commit when changing an existing model. |
| Answered | Send the sheet with `dt ask --base <base> --record`. Use `dt show <topic> --full` for the evidence behind an order. Record the answers you receive and quote reported lines in the requester's words. |
| Review the model | Rerun `dt check --base <ref>` to review changed rules, stated answers and obligations. |
| Holds in the implementation | Run `dt generate ts`, implement the contracts and type-check the code. `dt` does not run the TypeScript compiler. Contract tests need `generate.ts.tests` configured unless you generate rule scenarios with the `tests` rule level. Run the generated tests with your test runner. A passing scenario covers the binding and schedule it exercised. |

`dt open` starts the Live View, a browser page where people watch the model update as files are saved (with a chat to
the AI for the person who started it; see [Collaboration sessions](#collaboration-sessions)). It is a server that keeps
running and never exits by itself (stop it with Ctrl+C), so do not wait for it to finish: run it in the
background, or use `dt check` for a result.

Event Storming files (`.dtes`) go through the same loop: `dt fmt`, then `dt check` until it exits 0 (see [Event
Storming](#event-storming-dtes)). They are not generated: `dt generate ts` writes the `.dt` model only.

How to work, beyond the rules of the languages: `dt guide storming-practice` for running a storming (Big Picture, then
Design Level) and `dt guide modeling-practice` for growing the `.dt` model (terms, aggregates by their invariants,
the DSL's types rather than strings, commands as contracts, small steps); `dt guide dsl-quick` shows the `.dt` syntax
in one example, `dt guide dtes-quick` the `.dtes` syntax.

`dt --help` and `dt <command> --help` list the options with examples.

```bash
dt fmt                          # format every *.dt and *.dtes file below the current directory in place
dt check                        # diagnostics and decision counts
dt check --base HEAD            # review a change against its starting commit
dt check --base HEAD --only-open # recheck the remaining open decisions
dt ask --base HEAD --lang ja    # requester sheet for the change
dt -r domain check              # below domain/ (or as configured by a domaintrail.jsonc found there or above)
dt generate ts                  # into <root>/generated/domain
dt generate ts --out src/domain/generated
dt open --port 8080             # http://127.0.0.1:8080, until Ctrl+C
```

<!-- topic: layout -->
## File layout (recommended)

File names and directories carry no meaning: every matching `.dt` file belongs to the workspace, and a context may be
split across any files. Run `dt init --format json` to inspect an existing project before choosing its layout. For a
new single-package project, keep authored model, stormings and knowledge apart from generated TypeScript:

```text
domaintrail.jsonc
model/common/context.dt       shared context Common "共通" { ... }
model/sales/context.dt        /// 説明  context Sales "販売" { terms { ... } }
model/sales/order.dt          context Sales { id OrderId ...  aggregate Order { ... } }
model/billing/invoice.dt      context Billing { id InvoiceId ...  aggregate Invoice { ... } }
stormings/order-to-cash.dtes  storming OrderToCash "注文から入金まで" { ... }
knowledge/kn_*.md            items of the files knowledge store, when there are any
generated/domain/            TypeScript written by dt generate ts; never edit it
```

- `model/<context>/<aggregate>.dt` holds the aggregate and what only it uses: its ID, entities, events, errors, enums,
  primitives and values.
- `model/<context>/context.dt` holds the context's name (表示名), description and `terms`, and the elements used by several of
  its aggregates or by none (field sets, for example). The other files open the context without a name or `///`:
  `context Sales { ... }`. A context's description is written once, in one of its files (M025).
- An aggregate's ID stays in the aggregate's file even when other aggregates reference it.
- A storming goes to `stormings/<storming>.dtes`, apart from the contexts: it may span several of them.
- The `files` knowledge store uses `knowledge/` at the workspace root. It is not a source glob.
- In a one-product monorepo, keep model, stormings and knowledge at the product root. Put generated TypeScript in its
  owning package with `generate.ts.contexts.<Context>.out` and `module` (see `dt guide output-dirs`). Package names
  alone do not establish ownership, so `dt init` asks for a decision instead of guessing. Multiple independent
  products under one DomainTrail configuration are unsupported; initialize each product at its own root.
- Directory and file names are kebab-case: `PurchaseOrder` → `purchase-order.dt`, `OrderFulfillment` →
  `order-fulfillment/`.

This is a convention, not a rule: `check` neither requires nor warns about any layout. `dt init` preserves existing
configurations and source files; `dt init --apply` creates `domaintrail.jsonc` only for a new single-package project
without an existing model. In a monorepo, settle ownership, then edit the configuration using `dt guide output-dirs`.
For that new project it also creates an `AGENTS.md` with DomainTrail guidance and a one-line `CLAUDE.md` containing
`@AGENTS.md`. The guidance walks the agent through editing the model, running `dt fmt` and `dt check`, regenerating
TypeScript, then updating and testing the hand-written code. It points agents to the export change summary,
`dt show <Element>` for implementation contracts, and guide topics or diagnostic codes. If either instruction file
already exists, init leaves it untouched and prints the section or reference line to add.

<!-- topic: dsl -->
## DSL

The examples below are the files of one valid workspace (the file name is in the first comment).

<!-- topic: dsl-quick -->
### The syntax by example

One file with each kind of declaration; the topics below explain each. Write in this style.

```dt
// rental/lease.dt
context Rental "レンタル" { // a bounded context; "…" is a label (表示名)
  id MemberId: UUID // an ID type: each aggregate and entity has its own
  id LeaseId: UUID
  enum Plan { Basic Premium } // a closed set of values
  value Fee { // a value object
    amount: Int
  }
  union Discount { // variants that carry different fields (none do: an enum)
    Coupon {
      code: String
    }
    Points {
      points: Int
    }
  }

  aggregate Member "会員" {
    id: MemberId // its identity, of its own ID type
    plan: Plan
    command upgrade() // no states: no transitions
      changes plan
      emits MemberUpgraded
  }

  aggregate Lease "貸出" {
    id: LeaseId
    references member: MemberId -> Member
    owns fee: Fee // a value or entity held by the aggregate
    discount: Discount? // ? = optional, [0..*] = a list
    invariant feePositive { fee.amount > 0 }
    state Active
    state Closed {
      closedAt: Timestamp // only in this state
    }
    create command start(id: LeaseId, member: MemberId, fee: Fee) // takes the new ID
      -> Active
      changes id = id, member = member, fee = fee
      emits LeaseStarted
    command close(closedAt: Timestamp)
      Active -> Closed
      requires settled { discount == null } else DiscountPending
      changes closedAt = closedAt
      emits LeaseClosed
  }

  event LeaseStarted {
    leaseId: LeaseId
    member: MemberId
  }
  event LeaseClosed {
    references leaseId: LeaseId -> Lease from emitter
    references member: MemberId -> Member from emitter.member
    closedAt: Timestamp
  }
  event MemberUpgraded {
    memberId: MemberId
  }
  error DiscountPending
  policy UpgradeAfterLease when LeaseClosed -> Member.upgrade by id = member
  policy UpgradeAfterStart when LeaseStarted -> Member.upgrade by application
}
```

<!-- topic: aggregates -->
### Contexts and aggregates

```dt
// sales/order.dt
context Sales { // a bounded context; may be split across files
  id OrderId: UUID // ID type with a base primitive type
  id OrderItemId: UUID
  enum CancelReason { Requested Other } // values separated by spaces (commas are allowed; `dt fmt` drops them)
  value Address {
    city: String
    street: String
  }
  // a pure function of its parameters (a predicate when it returns Bool), called in expressions
  function isBulk "Decide whether the order is bulk"(items: OrderItem[0..*]): Bool { items.length > 50 }

  aggregate Order {
    id: OrderId // identity field of its own ID type (required)
    owns items: OrderItem[0..*] // owned entity / value inside the aggregate
    references customer: CustomerId -> Customer // another aggregate, by ID
    owns shipTo: Address? // ? = optional
    note: String?

    create command place(id: OrderId, customer: CustomerId)
      -> Draft
      changes id = id, items, customer = customer
      emits OrderPlaced // factory: `-> State`, no source

    state Draft
    state Confirmed {
      confirmedAt: Timestamp // exists only in this state
      invariant hasItems { items.length > 0 && items.length <= 100 } // sees common + Confirmed fields
    }
    state Cancelled {
      reason: CancelReason
      invariant otherNeedsNote { !(reason == CancelReason.Other) || note != null }
    }

    command confirm(at: Timestamp)
      Draft -> Confirmed // a transition: source state(s) -> target state(s)
      requires hasItems { items.length > 0 } else EmptyOrder // accepted only if; otherwise returns EmptyOrder
      changes confirmedAt = at
      emits OrderConfirmed // exactly one OrderConfirmed whenever it succeeds

    command cancel(reason: CancelReason)
      Draft | Confirmed -> Cancelled // from either
      changes reason = reason
      emits OrderCancelled,
            RefundRequested when Confirmed -> // only when it comes from Confirmed

    command changeNote(note: String?) // one transition per input state: the output depends on the input
      Draft -> Draft
      Confirmed -> Confirmed // one transition per line (`Draft -> Draft, Confirmed -> Confirmed` is allowed too)
      changes note // the fields it may change (`note = note` gives its value); without `changes`, no common field
  }

  entity OrderItem {
    id: OrderItemId
    quantity: Quantity
    owns unitPrice: Money
  }

  persistent event OrderPlaced { // storing it is part of its contract
    orderId: OrderId
  }
  persistent event OrderConfirmed {
    references orderId: OrderId -> Order from emitter
    confirmedAt: Timestamp
  }
  event OrderCancelled { // not persisted (default)
    orderId: OrderId
    reason: CancelReason
  }
  event RefundRequested {
    orderId: OrderId
  }
  error EmptyOrder // payload optional: error E { field: Type }
}
```

```dt
// sales/customer.dt
context Sales {
  id CustomerId: UUID
  /// 他の顧客に使われていないことを、登録・変更のときに確かめたメールアドレス。
  verified AvailableEmail "未使用のメールアドレス" of EmailAddress for CustomerId? errors EmailTaken // dt guide verified

  aggregate Customer { // no states: commands have no transitions
    id: CustomerId
    email: EmailAddress // from the shared context Common
    active: Bool
    owns addresses: Address[0..*]
    owns shipping: Address?

    invariant activeHasAddress { !(active == true) || addresses.length > 0 }
    invariant servedArea { active == false || addresses.some(a => a.city == "Tokyo" || !(a.city == "Osaka")) }
    invariant distinctAddresses { addresses.unique(a => a.city, a.street) } // the combination is distinct
    invariant shippingListed { shipping == null || addresses.includes(shipping) }

    /// No other customer has the same email address: checked when one is given (AvailableEmail), kept by the store.
    invariant uniqueEmail "メールアドレスは顧客ごとに一意" @externalCheck("顧客ストア全体の照会が必要")

    command changeEmail(email: AvailableEmail) // the check was made before: its error is the factory's
      changes email
  }

  error EmailTaken {
    email: EmailAddress
  }
}
```

For commands with several targets for one input, see [how to convert transitions to named outcomes](#kinds-of-an-aggregate).

- Context elements: `id`, `primitive`, `enum`, `value`, `union`, `entity`, `aggregate`, `event`, `error`, `fields`
  (see [Field sets](#field-sets)), `verified` (see [Verified types](#verified-types)) and `policy` (see
  [Reactions to events](#reactions-to-events-policies)).
- Fields: `name: Type`, `owns name: Type` (entities and values held by the aggregate),
  `references name: IdType -> Aggregate` (other aggregates, by ID only). Entities are owned by exactly one aggregate.
  Add `unique` after the target when each present referenced ID may belong to at most one owner. Optional
  references such as `references order: OrderId? -> Order unique` allow any number of owners with no reference.
  Lists cannot declare `unique` (M038).
  An ID is held by its ID type: a `customerId: String` (or `UUID`) while `CustomerId` or `Customer` exists is a warning
  (M027).
- Primitive types: `String`, `Int` (integers only), `Decimal`, `Bool`, `UUID`, `Timestamp` (an instant), `Date`, `Time`, `YearMonth`
  (no time zone; see [Dates and times](#dates-and-times)).
- Multiplicity after the type: `?` (also `[0..1]`, which `dt fmt` writes as `?`), `[0..*]`, `[1..*]`, `[n..m]`.
- Aggregate members: fields, `invariant`, `state` (with its own fields and invariants), `initial` (one state per
  declaration), `command`, `kind` (with its own fields, invariants, commands and `on` cases, see
  [Kinds of an aggregate](#kinds-of-an-aggregate)).
- A command is written in this order: parameters and label, transitions, `requires` (see
  [Command requirements](#command-requirements)), `changes` (see [Command changes](#command-changes)), `emits` (see
  [Command events](#command-events)), `errors`.
- `A | B -> C` takes either source state to the same target. Separate transitions by line breaks or commas
  (`dt fmt` writes one per line). Each source state can appear in one transition per command. To keep the current
  state, write one transition per state (`Issued -> Issued, Paid -> Paid`). Several targets for the same input
  need named outcomes with `select` choice rules for generation (see [Kinds of an aggregate](#kinds-of-an-aggregate)).
- In an aggregate with states, a `create command` makes a new aggregate. Its transition (`-> Draft`) or named
  outcomes have no sources. Other commands specify their source states. Without states, commands have no transitions.
- `value`, `state`, `event` and `error` bodies are optional (`state Draft`, `error EmptyOrder`).
- Other contexts' elements are referenced with qualified names: `Sales.OrderId`, `-> Sales.Order`.
- Keywords as names: a field, parameter, term, command, discriminator or lambda parameter may be named with a
  declaration keyword (`event: EventName`, `state: Status`, `errors: Reason[0..*]`, `command emits(…)`): a name is
  followed by `:` (or `(` for a command), a declaration by its name. The words of expressions (`not`, `in`, `and`,
  `or`, `implies`, `true`, `false`) and the primitive types are not field names. Enum values and union variants may be
  any word, those included (`enum Op { and or not }`, written `Op.and` in an expression). Elements and contexts are
  named with identifiers only.
- Comments: `// …` and `/* … */`; `///` is a description (see [Names](#names-labels-and-descriptions)).

<!-- topic: primitives -->
### Domain primitives

A single value with domain meaning and constraints, wrapping a primitive type. Values combining several fields are
value objects.

```dt
// sales/primitives.dt
context Sales {
  primitive Quantity "数量": Int { value in 1..999 } // one anonymous constraint
  primitive Sku: String { // or named invariants
    invariant format "形式" { value.matches("^[A-Z]{3}-\d{4}$") }
    invariant maxLength { value.length <= 8 }
  }
  id InvoiceNo: String { value.matches("^INV-\d{8}$") } // an ID is a domain primitive used as identity
}
```

- The base is always a primitive type; a domain primitive cannot refine another one or an enum.
- Inside the constraint only `value` (of the base type) is visible; `value.length`, `value.matches("regex")` and
  ranges `value in 1..999` (negative literals allowed) are available there.
- Regular expressions are written as in a JavaScript regex literal: the string is raw, its backslashes are not string
  escapes (`"\d"` means `\d`; only `\"` stands for a quote). Write one backslash where JSON or a JavaScript string
  would need two: `"^[^@\s]+$"`, not `"^[^@\\s]+$"`, which matches a backslash or `s`. `dt check` warns when an escaped
  backslash comes before an escape letter such as `s`, `d` or `w` (M051); to mean a backslash and then the letter,
  write `[\\]s`.
- Elsewhere a domain primitive compares with literals, with the same domain primitive and, over `Int` or `Decimal`,
  with the numbers `.length` computes (`approvedBy.length >= policy.requiredApprovals`); not with
  another domain primitive or a plain field or parameter of its base type (M009).
- Only IDs can be identity fields and reference types. Domain primitives cannot be owned.
- An ID or domain primitive on `UUID` holds a UUID: 8-4-4-4-12 hexadecimal digits (RFC 9562), in either case, of any
  version. Its constructor checks it as the invariant `uuid`, before those declared, so `makeOrderId('order-1')` is an
  `InvalidOrderId`; an invariant of its own cannot be named `uuid` (M002). A plain field or parameter of type `UUID` is
  a `string`, unchecked.
- An ID or domain primitive on `Int` checks the generated invariant `integer` before those declared. M002 reserves
  that name for the generated check. Inline `Int` fields have `integer.<field>` checks that also cover optional and
  repeated values. Transition validation checks inline `Int` parameters and emitted event fields too.
- The generated code includes the constructor: `makeQuantity` checks the invariants and returns the first one
  violated (`makeSkuWith(checks)` when an invariant has no expression); see [Generated checks](#generated-checks).

For limits on numbers read from storage, see [Optional and limited values](#optional-and-limited-values)
(`dt guide optional-values`).

<!-- topic: dates -->
### Dates and times

Two kinds of value (ADR 0038): an **instant**, when something happened, the same everywhere; and a **value on a
calendar or clock**, a business value without a time zone (a birth date, a closing time, a billing month).

| Type | Meaning | Text | Generated TypeScript |
|---|---|---|---|
| `Timestamp` | an instant (UTC) | `2026-11-22T09:30:00.000Z` | `Timestamp` |
| `Date` | a calendar date, no time zone | `2026-11-22` | `PlainDate` |
| `Time` | a time of day, no time zone | `18:00:00` | `PlainTime` |
| `YearMonth` | a month of a year, no time zone | `2026-11` | `PlainYearMonth` |
| `DateTime` | a date and time of day, no time zone | `2026-11-22T06:30:00` | `PlainDateTime` |
| `ZonedDateTime` | a date and time in a time zone | `2026-12-01T10:00:00+09:00[Asia/Tokyo]` | `ZonedDateTime` |
| `TimeZone` | an IANA time zone | `Asia/Tokyo` | `TimeZone` |

```dt
// booking/reservation.dt
context Booking {
  id ReservationId: UUID
  error PastDate
  primitive BirthDate: Date { value >= "1900-01-01" } // a domain primitive over a date
  aggregate Reservation "来店予約" {
    id: ReservationId
    visitDate: Date "来店日"
    startTime: Time "開始時刻"
    endTime: Time "終了時刻"
    billingMonth: YearMonth "請求月"
    requestedAt: Timestamp "受付日時"
    invariant ordered { startTime < endTime } // values of one type compare
    invariant opensAtSix { startTime >= "06:00" } // a literal is a value of the type it is compared with
    create command request(id: ReservationId, visitDate: Date, startTime: Time, endTime: Time, billingMonth: YearMonth, requestedAt: Timestamp, today: Date)
      requires notPast { visitDate >= today } else PastDate
      changes id = id, visitDate = visitDate, startTime = startTime, endTime = endTime, billingMonth = billingMonth, requestedAt = requestedAt // "today" is a parameter: commands are pure
  }
}
```

- Values of one type compare (`==`, `<`, `x in a..b`); values of different types never do (M009): turning an instant
  into a date needs a time zone, decided in your code where it is known and passed in as a parameter of the right
  type. There is no `now` or `today` in the DSL.
- A string literal compared with one of these types is a value of that type, checked by `dt check` (`"2026-02-30"` is
  not a `Date`; `"18:00"` is the `Time` `18:00:00`).
- In TypeScript each is its canonical text, branded: it crosses JSON and `structuredClone` as it is, and orders as
  its values do. Make one with `parseDate`, `parseTime`, `parseYearMonth`, `parseTimestamp` (each `undefined` for text
  that is not a value) or `timestampOf(date)`, from the generated `_runtime.ts`; never with `as`.
- Calculation (adding days, today in a time zone) is your code's. Temporal reads and prints the same text:
  `Temporal.PlainDate.from(visitDate)`, and `parseDate(plainDate.toString())` back.
- A time zone is stated explicitly, in one of two ways. A value that is a time in a zone (a meeting at 10:00 in
  Tokyo) is a `ZonedDateTime`: its offset must be the zone's at that time (`dt check` and `parseZonedDateTime` say
  so), it orders by instant (`zonedCompare` in generated checks), and `instantOf` gives its `Timestamp`. A zone that
  belongs to an owner and applies to its values (a shop's zone, its opening times and closing days) is a `TimeZone`
  field; a `TimeZone` only equals (`==`, `!=`). A `DateTime` beside a `TimeZone` is not a time in that zone: which
  value the zone belongs to would be implicit.

```dt
// booking/meeting.dt
context Booking {
  id MeetingId: UUID
  id ShopId: UUID
  aggregate Meeting "会議" {
    id: MeetingId
    startsAt: ZonedDateTime "開始（現地）"
    endsAt: ZonedDateTime "終了（現地）"
    remindAt: DateTime? "リマインド（各参加者の現地時刻）" // no time zone: each reads it in their own
    invariant ordered { startsAt < endsAt } // by instant
    create command schedule(id: MeetingId, startsAt: ZonedDateTime, endsAt: ZonedDateTime)
      changes id = id, startsAt = startsAt, endsAt = endsAt
  }
  aggregate Shop "店舗" {
    id: ShopId
    zone: TimeZone "タイムゾーン" // the zone of its opening times and closing days
    opensAt: Time "開店時刻"
    closedOn: Date[0..*] "定休日"
    create command open(id: ShopId, zone: TimeZone, opensAt: Time)
      changes id = id, zone = zone, opensAt = opensAt, closedOn
  }
}
```

<!-- topic: unions -->
### Unions

A value whose shape depends on a kind fixed when it is made (a tagged union). Use a union for a value that varies (a
payer, a payment method), aggregate states for a lifecycle that commands move through, and the kinds of an aggregate
for what the aggregate itself is: its fields, rules and commands by kind (see [Kinds of an aggregate](#kinds-of-an-aggregate)).
A union held by an aggregate is a value: its variant fields are not seen by the aggregate's rules, and a command replaces
it whole.

```dt
// sales/payment.dt
context Sales {
  union Payer "支払者" { // discriminator `kind` by default
    CUSTOMER "顧客" {
      customerId: CustomerId
    }
    COMPANY "法人" {
      name: String
      billingEmail: EmailAddress?
    }
  }
  enum PaymentMethod { CARD TRANSFER }
  union PaymentDetails by method: PaymentMethod { // `by name`, optionally bound to an enum
    CARD { // exactly the enum's values (M015)
      last4: String
    }
    TRANSFER {
      bankCode: String
    }
  }
  // one case per variant (all of them), reading the variant's fields by name
  function isPersonal(payer: Payer): Bool {
    match (payer) { CUSTOMER => true, COMPANY { billingEmail } => billingEmail == null }
  }
}
```

- A union is a value type: usable like a value object (fields, `owns`, parameters, payloads, shared contexts).
  Variants hold value fields and invariants (seeing their own fields); entities and aggregates are not allowed.
- A union whose variants hold no fields is a closed set of values: write an `enum` (M026, a warning; with `by name:
  Enum`, use the enum itself).
- In invariants, `payer.kind` compares with `Payer.COMPANY` (or the bound enum's values); variant fields are not
  accessible from outside the union.
- `match (payer) { CUSTOMER => …, COMPANY { name } => … }` has one case per variant, each once, and gives a value of
  one type; a case names the fields of its variant it reads.
- Value objects and unions may be recursive (a tree, an expression) when every value has a finite form: the cycle
  passes through an optional field (`?`), a list that may be empty (`[0..*]`), or a union with a variant out of it
  (`union Expr { lit { value: Int } not { operand: Expr } }`). Otherwise, and for any cycle through an entity or an
  aggregate, it is M012. The generated types, equality and checks handle nesting, and the contract tests draw nested
  values up to a maximum depth (see [Generated tests](#generated-tests)).

For fields that only some variants carry, or distinct reasons for absence, see
[Optional and limited values](#optional-and-limited-values) (`dt guide optional-values`).

<!-- topic: shared -->
### Shared contexts

```dt
// common/context.dt
shared context Common "共通" { // shared kernel: usable by simple name from every context
  terms {
    currency: "通貨"
  }
  enum Currency { JPY USD }
  value Money {
    amount: Decimal
    currency: Currency
  }
  primitive EmailAddress: String { value.matches("^[^@\s]+@[^@\s]+$") }
}
```

- `Money` and `Common.Money` both work in other contexts. A context's own element with the same name wins (M014 warning).
- A shared context holds only domain primitives, enums, value objects, unions, field sets and terms, and depends only on
  shared contexts. Its `terms` apply to fields of every context that has no term of its own for the name.

<!-- topic: field-sets -->
### Field sets

Fields that several aggregates, entities, value objects or events have for the same domain reason are written once as
a field set and taken on with `with`.

```dt
// common/tenancy.dt
shared context Common {
  /// 契約者（テナント）。業務データはテナントごとに分かれる。
  primitive TenantId "テナントID": UUID
  fields Tenanted "テナント所属" { // a field set: plain fields only
    tenant: TenantId "テナント"
  }
}
```

```dt
// expenses/expense.dt
context Expenses "経費" {
  id ExpenseId "経費申請ID": UUID
  id StaffId "職員ID": UUID

  /// 規程により、申請の受付には実施者を記録する。
  fields Performed "実施記録" {
    performedBy: StaffId "実施者"
  }

  aggregate Expense "経費申請" with Tenanted { // tenant first, then its own fields
    id: ExpenseId
    applicant: StaffId "申請者"
    approver: StaffId? "承認者"
    invariant notSelfApproved "申請者は承認できない" { approver != applicant }

    create command submit(id: ExpenseId, applicant: StaffId "申請者", performedBy: StaffId "実施者") "申請する" // by proxy, too
      changes id = id, applicant = applicant, tenant // a field it makes exist; its value left open
      emits ExpenseSubmitted
    command approve(approver: StaffId "承認者", approvedAt: Timestamp "承認日時") "承認する"
      changes approver
      emits ExpenseApproved
  }

  event ExpenseSubmitted "申請受付" with Tenanted, Performed {
    expenseId: ExpenseId
  }
  event ExpenseApproved "承認" with Tenanted {
    expenseId: ExpenseId
    approver: StaffId "承認者" // a business role, named by the role
    approvedAt: Timestamp "承認日時" // when it happened in business terms
  }
}
```

- `fields Name "label" { ... }` holds plain fields, written like any other field (type, multiplicity, label, `///`).
  No `owns`, `references`, invariants, `with` or `id` inside (M016).
- `with A, B` after the name and label of an `aggregate`, `entity`, `value` or `event` (only those, M016). A field set is
  referenced like a type: by name in its own context and from shared contexts, as `Context.Name` otherwise.
- The fields come first, in the order of `with`, and then count as the element's own: invariants see them, and an
  aggregate's states share them. A name may come from one place only, the element or one of its field sets (M016).
- The identity of aggregates and entities is never a field set: every aggregate and entity declares `id` itself (M013).
- A command's event should say which aggregate it is about: it needs a field of the aggregate's ID type, its own or
  from a field set (M017 warning). An event emitted by several aggregates needs the ID type of each (optional fields
  count).

<!-- topic: fields -->
### Domain fields and technical fields

Write a field in the DSL when **domain experts talk about it, or a business rule (an invariant, a transition, a
command's decision) refers to it**. A field that is neither is technical: leave it out of the DSL and of the generated
code, and add it in your own code around the generated types (see [Technical metadata](#technical-metadata)).

- **Required by the kind of element** (the ID of an aggregate or entity): enforced by the language (M013), not a field
  set.
- **Chosen for some elements** (a tenant, a recorded performer): a field set and `with`.
- **Technical**: event ID, the time the system recorded something (`recordedAt`), optimistic-lock `version`,
  `createdAt` / `updatedAt`, correlation / causation IDs, the system's acting account, schema versions.

Two cases look alike but are not:

- **When**: the time something happened in business terms is domain — rules refer to it ("within 30 days of
  confirmation"). Name it by its meaning (`confirmedAt: Timestamp "確定日時"`). If every event is to carry its business
  time, say so with a field set: `fields Occurred { occurredAt: Timestamp "発生日時" }`. The time the system recorded it
  is technical. The two differ with late entry, offline work and imports.
- **Who**: a business role (approver, person in charge) is domain — rules refer to it ("the applicant cannot
  approve"). Name it by the role (`approvedBy: StaffId "承認者"`), usually passed from the command's parameters to the
  event. If regulations require recording the performer of every operation,
  `fields Performed { performedBy: StaffId "実施者" }`. The login account, service account or IP address is
  technical; it differs with proxy entry and batches.

<!-- topic: names -->
### Names (labels and descriptions)

```dt
// billing/context.dt
/// 注文への請求と支払いを扱う。
context Billing "請求" {
  terms { // field / parameter names, defined once per context
    /// 請求書が支払われた日時。
    paidAt: "支払日時"
  }
}
```

```dt
// billing/invoice.dt
context Billing { // other files open the context without a name
  id InvoiceId "請求書ID": UUID

  /// 注文1件に対する請求。
  aggregate Invoice "請求書" { // declarations: a string after the name
    id: InvoiceId
    references order: Sales.OrderId -> Sales.Order "請求対象" // an inline label on a field
    owns amount: Money "請求金額"
    state Open "未払い"
    state Paid "支払済み" {
      paidAt: Timestamp // → 支払日時 (from terms)
    }
    invariant positive "金額が正" { amount.amount > 0 }
    create command issue(id: InvoiceId, order: Sales.OrderId, amount: Money) "請求書を発行する"
      -> Open
      changes id = id, order = order, amount = amount
    command pay(at: Timestamp "支払日時") "支払う"
      Open -> Paid
      changes paidAt
      emits InvoicePaid
  }
  enum InvoiceKind "請求区分" { Regular "通常" Refund "返金" }
  event InvoicePaid "支払完了" {
    invoiceId: InvoiceId
    paidAt: Timestamp
  }
}
```

- Declarations (context, id, primitive, verified, enum and its values, value, union and its variants, entity,
  aggregate, state, function, command, invariant, event, error) take an optional string label after the name.
  A function label goes before its parameter list. A command label follows its parameter list.
- A field or parameter is named by, in order: its inline string → the context's `terms` → the name of its type
  (for `references`, the target aggregate) → the English name.
- `///` lines directly above a declaration or term are its description: a short statement of what the element is.
- A context's description is written once. When a context is split across files, a `///` above `context X` in a second
  file is an error (M025) that names the first; merge the two into one.
- Labels appear in the Live View and as JSDoc in the generated TypeScript; identifiers and generated type names stay
  English.

<!-- topic: kinds -->
### Kinds of an aggregate

An aggregate whose kinds are fixed when it is made, and differ in fields, rules, commands or lifecycle, declares each
kind with `kind Name { … }` (ADR 0037). The aggregate is then a sum of its kinds with a common part: not inheritance.
A kind adds to the common fields, invariants and commands; it never overrides them.

```dt
// logistics/pickup-site.dt
context Logistics {
  id PickupSiteId: UUID
  primitive StoreCode: String
  primitive DockCount: Int { value >= 1 }
  event StoreRegistered {
    pickupSiteId: PickupSiteId
  }
  event CenterRegistered {
    pickupSiteId: PickupSiteId
  }
  event SiteSuspended {
    pickupSiteId: PickupSiteId
  }
  error DocksInUse

  aggregate PickupSite "集荷先" {
    id: PickupSiteId // common to every kind
    name: String
    state Active // states are common
    state Suspended
    initial Active // optional: a kind starts where its create commands end
    command suspend() // common: its outcomes are in every kind's `on suspend`

    kind Store "出荷店舗" {
      readonly storeCode: StoreCode // only in this kind; never changes
      closingTime: String
      create command registerStore(id: PickupSiteId, name: String, storeCode: StoreCode, closingTime: String) {
        outcome registered: -> Active
          changes id = id, name = name, storeCode = storeCode, closingTime = closingTime
          emits StoreRegistered
      }
      command changeClosingTime(newClosingTime: String) { // only for this kind
        outcome changed: Active -> Active
          changes closingTime = newClosingTime // its value: over the parameters and `before.x`
          ensures { after.closingTime.length > 0 } // a relation the result satisfies (`before.x`, `after.x`)
      }
      on suspend {
        outcome suspended: Active -> Suspended
          emits SiteSuspended
      }
    }

    kind DistributionCenter "配送センター" {
      dockCount: DockCount
      invariant fewDocks { dockCount <= 100 } // sees the common fields and this kind's
      create command registerCenter(id: PickupSiteId, name: String, dockCount: DockCount) {
        outcome registered: -> Active
          changes id = id, name = name, dockCount = dockCount
          emits CenterRegistered
      }
      on suspend {
        requires noOpenDocks { dockCount < 100 } else DocksInUse // after the common requirements
        outcome suspended: Active -> Suspended
          select { dockCount < 50 }
          emits SiteSuspended
        outcome deferred: Active -> Active
          select { dockCount >= 50 }
      }
    }
  }
}
```

`dt check` reports M070 for an active distribution center with `dockCount = 100`. `registerCenter`
can create that value, and `suspend.noOpenDocks` refuses it. The example leaves the next step open.

Choose by one question: **does it change during the aggregate's life?**

- It changes: a `state` (with the fields of that state).
- It is fixed at creation and the aggregate differs by it in fields, rules or commands: a `kind`.
- A value that varies (a payer, a payment method) and has no identity or commands of its own: a `union`.
- Kinds that share almost nothing (no common commands): separate aggregates, with a `fields` set for what they share.
- A classification that changes nothing else: a `readonly` enum field (M031 warns about kinds that declare nothing).

The rules (`dt check`; M030 errors, M031 warnings):

- **Fields.** A kind's fields exist in every aggregate of that kind. Its invariants, its commands and its `on` cases see
  the common fields and its own; the common invariants and commands see the common fields only (M010 names the kind
  of a field out of scope). A kind's field is named like no common field and no state's field (M002), and no field of
  an aggregate with kinds is named `kind`: that is the discriminator. A field every kind declares with the same type
  is common (M031).
- **The kind is fixed.** The create commands are declared in the kinds: the one that makes the aggregate fixes its kind.
  An aggregate with kinds has no common `create command`, and each kind has one when the aggregate has any. Nothing
  changes the kind. A business change of kind ends one aggregate and makes another (a `policy` may link them), or is a
  `state`.
- **States are common.** A kind starts where its create commands end (and in its `initial` states, if declared), and
  reaches the states its outcomes lead to: `dt show` lists them per kind. A state no kind reaches is M031.
- **A command of a kind** belongs to that kind only. Command names are unique in the aggregate.
- **A common command's behaviour is in exactly one place**: in the command (outcomes, or for an aggregate without
  states `changes` and `emits`) for every kind, or in an `on` case in **every** kind, the command then having none.
  Write it in the command when every kind does the same (`command suspend() { outcome suspended: Active -> Suspended }`);
  use `on` cases only when the kinds differ (other requirements, outcomes or events). Cases that are all alike are M031.
  Mixing the two, or a kind without its case, is M030: a new kind must decide every such command; nothing falls back to
  a common behaviour. The command's `requires` apply to every kind, before those of the kind's case.
- With kinds and states, commands name their outcomes (`outcome name: A -> B`), not the shorthand `A -> B`.
- Without states, a kind's commands use the form of an aggregate without states (`changes`, `emits`).

A union of states with optional fields guarded by a classification (`!(type == SiteType.STORE) || storeCode != null`)
is the shape of kinds: M031 says so.

**Generated code.** The aggregate is a union of its kinds (`StorePickupSite | DistributionCenterPickupSite`), each of
its kind–state types (`StoreActivePickupSite`, …) with `kind` and `state`; `ActivePickupSite` is the union per state,
`PickupSiteCommon` the common fields. `isStorePickupSite` narrows by kind. A command of a kind takes only that kind's
aggregate, and the decision of a create command names its kind in `set` (`{ kind: 'Store', … }`). A common command
decided in the kinds' `on` cases has one decision function per kind, and its result is that of the input's kind:

```ts
// your code: a common command decided per kind
suspend: Logistics.decideSuspendPickupSite({
        Store: (site) => ok({ suspended: { set: {}, events: { 'Logistics.SiteSuspended': suspended(site) } } }),
        DistributionCenter: (site) => (site.dockCount < 100 ? decideCenter(site) : err({ type: 'Logistics.DocksInUse' })),
    }),
```
 A command called
through `anyStatePickupSiteCommands` on an aggregate of a kind that does not have it returns `CommandNotForKind` (it
never passes: the kind is fixed), apart from `CommandUnavailable` for a state (it may pass later). Through the
command's own type, another kind is a caller's bug and throws. See [Bound command constructors](#bound-command-constructors).

Each `outcome` has a stable name, source states, one target state, and its own `changes` and `emits`. If a command has
multiple outcomes from the same source (or several create outcomes), each needs `select { Boolean expression }`.
Replace the command's entire tail after its signature and optional label with the braced body. Put existing
`requires` clauses first, then an outcome for every source group and target, including transitions with a single
target. Move each applicable `changes`, `emits` and `ensures` clause into its outcome. An event with `when` goes
only in the matching outcomes and drops its `when`. Put any `errors` last inside the braces.

M029 in `dt check --for-generation` prints one replacement body per command with a choice of targets. Fill in
each `…` in its `select { … }` blocks with the condition for that outcome. For an aggregate without kinds, add
the suggested `initial` declarations. These include each state where a create command ends and any source state
that the converted command needs to accept without a path from a starting state.
When the source and target sets match and the command should keep its state, write one transition per state
(`Issued -> Issued, Paid -> Paid`). With kinds, M030 gives the named-outcome conversion.
A decision that depends on an external system can use `select "decision" @externalCheck("why it is external")`; the application must supply that
check. An unexpressed `select`, `requires`, or `invariant` appears as a warning in `dt check` and blocks
`dt check --for-generation` unless annotated with `@externalCheck`. An annotated external check is reported as an
information-level obligation during the generation check. The State View can filter by kind and marks each outcome's selection status. `dt show` lists
the valid states and named outcomes per kind; restored data and migrations remain the application's responsibility.

<!-- topic: expressions -->
### Invariant expressions

- Literals: `true`, `false`, `42`, `-1`, `3.14`, `"text"`; enum values `CancelReason.Other`.
- Field paths: `note`, `item.quantity`, `amount.amount`.
- Outcome contracts (design D): `changes x` lets an outcome change `x` without saying to what; `changes x = expr`
  gives its value, over the parameters (bare) and `before.x`; an unlisted field is unchanged. An outcome lists every
  non-optional field it makes exist (all of them on create, those new in its target state on a transition), with or
  without a value (M021). `ensures { … }` after
  `changes`/`emits` states a relation the result satisfies, over the parameters, `before.x` and `after.x`; an
  equality that determines a field alone belongs in `changes x = …` (M021). `emitted.Event.field` reads an event payload
  in `ensures`; its branch narrowing and multiplicity follow the rules below. A create has no `before`. The
  generated `check<Command>Ensures` checks a result against them, and the fields left unchanged
  ([Generated checks](#generated-checks)).
- Matching the aggregate's state: `match (before) { Draft => …, Confirmed { confirmedAt } => … }` in `changes x = …`
  and `ensures` has one case for each source state of the outcome (of the command, in the shorthand form), and
  `match (after) { … }` in `ensures` one for each target state. `match (this) { … }` does the same where the rule is
  about the aggregate as it is: in `requires` and `select { … }` one case for each source state of the command (of the
  outcome, for `select`), in an invariant of the aggregate one for each of its states. A case names the fields it
  reads, as a union's case does: its state's and the common fields (`Cancelled { reason } => reason != ""`); in a case,
  the subject is in that state, so a `match` on it inside the case has that one state. `before` and `after` are of one
  transition: in a case of one, the other is narrowed with it. With `Draft -> Draft` and `Confirmed -> Confirmed`,
  `match (after) { Confirmed => match (before) { Confirmed => … }, Draft => … }` has only `Confirmed` for `before`
  there, and `before.confirmedAt` is readable. A case for a missing state, a state that is not among them, or one named
  twice, is M009, as is a case of another type than the others. State names are match cases, not values to compare
  with `.state`: use `match (before) { Draft => …, Paid => … }`.
  ```dt
  invariant reasonGiven { match (this) { Draft => true, Confirmed => total > 0, Cancelled { reason } => reason != "" } }
  command cancel(why: String, at: Timestamp) {
    requires notLate { match (this) { Draft => true, Confirmed { confirmedAt } => confirmedAt <= at } } else TooLate
    outcome cancelled: Draft | Confirmed -> Cancelled
      changes reason = why, total
      ensures { match (before) { Draft => after.total == 0, Confirmed { total } => after.total == total } }
  }
  ```
  A bare `changes x` requires a value for `x` but does not say which value; a wrong value passes generated checks unless
  an invariant or an `ensures` rules it out. `emits E` requires the event but says nothing about its payload;
  `ensures { emitted.E.field == … }` does. When a value follows from the parameters and `before` alone, write it in
  `changes x = …`; when the application is meant to choose, say so in the `///` description.
  In `ensures`, `emitted.Event.field` is the payload of an event named by that outcome's `emits`. For branch-specific
  events, `match (after)` narrows target states, `match (before)` narrows source states, and a kind case narrows kinds.
  A named outcome's own `ensures` already has that outcome's event set; use separate named outcomes for different
  source-specific event sets. `E` is a single event, `E?` an optional event, and `E[0..*]` / `E[1..*]` lists of events.
  For `E?`, see `dt guide optional-values`; lists support list operations such as `.every` and
  `.length`. Reading an event that is not available there is M001; its hint lists readable events and where the
  requested event is emitted.
  With kinds ([Kinds of an aggregate](#kinds-of-an-aggregate)), the cases may name the kinds instead (one for each
  kind of the command, or of the aggregate in its invariants), reading the kind's fields: `match (this) { Store
  { hours } => hours > 0, Center => true }`. A `match` names states or kinds, never both (M009): to choose by both,
  match on one inside a case of the other. The aggregate is one of the (kind, state) pairs it can be in there, and a
  case keeps the pairs of its state or kind: a common command decided in `on` cases is, for each kind, in the source
  states of that kind's case (a Store resuming from `Paused`, a Center from `Active`: `match (this) { Store => match
  (this) { Paused { reason } => … }, Center => … }`); in an invariant of the aggregate, each kind is in the states it can
  reach.
- `emitted` is the events of the one successful outcome. It is available only in `ensures`: not in `changes`,
  `requires` or invariants (M001). Write `emitted.OrderConfirmed.confirmedAt`, using `Context.Event` for an event from
  another context. `emitted` cannot be a lambda parameter or binding (M021), field or command parameter (M030).
- `this` is only a `match` subject or the argument of a function that takes the aggregate (see below): elsewhere the
  fields of the aggregate are read by name, and `this.x` is M001 (write `x`); `this` alone is M009. It is not in scope
  in `changes x = …` (write `before`) and `ensures` (write `before` or `after`; a create has only `after`), in the rules
  of a `create command` (there is no aggregate yet) or in an invariant of one state or kind (it holds in that one; read
  its fields by name): M001. A binding named like a parameter of the command, which it would hide, is M019. `this` is
  reserved: no field of an aggregate and no parameter of its commands is named `this` (M030), and no lambda parameter or
  binding (M021). `before`, `after` and `emitted` cannot name lambda parameters or bindings in contracts (M021).
- Functions: `function name "label"(p: T, …): R { expr }` in a context is a pure function of its parameters, called as
  `name(args)` from the expressions of its context and, when the context is shared, of every context. A function
  cannot call itself, directly or through others (M032). Functions are declared in a context, not inside an aggregate.
- The label is optional. For a fixed value, declare a function without parameters, such as
  `function maxRevisions "Limit of revisions"(): Int { 6 }`.
  Call `maxRevisions()` in model expressions. TypeScript can import it from the generated context module.
- Functions of the aggregate: a parameter may be an aggregate of the function's context (`o: Order`), so that a rule
  about the aggregate's states is written once and called from wherever the aggregate is in scope:
  ```dt
  function isOpen(o: Order): Bool { match (o) { Draft => true, Confirmed => true, Cancelled => false } }
  aggregate Order {
    …
    invariant closedHasNoTotal { isOpen(this) || total == 0 }
    command cancel(why: String) {
      requires open { isOpen(this) } else TooLate
      outcome cancelled: Draft | Confirmed -> Cancelled
        changes reason = why
        ensures { isOpen(before) && !isOpen(after) }
    }
  }
  ```
  The argument is the aggregate itself, by its name: `this` (in `requires`, `select { … }` and the aggregate's own
  invariants, where it may also be a function's argument), `before` / `after` (in `changes x = …` and `ensures`), or an
  aggregate parameter of the calling function; never an ID of one it references, a value or another aggregate (M032).
  The aggregate is not a value: no element of a list, case of `match` or branch of `? :` gives it (M009), so
  `isOpen(match (after) { … => before })` is written as a `match` around the calls. The caller
  may have narrowed it to some states (`requires` of a command from `Draft | Confirmed`). In the function, the
  parameter is the aggregate in any of its states and kinds, since the function does not know where it is called:
  `match (o) { … }` has a case for every state (or every kind, then nested over the states), with the bindings and
  narrowing of `match (this)`; `o.x` reads a field every state and kind has (the common ones), anywhere in the body,
  and a field of some states only in a case of `match (o)` (`o.x` there, or bound: `Confirmed { confirmedAt } => …`);
  elsewhere it is M001, which names the cases that have it (and says so when every state has it, with different
  types). `this` is not in scope in a function (M001: write the parameter). An aggregate
  parameter is one aggregate of the function's context: a list or an optional one, and one of another context, are
  M032, and so is a function that returns an aggregate. Lambda parameters and bindings may hide it as they hide other
  parameters, and a `match` binding named like a parameter is M019. A function's name is unique among the functions
  and the elements of its context, and its parameters' names among them (M002).
- Lists: `[a, b]` and `[...xs, x]` (values of one type), `c.map(x => value)`, `c.filter(x => condition)`,
  `c.sum(x => number)` and `c.sum()` (an Int, or a Decimal of the values' scale): `total == lines.sum(l => l.price *
  l.quantity)`, `[Status.Open, Status.Held].includes(status)`.
- Arithmetic: Int `+ - *`; Decimal `+ - * /`; an Int with a Decimal is a Decimal, and a domain primitive gives its
  base type. `+ -` keep the larger scale of their operands and `*` adds them (`Decimal(2) * Decimal(2)` has four
  digits after the point). `/` rounds half-even to the larger declared scale of its operands (`Decimal(2)`: two digits
  after the point; a literal has the digits written), so `/` needs `Decimal(n)` operands, and its divisor must be shown
  non-zero where it is divided by (`days != 0 && total / days <= 10.00`). Int has no `/`.
- Rounding: `x.round(n)` rounds a Decimal half-even to `n` digits after the point (`n` an Int literal from 0 to 30):
  `(hours * rate).round(2)`, `0.125.round(2) == 0.12`. A Decimal of more digits than a declared `Decimal(n)` holds
  (a field in `changes x = …`, a function's result or argument, an element of a list; a domain primitive over
  `Decimal(n)` holds as many) is an error (M009) until it is rounded; fewer digits widen, and comparisons across
  scales need no rounding. A literal has the digits written: `1.50` does not fit a `Decimal(1)`. `? :`, `first`, `??`, a list
  literal and the cases of `match` have the larger scale of their values (an Int has none): `c ? 0 : 1.234` is a
  three-digit Decimal.
- Operators, loosest first: `test ? a : b` (a value or a condition by case; a range bound holds one only in
  parentheses), `??`, `||`, `&&`, `== != < <= > >=`, `x in 1..9`, `+ -`, `* /`, `!`. An implication "if A then B" is
  `!(A) || B`.
- For comparison, access and branch results with optional values, see
  [Optional and limited values](#optional-and-limited-values) (`dt guide optional-values`).
- Methods: on a list `c`: `c.length`, `c.every(x => …)`, `c.some(x => …)`, `c.unique()`,
  `c.unique(x => key, …)`, `c.includes(x)`; on a string `s`: `s.length` (in code points), `s.matches("regex")`; on a
  Decimal `x`: `x.round(n)`.
- `c.unique()`: the elements of a collection are distinct. With keys, `lines.unique(l => l.sku)` means no two
  elements have the same key, and `confirmations.unique(c => c.scenario, c.reviewer)` that no two have the same
  combination of keys. A key cannot be optional (M009); to include an optional field, group the keys into a value
  object and use it as the key.
- `c.includes(x)`: `x` is an element of `c`. A subset is written with `every`: `required.every(s => confirmed.includes(s))`.
- Equality — `==`, `!=`, `unique` and `includes` compare alike: primitives and domain primitives by value, enum
  values by name, value objects and owned entities by all their fields (an entity's `id` among them), references
  (IDs) by value, union values by discriminator and fields. To compare entities by identity, compare their IDs:
  `a.id == b.id`, `lines.unique(l => l.id)`, `lines.some(l => l.id == line.id)`. Before language version 1
  (`"language"` in `domaintrail.jsonc`), entities compared by `id`: `dt migrate domain` rewrites such a model's
  entity comparisons to the `id` forms once and records version 1, so a later run leaves `a == b` as written.
  Both sides must be of the same type (domain primitives also compare with literals, and over `Int` or `Decimal` with
  `.length`, also in `<`, `<=`, `>`, `>=` and ranges). Collections cannot be operands of `==` or `!=`.
- An invariant must be a Bool expression. `dt check` checks only its type; whether a value holds it is checked by the
  generated check functions (`checkConfirmedOrder`, see [Generated checks](#generated-checks)), with exactly these
  semantics.
- A constraint the DSL cannot express needs a label or `///` description (M018) and an explicit reason for an external
  check before generation: `invariant uniqueEmail "メールアドレスは顧客ごとに一意" @externalCheck("顧客ストア全体を照会する")`.
  `dt check` warns about an unannotated natural-language rule; `dt check --for-generation` rejects it. The annotation
  records the obligation, and generated contract tests require the supplied check. In a domain primitive, the
  invariant's name joins the invariants of `Invalid<Name>`.
- `count`, `exists`, `length`, `matches`, `all`, `any`, `unique` and `contains` are also usable as field and parameter
  names; followed by `(` they are the functions.

#### Choosing a result with conditions

Use `test ? yes : no` for one Bool condition and two results. Use `first` for several conditions tried in priority
order. Use `match (subject)` when cases enumerate the alternatives of an enum, union or aggregate. The cases of a
`match` are exhaustive and their order has no effect.

```dt
// review/priority.dt
context ReviewRules {
  enum ReviewResult { Blocked InvalidTransition Allowed }
  function review(blocked: Bool, revision: Int?, revisionMatches: Bool): ReviewResult {
    first {
      blocked => ReviewResult.Blocked,
      revision == null => ReviewResult.InvalidTransition,
      revision < 0 || !revisionMatches => ReviewResult.InvalidTransition,
      else => ReviewResult.Allowed
    }
  }
}
```

`first` evaluates only the result of the first true condition, or the `else` result if every condition is false.
Conditions may overlap. For how `first` handles an optional value such as `revision`, see `dt guide optional-values`.
Results join types by the same rules as nested `? :` expressions. Write at least one
condition, exactly one final `else`, and commas between branches. A trailing comma is optional.

`dt check` reports malformed branch lists as SYNTAX and a condition of another type than Bool as M009.
It warns under M009 once per `? :` chain with a `first` example, and when a branch repeats a previous condition,
has a literal `false` condition, or follows a literal `true` condition. These warnings leave the exit code unchanged.
`@equivalentMutation` on a `first` branch is an M009 error.

#### Constant conditions

`dt check` reports types whose constraints cannot hold together (M061), conditions that are always true or
always false where they run (M062), and function parameters the body never reads (M063). For example,
`s >= 80 || s < 80` is always true. In `first { s >= 60 => high, s >= 90 => top, else => low }`,
the second test runs only with `s < 60`.

The warning points to the smallest part that settles the result and names the constraints, earlier
tests or match cases it needs. In `p && g < g`, it points to `g < g` and says
`Condition 'g < g' is always false here. Both operands are 'g'.`
When several operands are needed, as in `s >= 80 || s < 80`, it points to the smallest chain
containing them and names only the operands needed for the proof. This also applies inside negation
and in `? :` and `first` tests.
A Boolean literal gets a warning when it settles a chain, such as `false` in `p && false`.
Required match cases and guards required for type narrowing or division stay in place.
A compound condition can retain a required guard and still get a warning on a redundant operand.
The check reports a function that is constant for all its arguments in the function body. It can also warn
at a call whose result is settled by its particular arguments or the preceding tests. If `pos(x)` tests
`x > 0`, the warning for `p || pos(5)` points to `pos(5)` and explains why the call returns true
for that argument. The check follows a bounded
number of calls and reports only results its interval and finite-value analysis can prove. A shifted boundary,
such as `>` in place of `>=`, can still describe a valid condition. Cover that boundary with tests and
[mutation testing](#mutation-testing-with-dt-mutate).

The rules of a command are also checked together. `dt check` uses its parameter and field types, the invariants
of the aggregate, kind and source state, and requirements in the order the generated constructor checks them.
Type constraints include collection bounds and invariants of present value objects and entities, including nested
fields within the proof budget. Union variant invariants and list element invariants are outside this proof.
It reports a command that always refuses at the requirement that completes the contradiction (M064).
For each result, it uses its `select` condition, values given by `changes`, and fields carried over from the source
to check whether the result can satisfy its invariants (M065) and `ensures` (M066). For example, a create command
with `changes quantity = 0` conflicts with `invariant positive { quantity > 0 }`. A field listed in `changes`
without a value and an emitted event's payload are unknown. The diagnostics name the kind and source state when
the proof applies only there. A shared assignment or contract that breaks the same rule across several results
gets one diagnostic.

M067 warns when a requirement cannot refuse in any kind or source state where it applies, or when an
outcome cannot be selected from any of its kinds or source states. A requirement in an `on` case is checked
across the sources of that case. A requirement can return true in some states and still matter in others.
If the check cannot prove the rule redundant for every applicable combination, it leaves it alone.

A choice boundary can admit two outcomes (M068) or leave an admitted input with no outcome (M069).
For example, `score >= 80` and `score <= 80` both select at `score = 80`. The check verifies the full input
and shows the values used by the rules it checked, with parameters before source fields. It shows the source
state or kind when that part of the source varies across the command. An earlier requirement with
`score != 80` prevents that overlap. A declared or external check
that could rule out a witness leaves the choice undecided, as does an input constraint whose expansion exceeds
the proof budget. The witness search can build scalar inputs, including canonical temporal values, records, and
empty lists where allowed. It skips overlap and gap warnings when a required input needs a union variant or a
nonempty list. For `Decimal(n)`, candidates respect the declared scale. For unscaled `Decimal`, the search tries
written bounds and neighbours one decimal place finer than the written bounds, up to 60 fractional places.
The bounded search samples these candidates, so a satisfiable gap or overlap can still escape detection.

<!-- topic: optional-values -->
### Optional and limited values

**Should two optional values match?** Use `left == right` for compatible types, including when only one operand
is optional. `x != 3` is true for an absent `x`.

| `left` | `right` | `left == right` |
|---|---|---|
| `3` | `3` | `true` |
| `3` | `4` | `false` |
| `3` | absent | `false` |
| absent | `3` | `false` |
| absent | absent | `true` |

**Can a result be absent?** Give `null` as a whole `? :`, `first` or `match` branch result. At least one branch
must give a value that determines the type (M009). Declare the function's result as `T?`.

**How do I clear an optional field?** Write `changes note = null`. The generated contract checks that `note` is
absent after the command succeeds. The field's type must end in `?`.

**How do I read a present value?** Guard field access, ordering comparisons and optional `match` subjects (M009).
Direct reads always require a presence check in the DSL, even when callers guarantee the value.
On the right of `&&`, `x != null` narrows `x` to its present type. `x == null` does the same on the right of `||`.
These guards also work for paths such as `before.note`. In `first`, later branches can rely on earlier conditions
being false. `?.` gives an absent result when its receiver is absent. `??` uses the fallback of a compatible type
only when the left side is absent.
A guard on `address?.city` narrows both `address` and `address.city`.

```dt
// inventory/optional.dt
context Inventory {
  function sameCount(left: Int?, right: Int?): Bool { left == right }
  function differsFromThree(x: Int?): Bool { x != 3 }
  function reportedCount(known: Bool, count: Int): Int? { known ? count : null }
  function hasText(x: String?): Bool { x != null && x.length > 0 }
  function textLength(x: String?): Int {
    first {
      x == null => 0,
      else => x.length
    }
  }
  value Address {
    city: String
  }
  function cityOrBlank(address: Address?): String { address?.city ?? "" }
  function hasCity(address: Address?): Bool { address?.city != null && address.city != "" }
}
```

**Does only one case carry a field?** An enum with a separate optional parameter leaves callers responsible for
pairing them. Here `-1` is an unreachable fallback if every `Recorded` call supplies the count.

```dt
// inventory/legacy-reading.dt
context LegacyInventory {
  enum ReadingKind { Recorded Pending Unavailable }
  function reportedCount(kind: ReadingKind, count: Int?): Int? { kind == ReadingKind.Recorded ? (count ?? -1) : null }
}
```

Use a union for the input or event payload. Only `Recorded` carries a `count`, and `match` binds it as an `Int`.

```dt
// inventory/reading.dt
context Inventory {
  union Reading {
    Recorded {
      count: Int
    }
    Pending
    Unavailable
  }
  function countFromReading(reading: Reading): Int? {
    match (reading) { Recorded { count } => count, Pending => null, Unavailable => null }
  }
  function needsRetry(reading: Reading): Bool { reading.kind == Reading.Pending }
}
```

**Does the reason for absence matter?** Give each reason its own variant. In the example, `Pending` and
`Unavailable` both lack a count, and `needsRetry` returns true only for `Pending`.

**Must a number stay in range?** Use a domain primitive when construction must reject values outside the range.
When judging stored counts that may be missing or out of range, keep the input as `Int?` and name the Bool rule.

```dt
// inventory/count.dt
context Inventory {
  primitive StockCount: Int { value in 0..100 }
  function isUsableCount(count: Int?): Bool { count != null && count in 0..100 }
}
```

<!-- topic: enum-and-grouped-matches -->
### Enum matches and grouped cases

`match` takes a non-optional enum value. Use bare case names and name every enum value exactly once. The cases
must give compatible types. There is no default case, so adding a value requires deciding what it does in each
match. For guarding an optional subject (M009) and modeling cases that carry fields, see
[Optional and limited values](#optional-and-limited-values) (`dt guide optional-values`).

```dt
// review/action.dt
context Review {
  enum Action { Approve Revise Withdraw Resume MergeQueue }
  function blocked(action: Action): Bool {
    match (action) { Withdraw | Resume | MergeQueue => false, Approve | Revise => true }
  }
  function canProceed(action: Action, ready: Bool, note: String, score: Int): Bool {
    !blocked(action) && ready && note != "" && score >= 0
  }
}
```

Use `|` to group alternatives that give the same result. Groups work for enum values, union variants, aggregate
states, and aggregate kinds. Only a single union variant, state or kind can bind fields, as in
`Held { code } => code`. Write separate cases to bind fields. A grouped state or kind case keeps the aggregate in
any of the named (kind, state) pairs. A field available in all those pairs can still be read through the subject,
for example `before.x` or `o.x`.

Generated TypeScript throws an `Error` if an evaluated match receives an undeclared enum value or union variant.
A match over multiple possible aggregate states or kinds also throws for an unexpected state or kind. The error
names the matched type and gives the unexpected value or discriminator in abbreviated form.

Check stored text at the boundary with the generated `isAction` before calling `blocked`. If an invalid value
gets through to the match, it throws.

```ts
import { Review } from './generated/domain/index.js';

function blockedFromStorage(stored: string): boolean {
    if (!Review.isAction(stored)) throw new Error(`Unknown stored action: ${stored}`);
    return Review.blocked(stored);
}
```

When storage uses a different spelling, map it explicitly before checking the value:

```ts
const storedActionNames = new Map<string, Review.Action>([['merge-queue', 'MergeQueue']]);

function blockedFromLegacyStorage(stored: string): boolean {
    return blockedFromStorage(storedActionNames.get(stored) ?? stored);
}
```

If unknown inputs need a result in the model, declare a case such as `Unknown` and map external inputs to it
at the boundary.

<!-- topic: requires -->
### Command requirements

`requires` states when a command is accepted. Like an invariant it is a Bool expression, written after the
transitions, any number per command; `else` names the error the command returns when it does not hold:

```dt
// review/review.dt
context Review {
  id ReviewId: UUID
  id PersonId: UUID
  value ApprovalPolicy {
    approvers: PersonId[1..*]
  }

  aggregate Review "レビュー" {
    id: ReviewId
    policy: ApprovalPolicy
    state Reviewing {
      openBlockers: Int
    }
    state Escalated {
      openBlockers: Int
    }
    state Accepted {
      acceptedBy: PersonId
      /// All the scenarios the policy requires are confirmed.
      invariant fullyConfirmed "必要な確認がそろっている" @externalCheck("レビュー全体の確認記録が必要") // holds whenever the review is Accepted
    }

    command accept(person: PersonId) "受入"
      Reviewing | Escalated -> Accepted
      requires authorizedApprover "承認者である" { // depends on the parameters and the current state
        policy.approvers.includes(person)
      } else NotApprover
      requires noOpenBlocker "未解決の阻害がない" { openBlockers == 0 } else Blocked
      /// The reviewer's own sign-off is recorded outside this model.
      requires signedOff "本人の承認が記録済み" else NotSignedOff // not expressed in the DSL
      changes acceptedBy
      errors Conflict
  }

  error NotApprover
  error Blocked
  error NotSignedOff
  error Conflict
}
```

- **Invariant or requirement?** An invariant holds whenever the aggregate is in a state: it describes the state
  after a transition (an accepted review has all required confirmations). A requirement decides whether the command
  is accepted, from its parameters and the aggregate's current data (the person is among the approvers). If a
  condition reads "after the command, …", it is an invariant of the target state; if it reads "the command may run
  only when …", it is a requirement.
- **Not for application-level authorization.** Whether the logged-in user has a role is checked by the application,
  not the model. Only when the policy is part of the aggregate's state (its approvers) is it a domain precondition.
- **Scope**: the parameters; the aggregate's common fields (including those of field sets); and the fields that every
  source state of the command has, with the same name and type (with one source state, all its fields). A
  `create command` sees its parameters only, a command of an aggregate without states all its fields. Using another
  field is M010. Other aggregates cannot be referenced; pass what is needed as parameters.
- A parameter may not be named like a field its command's requirements see (M019), so that a name in `requires` has
  one meaning. Commands without `requires` are not affected.
- **By source state**: `match (this) { Draft => …, Confirmed { confirmedAt } => … }` has one case for each source state
  of the command, and a case reads the fields of its state by name (`confirmedAt <= at` only where it is confirmed);
  see [Invariant expressions](#invariant-expressions). With kinds, the cases may name the command's kinds instead, and
  in a kind's case the states are that kind's sources. A field of some source states only (M010) is read this way.
- Name the fields of errors after their source, as for events ([naming payload fields](#command-events), M022): the
  parameters and the aggregate before the command.
- `else Error` is required. The error joins the command's errors: it need not be listed in `errors` (listing it
  again is allowed), and several requirements may share one. An unknown error is M007.
- Requirement names are unique within the command (M002). Without an expression, a requirement needs a label or a
  `///` description (M018), like an invariant.
- They appear in the Live View (振る舞い tab) and as `@requires` JSDoc on the generated command type (see
  [Generated TypeScript](#generated-typescript)); the generated bound constructor checks them before calling your
  handler and returns the declared error. The bound constructor runs these checks before the handler; generated tests
  also compare the implementation with the generated requirement check.
- **When several requirements do not hold, the command returns the error of the first one in declaration order.**
  Order the requirements accordingly (the cheapest or most basic first); the generated tests expect exactly that
  error.
- Not supported: requirements for some source states only (split the command instead, or decide by
  `match (this) { … }` with `true` for the other states), and a generic `<Command>Rejected` error.
- `requires` and `else` are also usable as field and parameter names.

<!-- topic: policies -->
### Rules that depend on a policy

A policy is a rule the business may change: how many approvals a purchase needs, who may approve, how a credit score
is computed. There is no policy element; one question decides how to write a rule that depends on one:

**Must the rule keep holding after the policy changes?** An invariant holds at all times, so an invariant over a
policy kept outside the aggregate would make existing aggregates invalid as soon as the policy changes. If the rule
must hold for this aggregate from now on, fix the policy on the aggregate and write an invariant (1). If the policy
decides only whether a command runs, under the policy current at that moment, write a requirement (2). The choice
states whether a policy change affects existing data.

**1. Policy fixed on the aggregate**: keep the policy as a value object in the aggregate, taken when the aggregate is
created, and write invariants over it. A later change of the policy applies to new aggregates only.

```dt
// purchasing/purchase-request.dt
context Purchasing {
  id RequestId: UUID
  primitive Count: Int { value in 0..100 }
  value ApprovalPolicy {
    requiredApprovals: Count
  }

  aggregate PurchaseRequest "購買申請" {
    id: RequestId
    policy: ApprovalPolicy // the policy when the request was submitted
    approvedBy: PersonId[0..*]
    state Pending
    initial Pending
    state Approved {
      invariant enoughApprovals { approvedBy.length >= policy.requiredApprovals }
    }

    create command submit(id: RequestId, policy: ApprovalPolicy)
      -> Pending
      changes id = id, policy = policy, approvedBy
    command approve(person: PersonId) {
      outcome pending: Pending -> Pending
        select {
          approvedBy.length + 1 < policy.requiredApprovals
        }
        changes approvedBy
      outcome approved: Pending -> Approved
        select {
          approvedBy.length + 1 >= policy.requiredApprovals
        }
        changes approvedBy
    }
  }
}
```

`requiredApprovals` may be an `Int` or, as here, a domain primitive over `Int` or `Decimal`: a domain primitive
compares with the numbers `.length` computes.

**2. The current policy decides only whether a command runs**: pass the policy as a parameter of the command and
state the condition with `requires`. Existing aggregates stay valid whatever the policy becomes.

```dt
// purchasing/supplier.dt
context Purchasing {
  id SupplierId: UUID
  id PersonId: UUID
  value ApproverList {
    approvers: PersonId[1..*]
  }

  aggregate Supplier "取引先" {
    id: SupplierId
    state Candidate
    state Listed

    command list(person: PersonId, current: ApproverList)
      Candidate -> Listed
      requires authorized { current.approvers.includes(person) } else NotApprover
  }

  error NotApprover
}
```

**3. The policy picks a kind of rule**: an enum (or a union, when the kinds carry data) in the aggregate, and one
invariant or requirement per kind written `!(kind == …) || …`.

```dt
// purchasing/contract.dt
context Purchasing {
  id ContractId: UUID
  enum SignOff { Single Dual }

  aggregate Contract "契約" {
    id: ContractId
    signOff: SignOff
    signedBy: PersonId[0..*]
    invariant dualSignOff { !(signOff == SignOff.Dual) || signedBy.length >= 2 }
  }
}
```

**4. The policy is code** (scores, rule engines, pluggable strategies): declare the invariant or requirement without
an expression, with a label or `///` description. Your code passes its check to the generated `…With(checks)`
(`dt guide checks`), which can apply the policy.

```dt
// purchasing/credit-line.dt
context Purchasing {
  id CreditLineId: UUID

  aggregate CreditLine "与信枠" {
    id: CreditLineId
    state Open

    command extend(amount: Decimal)
      Open -> Open
      requires creditworthy "与信スコアが基準以上" else NotCreditworthy // scored by your code
  }

  error NotCreditworthy
}
```

- Arithmetic in expressions is supported: arithmetic operators and collection operations such as `.sum` and `.map` are
  available (see [Invariant expressions](#invariant-expressions)).
- Other aggregates cannot be read from an expression: the policy is a value passed in or kept, never looked up.
- **A rule across aggregates** is written as one of: the values it needs passed as parameters and checked with
  `requires` (2); the evidence of a check made outside the aggregate, a verified type (`dt guide verified`); a reaction
  to another aggregate's events, a policy (`dt guide reactions`); or a boundary drawn so that the data is in one
  aggregate.

<!-- topic: changes -->
### Command changes

`changes` lists the fields a command may change, after `requires` and before `emits`. What a command does to the
other fields follows from its transition:

```dt
// tickets/ticket.dt
context Tickets {
  id TicketId: UUID
  id PersonId: UUID

  aggregate Ticket {
    id: TicketId
    title: String
    note: String?
    state Open {
      assignee: PersonId?
    }
    state InProgress {
      assignee: PersonId
      startedAt: Timestamp
    }
    state Closed {
      closedAt: Timestamp
    }

    create command report(id: TicketId, title: String)
      -> Open
      changes id = id, title = title // a create lists every non-optional field; note starts as null
    command retitle(title: String, note: String?)
      Open -> Open
      InProgress -> InProgress
      changes title, note // common fields
    command assign(assignee: PersonId?)
      Open -> Open
      changes assignee // carried over from Open to Open, so listed to be changed
    command unassign()
      Open -> Open
      changes assignee = null
    command start(assignee: PersonId, at: Timestamp)
      Open -> InProgress
      changes assignee = assignee, startedAt = at // new in InProgress, so listed; the rest is kept
    command close(at: Timestamp)
      Open | InProgress -> Closed
      changes closedAt = at // new in Closed; assignee and startedAt are dropped
  }
}
```

1. Without `changes`, a command changes **no** common field (strict, like `emits`).
2. A state-specific field that both the source and the target state have, with the same name and type, is **carried
   over**: it keeps its value, unless it is listed in `changes`. `assignee` is carried over by `assign`
   (`Open -> Open`), not by `start`: it is `PersonId?` in Open and `PersonId` in InProgress.
3. The target state's other own fields are new: the outcome lists each non-optional one in `changes` (`startedAt`,
   and `assignee` in `start`), and an optional one it does not list starts as null. The source state's own fields
   that the target does not carry over are dropped.
4. A `create command` lists every non-optional field of the new aggregate in `changes`, `id` included: the common
   fields, those of its kind and those of its target state. `dt migrate domain` adds the missing ones.
5. Without states, a command changes only the fields in `changes`.
6. A field in `changes` is **given every time**. Write `changes assignee = null` when the outcome always clears
   an optional field. The TypeScript decision gives `undefined` in `set`, and the generated contract checks that
   the resulting field is absent. A command that changes a field only in some cases gives the old value in the others.
7. The unit is a top-level field: `changes items` for adding, removing or editing elements of `items`. A path into a
   field (`changes schedule.plannedDate`) is an error: a value is replaced whole, so `changes schedule` gives the
   whole new `Schedule`. When parts of a value change under different commands (`carryOver` moves only the planned
   date, `changePromise` both dates), they are not one value to this aggregate: make them fields of the aggregate,
   shared with a field set when several aggregates have them, and list the part that changes:

   ```dt
   fields Schedule "日程" {
     requestedDate: Date "指定日"
     plannedDate:   Date "予定日"
   }
   aggregate DeliveryRequest "配達依頼" with Schedule {
     id: DeliveryRequestId
     invariant plannedNotBeforeRequested { plannedDate >= requestedDate }
     command carryOver(newPlannedDate: Date) changes plannedDate
     command changePromise(newDate: Date) changes requestedDate, plannedDate
   }
   ```

   A field set holds no invariants (M016), so each aggregate states the rule between the two dates.

The generated decision of each command enforces these rules (see [Bound command constructors](#bound-command-constructors)).

- M021: the names are fields of the aggregate — common fields (also from field sets) or fields of its states — other
  than its identity; not on a `create command`. A state-specific field must be carried over by at least one outcome of
  the command (from a state that has it to one that has it, with the same type): in the other outcomes it is new in
  the target and set anyway, or not in the target and dropped, so listing a field that no outcome carries over would
  change nothing. `retitle` above may list `assignee` (`Open -> Open` carries it over); `start` may not.
  A path into a field (`schedule.plannedDate`) is reported with what to write instead (rule 7), in an outcome's
  `changes` too.
- A field is listed once (M002).
- `changes` is also usable as a field and parameter name.

<!-- topic: events -->
### Command events

`emits` is the exact list of the events a command emits **when it succeeds**; on failure (an error) it emits none.
Each entry is read like a field:

```dt
// work/work.dt
context Work {
  id WorkId: UUID
  id StepId: UUID

  aggregate Work {
    id: WorkId
    state Draft
    initial Draft
    state InProgress
    state Completed {
      completedAt: Timestamp
    }

    create command open(id: WorkId)
      -> Draft
      changes id = id
      emits WorkOpened // the new ID is a parameter
    command plan(steps: StepId[1..*])
      Draft -> Draft
      emits StepPlanned[1..*] // one per step
    command rename(title: String)
      Draft -> Draft
      emits Renamed? // not when the title is the same
    command start() Draft -> InProgress
    command progress(step: StepId, completedAt: Timestamp?) {
      outcome recorded: InProgress -> InProgress
        select { completedAt == null }
        emits StepRecorded
      outcome completed: InProgress -> Completed
        select {
          completedAt != null
        }
        changes completedAt
        emits StepRecorded,
              WorkCompleted
    }
  }

  event WorkOpened {
    workId: WorkId
  }
  event StepPlanned {
    workId: WorkId
    step: StepId
  }
  event Renamed {
    workId: WorkId
    title: String
  }
  event StepRecorded {
    workId: WorkId
    step: StepId
  }
  event WorkCompleted {
    workId: WorkId
    completedAt: Timestamp
  }
}
```

- `emits X`: **exactly one** `X`. `X?`: at most one. `X[0..*]`: any number. `X[1..*]`: one or more. `X[n..m]`:
  between `n` and `m` (the generated types check the cases before; other bounds are documented only).
- `emits X when Sources -> Targets`: the entry applies only to the outcomes that match — the command starts in one of the
  sources and ends in one of the targets. Either side may be left out (`when Confirmed ->`, `when -> Completed`), not
  both; each side may list states with `|`. A multiplicity comes before `when`: `ItemAdded[1..*] when -> Draft`.
  For example, a transition command with `Draft | Confirmed -> Cancelled` can write
  `emits OrderCancelled, RefundRequested when Confirmed ->`.
  Named outcomes already scope their own events, so `emits X when …` inside one is M028; use separate named outcomes
  when their event sets differ.
- The states of `when` must be sources (left) or targets (right) of the command's transitions, and the pattern must
  match at least one of its outcomes (M006). A `create command` has no source: only `when -> X`. Commands of an
  aggregate without states take no `when`.
- An event is listed once per command (M011). Generated `events` are keyed by qualified name (`'Sales.OrderPlaced'`),
  so a command can emit same-named events of different contexts. Event `type` tags are also qualified, including
  events stored or published outside the command result.
- The events of one command have **no order**: they are facts of one decision. With event sourcing, applying the
  events of one command must not depend on their order.
- **When the contract and the implementation disagree**, follow `@see` on the generated type to the declaration and
  decide from the business rule which side is wrong; fix that side. Never loosen or tighten the contract only to make a
  test, type or check pass. That includes removing a value or an `ensures`, changing `emits E` to `emits E?`, and adding
  a `requires`. If the business rule does not say which side is right, show a concrete case where they differ and ask;
  if the requester leaves it open, record that with `undecided` (`dt guide undecided`). Do not choose a side yourself.
  If following the contract would make the implementation do something wrong in business
  terms — emitting `Renamed` although the title did not change — the contract is what is wrong: write
  `emits Renamed?`. Never emit an event or set a field only to satisfy the types, and never leave out an event the
  contract requires.
- `when` is also usable as a field and parameter name.

**Naming payload fields.** Name the fields of events (and errors) after their source, so that the implementation does
not have to guess where a value comes from: a parameter (`step` above), a field of a parameter (`sku` from
`item: OrderItem`), or a field of the aggregate after the command (`completedAt` of `Completed`). A value computed in
the implementation (a total, the days overdue) needs no source. A field that has no source of the same name and type,
while some source has its type, is a warning (M022). For example, a command with a parameter `step: StepId` that emits
`StepRecorded { item: StepId }` should name the payload field `step`. Exempt are fields of the
aggregate's ID type (M017) and of type Int, Decimal or Bool (counts, sums and flags are mostly computed). Types match
by base type, optionality aside; a collection only a collection of the same element type. An error's sources are the
parameters and the aggregate **before** the command (its source states; none for a `create command`). A declarative
mapping (`emits X { a = b }`) is deferred (see ADR 0021).

<!-- topic: lifecycle-paths -->
### Lifecycle paths

M028 reports an error at each unreachable source state in a shorthand transition or a named outcome.
For each kind, `dt check` starts at both the declared `initial` states and the targets of create commands,
then follows all applicable transitions and outcomes with guards ignored. If several kinds fail at the
same source reference, the error lists those kinds together. A lifecycle without a known starting state
has no unreachable-source errors. To fix one, add the missing path or correct the command's source state.

M052 and M053 look for paths from creation separately for each kind. The search starts at the targets of create
commands, or at the declared `initial` states when creation is outside the model. A state with no outgoing
transition or outcome to a different state is terminal. M052 warns at each reachable state from which
the graph offers no path to a terminal state. M052 ignores `requires` and outcome selection conditions.
See M070 for modeled results that every command refuses.

Declare an aggregate-level `rule` to require commands on every path to a state. The list names one or
more commands, all of which must occur by the time the path enters that state.

```dt
// checkout/order.dt
context Checkout {
  id OrderId: UUID
  aggregate Order {
    id: OrderId
    state Draft
    state Authorized
    state Committed
    create command open(id: OrderId)
      -> Draft
      changes id = id
    command authorize() Draft -> Authorized
    command commit() Authorized -> Committed
    rule AuthorizedCommit "Authorize before committing" {
      requires Committed: authorize
    }
  }
}
```

Adding a command that goes directly from `Draft` to `Committed` produces an M053 error with the bypass
sequence, including `open`. The check ignores `requires` guards and outcome selection conditions. If the
graph has no bypass, every modeled path to the target includes the required command. A reported bypass
may be blocked by a guard. A graph path to a terminal state may also be blocked, so a clean M052 check
only establishes that the graph offers an exit.

M070 warns when an accepted command or create command can produce a concrete state value that every
command in that state refuses for all arguments. It checks types, applicable invariants, requirements,
outcome selection and declared changes for that step. It checks each kind separately and reports at
most one value per state and kind. The warning establishes the producing step from a valid input.
Earlier steps in the history can still be infeasible.

For example, if `recordCleanup` can enter `Cleaned` with `removed = false` and the only command there
is `finish` with `requires cleanedUp { removed }`, M070 names that value, `recordCleanup` and
`finish.cleanedUp`. Add a command that accepts the value or model the end as a separate state.
The check skips states with no commands. A command that stays in the state counts, and one with no
requirements accepts the value. An open assignment or an analysis that exceeds the proof
budget may leave the question undecided.

<!-- topic: pure -->
### Pure commands

A command is a **pure function** of the aggregate and its parameters: no I/O, no clock, no randomness, no generated
IDs. Whatever the decision needs comes in as a parameter — the new aggregate's ID (`open(id: WorkId)`), the time
(`at: Timestamp`), data of other aggregates. Loading, saving, publishing and calling other services happen around the
command, in your application code. This makes every command reproducible: the same inputs give the same aggregate
and events, so commands are tested without mocks.

A `create command` without a parameter of the aggregate's ID type is a warning (M020): it would have to make the ID
itself.

A check that needs more than the aggregate and the parameters — no other customer uses the email address — is made
before the command, and the command takes its evidence as a parameter: a verified type (see
[Verified types](#verified-types)).

#### Lint the domain layer

Set `generate.ts.domain` in `domaintrail.jsonc` to the handwritten domain glob(s), relative to the oxlint config that
extends the generated file. Put that config beside `domaintrail.jsonc` so the paths line up. In a monorepo, use paths
from that config's directory (for example `apps/shop/src/domain/**/*.ts` from a root config). `dt generate ts` writes
`<generate.ts.out>/oxlint.domain.json` only when `domain` is set to a non-empty glob or glob array; absent or `[]` opts
out silently. The file always goes to `generate.ts.out`, even when `dt generate ts --out` redirects generated TypeScript.
Keep generated output outside the domain globs or ignore it. Extend the file so the purity rules apply only to those files.
Existing project settings remain yours to maintain:

```jsonc
// .oxlintrc.json
{ "extends": ["./generated/domain/oxlint.domain.json"] }
```

For example, `{ "generate": { "ts": { "domain": "src/domain/**/*.ts" } } }`. The config forbids clock, randomness, I/O globals and imports outside the domain and
generated runtime; pass those values in as command parameters. `Date` is banned as a global, so even deterministic
`new Date(milliseconds)` and `Date.parse` are unavailable; pass a time value in instead. ESLint users can keep their equivalent local rules;
generated ESLint configuration is deferred.

<!-- topic: verified -->
### Verified types

Commands are pure, so they cannot check what lies outside their aggregate: an email address no other customer uses, an
address an outside service confirmed, a budget approved, stock reserved. A verified type is the **evidence that such a
check was made**: a value of a base type that only its factory makes. TypeScript rejects an unchecked base value
passed to a command parameter that expects the verification mark.

```dt
// purchasing/purchase-order.dt
context Purchasing {
  id PurchaseOrderId: UUID
  id BudgetId: UUID
  value Spend {
    budget: BudgetId
    amount: Money
  }
  /// 予算の残高で賄えると、発注のときに確かめた支出。
  verified CoveredSpend "予算内の支出" of Spend errors OverBudget
  /// 予算内と確かめたうえで、承認者の決裁上限以内と確かめた支出（両方の確認を持つ）。
  verified ApprovedSpend "承認済みの支出" of CoveredSpend for PersonId errors OverApprovalLimit, NotApprover

  aggregate PurchaseOrder "発注" {
    id: PurchaseOrderId
    spend: Spend // stored as the base type
    state Draft
    state Placed

    create command open(id: PurchaseOrderId, spend: Spend)
      -> Draft
      changes id = id, spend = spend
    command place(spend: ApprovedSpend) // both checks were made
      Draft -> Placed
      changes spend
  }

  error OverBudget
  error OverApprovalLimit
}
```

- `verified Name "label" of Base for Context? errors E1, E2`. The base is a value type: a primitive type, a domain
  primitive, an ID, an enum, a value object, a union, or another verified type — then the value carries both checks.
  Not an entity or an aggregate (M024).
- `for` names what the check needs besides the value: the customer to leave out (`for CustomerId?`: absent when a
  customer registers), a tenant, the approver. `?` makes it optional. It is a value type, not a verified one (M024).
  Without `for`, the check needs the value only.
- `errors` are the errors of the factory, not of the commands that take the value: `changeEmail` above returns no
  `EmailTaken`; the factory did, before the command.
- A verified type types **command parameters** (and the base of another verified type) only. It is the evidence of a
  check at one moment, so a field of an aggregate, entity, value object, union, field set, event or error stores the
  base type instead (M024, with the hint `store the base type 'Spend'`). A command stores a verified parameter in a
  field of the base type as it is.
- In invariants and requirements a verified value is a value of its base type (`requires` can compare
  `spend.amount`), and an event or error field of the base type takes its value from a verified parameter of the same
  name (M022).
- **Use it for a check you cannot compute again from the values at hand**, such as a check against another aggregate
  or an outside service. If you can compute the decision again, call a `function` in the command's
  [`requires`](#command-requirements).
- The command compares the evidence's subject with the aggregate's current data. For an approved target, write
  `requires sameTarget { approved == target } else TargetChanged`. The type carries the approved value and its mark.
  The value passed as `for` is available to the factory only.
- **Evidence of the moment, not a guarantee when the aggregate is saved.** Two customers registering the same address
  at once may both pass the check. Keep enforcing the rule where the data is stored (a unique index), and document it
  on the aggregate as an invariant without an expression (`uniqueEmail` above, in `dt guide aggregates`). For a
  contested resource such as a budget, a command that reserves the amount offers a stronger guarantee.
- `verified`, `of` and `for` are also usable as field and parameter names.

The generated code (`examples/shop`):

```ts
/**
 * 未使用のメールアドレス
 * 他の顧客に使われていないことを、登録・変更のときに確かめたメールアドレス。
 * A value of Common.EmailAddress for which MakeAvailableEmail made a check outside the aggregate. Evidence of a check made at that moment, not a guarantee when the aggregate is saved — keep enforcing it where it is stored (e.g. a unique index).
 * Make it with your `MakeAvailableEmail` factory; never `as AvailableEmail` outside it (see dt guide lint).
 * @see sales/customer.dt:5
 */
export type AvailableEmail = Common.EmailAddress & { readonly 'verified:Sales.AvailableEmail': true };

export type MakeAvailableEmail = (value: Common.EmailAddress, context: CustomerId | undefined) => Promise<Result<AvailableEmail, EmailTaken>>;
```

- The type is the base with a property of its own, one per verified type: a value of the base is not one
  (`Argument of type 'EmailAddress' is not assignable to parameter of type 'AvailableEmail'`), a value with another
  check is not one either, and a value with two checks has both properties. It is assignable to its base, so it is
  stored in a field of the base type without a conversion.
- The factory `Make<Name>` is async (the check reads repositories and services) and returns a `Result`: the value, or
  one of `errors` (`never` without `errors`, still a `Result`, so every factory is called the same way). Its second
  parameter is the context of `for`: required with `for X`, `X | undefined` with `for X?`, absent without `for`.
  With `for X?` the parameter is still required, and a call with no context passes `undefined` explicitly: were it
  optional, a call that forgot the context would compile, and the check would then not leave out the one it should —
  `changeEmail` would report a customer's own address as taken. The factory's JSDoc says so.
- **Two kinds of failure.** The errors of the `Result` are the domain's answers, those named in `errors`: the use case
  returns them, and its callers branch on them. A **rejected promise** means the check could not be made — the
  repository is down, the outside service timed out: not an answer of the domain, of open-ended kinds, and what to do
  with it (fail the request, retry) belongs to the application's edge, the HTTP handler or the job runner (below). Do
  not turn it into a domain error inside the factory or the use case. The same holds for policy handlers (see
  [Reactions to events](#reactions-to-events-policies)).
- **You write and test the factory**, including whether it performs the check. TypeScript checks for the mark alone.
  A cast can forge it, and copying an object with a changed field (`{ ...evidence, head: other }`) keeps the mark.
  Keep verified values unchanged after the check.

```ts
// examples/shop/src/app/verifications.ts
export function verifications(customers: CustomerRepository): Verifications {
    return {
        // `customer` is the one whose email changes, so that keeping one's own address is not "taken"; none on register.
        async makeAvailableEmail(email, customer) {
            const holder = await customers.find((c) => c.email === email && c.id !== customer);
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the factory of the verified type: the check above is the evidence
            return holder ? err({ type: 'Sales.EmailTaken', email }) : ok(email as Sales.AvailableEmail);
        },
    };
}
```

A use case returns the domain's answers in its `Result` and lets a rejection pass; the edge that called it handles
the rejection:

```ts
// the edge of the application: an HTTP handler around the use case (a job runner would retry it instead)
async function postCustomer(request: Request): Promise<Response> {
    const { name, email } = await request.json();
    try {
        const r = await shop.app.registerCustomer(name, email); // shop = createShop(…), as in examples/shop
        // the domain's answers (InvalidEmailAddress, EmailTaken, …): the client can act on them
        if (!r.ok) return Response.json(r.error, { status: 422 });
        return Response.json(r.value, { status: 201 });
    } catch (e) {
        // the check could not be made (MakeAvailableEmail's repository failed): not an answer, so no domain error
        console.error(e);
        return new Response('temporarily unavailable', { status: 503, headers: { 'Retry-After': '5' } });
    }
}
```

The generated contract tests do not test the factories (see [Generated tests](#generated-tests)).

<!-- topic: reactions -->
### Reactions to events (policies)

A policy states a business rule of the form **"when event X happens, command Y is eventually run"** — Event
Storming's policy (the lilac sticky between an event and a command). It is declared in the context that reacts:

```dt
// billing/policies.dt
context Billing {
  /// 確定した注文は、その合計で請求する。
  policy BillConfirmedOrder "確定した注文に請求する" when Sales.OrderConfirmed -> Invoice.issue by order
}
```

- `policy Name "label" when Event -> Aggregate.command`. The aggregate is one of the policy's own context, named
  without its context; the event may be of any context (`Sales.OrderConfirmed`). A shared context has no policies.
- Use the optional `reaction command` or `reaction create command` modifier when the requester or storming says
  only policies start the command. At least one policy must target it (M048). Without the marker, decision analysis
  also asks about direct starts. A storming `ref` with an actor or external issuer contradicts the marker (S035).
  Policy-only issuer evidence can suggest the marker (S036). The marker is an assumption in the analysis and
  application code controls access to the command.
- **Reaction.** Your application computes the command's arguments and arranges delivery. Use
  [open decisions](#open-decisions) to review when a competing command can block the reaction.
- **"Eventually", by any mechanism.** The rule holds whether the command runs in the same use case, through an event
  bus, from a queue or by a nightly batch. Nothing in the generated code chooses or forces a mechanism.
- Declaring a reaction is optional. Declare the ones across contexts at least: they are the dependencies of the
  context map (a policy counts as an **event** dependency of the reacting context on the event's context), and
  `dt show`, the Live View and the language server show them on the command ("triggered by") and on the event.
- M023: the event exists, the aggregate is one of the policy's context (a policy naming an aggregate of another
  context is declared in the wrong context: the hint names the one), the command is one of the aggregate; two
  policies of a context that state the same reaction are a warning. Names are unique in the context (M002).
- `policy` is also usable as a field and parameter name.

#### Correlating a policy target

An event declares its instance keys once. `references orderId: OrderId -> Order` says the field holds an order ID.
Add `from emitter` if the field carries the emitting order's own ID or the emitter's one single-valued reference
to that order. Use `from emitter.order` to name the reference explicitly. On creation this role reads the new
record. On other commands it reads the pre-commit record. The generated decision checks each actual emitted payload
against that record. A non-create outcome that writes the referenced field
while emitting the event must omit `from emitter` on that role (M039).

A route pairs an event role with the target's `id` or a common single-valued reference to the same aggregate.
`dt check` resolves policies in this order.

1. `by application` pins target selection to the application.
2. `by id` or `by ref` selects the target field. Use `= f` when several event roles name the same aggregate.
   For a non-create command, a non-unique reference requires `all`, as in `by order = orderId all`.
3. With no `by`, a non-create command binds automatically if there is exactly one route and it uses `id` or a
   `unique` reference. Several declared routes need an explicit selection (M040).
4. Otherwise the application selects the target. Use `dt show <policy>` to see candidate routes and how to declare
   or select one. Editors show this guidance as a hint.

A create command can use `by ref` with or without `= f`. Every creation outcome must assign the reference from
a parameter, as in `changes order = order`. The binding supplies the new instance's reference rather than looking
up an existing instance. `by id` and `all` are invalid for creation (M040).

`dt show <Policy>` displays the binding and the selected event field. A route through a role such as
`replacementFor` can identify a different order from the one that emitted the event. The generated handler's
JSDoc gives the resolved binding and the contract it follows.

M049 checks whether a policy with a provable route through a `never` rule's family can deliver. The event can stay
queued while other commands commit. For example, an invoice might become eligible for a refund after the order
emits its cancellation event. The check uses the outcomes that emit the event and skips events with a known external
or unmodeled origin.

For each policy, `dt generate ts` writes the type of its **handler**, from the event to what the application needs to
run the command, the command's **input**: its parameters by name, after the ID of the aggregate to run it on (named
like the aggregate) unless it is a `create command`. A `by ref all` handler returns `Promise<readonly Input[]>`
with one input per matching target. An input type is written once per command, also when several policies run it.

```ts
/**
 * What the application needs to run Invoice.issue (a factory): its parameters, by name.
 * Given by the handlers of the policies that run it.
 * @see billing/invoice.dt:14
 */
export interface IssueInvoiceInput {
    /** 請求書ID */
    readonly id: InvoiceId;
    /** 注文ID */
    readonly order: Sales.OrderId;
    /** 請求金額 */
    readonly billedAmount: Common.Money;
}

/**
 * Policy BillConfirmedOrder: when Sales.OrderConfirmed happens, Invoice.issue is run — eventually.
 * …
 */
export type BillConfirmedOrderPolicy = (event: Sales.OrderConfirmed) => Promise<IssueInvoiceInput>;
```

The handler computes the input: data from elsewhere (the order to bill) and new IDs come in through closures your code
builds, and a handler that cannot compute the input rejects. Your application then runs the command with it, by
whatever mechanism.

**Whether handlers are required** is a choice of the configuration (see [Configuration](#configuration)):
`generate.ts.policies`, overridden per context by `generate.ts.contexts.<Context>.policies`:

- `optional` (default): only the types above; nobody has to use them.
- `required`: also `<Context>PolicyHandlers`, one handler per policy of the context, and the generated contract tests
  of that context require them (`contract({ …, policies })`; a missing handler is a compile error). They feed each
  handler generated events and check that it resolves to an input the command accepts (see
  [Generated tests](#generated-tests)).

When generating contract tests for required handlers that look up existing targets, pass the test lookups as `correlations` in
`contract({ …, policies, correlations })`. The generated `<Context>Correlations` interface defines methods such as
`shipmentsByOrder(key)`. Each method returns all matching IDs, including for `by id` and `unique` references.
For a to-one route, make the test lookup return exactly one match for every key the test generates, such as
`async (k) => [k]` for `by id`. The test fails on zero or multiple matches or when the handler returns a different ID.
A fan-out test compares the returned target IDs against all matches, regardless of order, and requires exactly one
input per target. Without required policy contract tests, the generated fan-out handler JSDoc says “Fan-out not verified.”

At runtime, an empty lookup result means there is no target. A to-one handler that cannot compute a command input
rejects its promise, and the application decides how to handle delivery. A fan-out handler returns an empty array
when there are no matches.

For a factory binding, the required policy test checks that the handler passes the event's selected field as
every parameter that can supply the bound reference. The generated decision checks the stored reference against
the parameter assigned in the selected creation outcome. The factory needs no correlation lookup.

```ts
// examples/shop/src/app/policies.ts
export function billingPolicies({ loadOrder, newInvoiceId, correlations }: PolicyDeps): Billing.BillingPolicyHandlers {
    return {
        VoidCancelledInvoice: async (event) => {
            const [invoice] = await correlations.invoicesByOrder(event.orderId);
            if (!invoice) throw new Error(`no invoice for ${event.orderId}`);
            return { invoice };
        },
        // a confirmed order is billed for its total
        BillConfirmedOrder: async (event) => {
            const order = await loadOrder(event.orderId);
            // The event implies Confirmed; this narrows the state for its fields, not command availability.
            if (order?.state !== 'Confirmed') throw new Error(`order ${event.orderId} is ${order ? order.state : 'not found'}, not Confirmed`);
            return { id: newInvoiceId(), order: order.id, billedAmount: orderTotal(order) };
        },
    };
}
```

<!-- topic: cross-aggregate-rules -->
### Cross-aggregate rules

A `rule` states a business condition over instances that share one root ID. Give it a label and declare it in
a context that owns at least one participant. Put the root first. Every other participant names its single-valued
reference to that root with `by`. A rule applies to every matching binding. A participant written `Invoice? by order`
requires a `unique` reference. If there is no match, the participant is absent and can be tested with `i == null`.

```dt
// rules/order-and-invoice.dt
context RuleExample {
  id OrderId: UUID
  id InvoiceId: UUID
  aggregate Order "Order" {
    id: OrderId
    state Open "open"
    state Cancelled "cancelled"
    initial Open
    command cancel()
      Open -> Cancelled
      emits OrderCancelled
  }
  event OrderCancelled {
    references orderId: OrderId -> Order from emitter
  }
  aggregate Invoice "Invoice" {
    id: InvoiceId
    references order: OrderId -> Order unique
    state Issued "issued"
    state Paid "paid"
    state Voided "voided"
    initial Issued
    command pay() Issued -> Paid
    reaction command void() Issued -> Voided
  }
  policy VoidOnCancellation when OrderCancelled -> Invoice.void
  rule NoPaymentAfterCancellation "Payment cannot be recorded for a cancelled order" {
    for o: Order, i: Invoice by order
    never (o is Cancelled && i becomes Paid)
  }
  rule CancelledOrdersSettleVoided "Accept cancellation while issued and settle with the invoice voided" {
    for o: Order, i: Invoice by order
    allow o.cancel while i is Issued
    settled (!(o is Cancelled) || i is Voided)
  }
}
```

- `never P` forbids a condition at initialization, when a binding comes into existence, and after each participant commit.
  Use `p is State1 | State2` to test states, or use a list of kinds. An absent participant fails an `is` test.
- A `never` rule can have one step atom, on its own or joined to its guard with `&&`. `p becomes S` means entering
  `S` from outside it on the same instance, including creation directly into `S`. `p.f changes` means the value differs
  before and after the commit under DSL value equality. A list rebuilt with equal elements in the same order has the
  same value. The guard reads the binding before the commit. For creation, the binding uses the new instance's join
  key and treats that participant as absent before creation. A field-change atom does not apply to creation.
- `settled P` requires `P` when the root's family has no pending or in-flight work. Work for other roots is separate.
  If a policy path leaves the family and can return, the binding has unsupported scope while that work is elsewhere.

- `allow p.command while G` states that an otherwise eligible command on participant `p` succeeds while `G` holds.
  Its own requirements and any applicable `never` rules still apply. The guard reads the pre-attempt binding,
  must read another participant, and cannot contain a step atom (M045).
- Write a single `never`, `settled`, or `allow` clause, or write `allow` followed by `settled` in the same rule.
  The two-clause form gives the acceptance and its quiescent outcome one rule name, label and binding. Write the
  full settled condition, including the condition under which it applies. Use a separate state `never` for a
  condition that must already hold at commit time.

Bodies and guards are Bool expressions over participants and their fields. Use `is` to narrow to a state or kind before
reading its fields. A rule can call functions from its context or a shared context, and can use the invariant
expression operators, including `&&`, `||`, and `!`. Names such as `this`, `before`, `after`, and `emitted` are
outside the rule's scope. Join references must stay stable on non-create commits.

M041 checks the binding and M042 checks the expression and join stability. M043 evaluates each never or settled clause across
up to 4096 combinations of participant states or kinds. Step rules use declared before/after transitions and
creations for the changing participant. Data terms stay unknown. A field-change atom is false when no
non-create command declares a change to that field. A constant body or an unused participant is an error.
A root used solely for joining is allowed. M044 warns about unsupported settled scope or when a binding is
always settled and the same condition can be written as `never (!(P))`.

M045 checks the clause combination, target and guard. M046 reports a provably unreachable guard or a `never`
that forbids every success under an `allow`. M047 warns when the overlap is uncertain, the state grid is too large,
or the paired `settled` has no reachable satisfying state.

M049 reports a policy that cannot deliver when a path would exist without the `never` rules and those rules
eliminate every path from emission to a successful routed command. The diagnostic shows a witness without the
rules and the steps each rule refuses. A warning can identify a rule conflict whose proof depends on unresolved
data or routing, or an analysis that exceeds the search limits. A path that the rules let through keeps M049
silent even when its data feasibility is unresolved. Ask the requester what outcome they require and record
their answer. M049 gives no closure credit.

Compare the label with the generated reading in `dt show NoPaymentAfterCancellation` or `dt check --explain`.
For `never` and `settled` clauses, `dt generate ts` exports a pure predicate such as `holdsNoPaymentAfterCancellation` and a companion
`NoPaymentAfterCancellationRuleDescriptor`. Pass the records of one binding in declaration order. Pass
`undefined` for an absent optional participant. For a step, pass the before records and append the moving
participant's after record. Pass `undefined` for its before record on creation. For a settled rule, call the
predicate when the family is observed quiescent. Application code arranges the observation and enforcement.

Decision JSDoc names the rules that concern the command and records their generated readings as stated, not tested.
The context module exports the descriptor and loads its data from the generated `<Context>.rules.ts` file.
Scenario generation emits one descriptor per clause. `<Rule>AllowRuleDescriptor` uses `while<Rule>` for an
`allow` guard, and a `never` descriptor uses `when<Rule>` for the condition that refuses an attempt.
The descriptor records how to bind participants and observe the rule, including binding creation even when
the creation command writes none of the fields read by the rule. Each matched question item identifies the finding,
path, action order and question. Those four fields determine its unique `id` within the descriptor. Its `groupId`
matches the question report's grouping by topic, ordered command pair and question. The item also records command
outcomes, credit, and a static approximation of the both-succeeded region. A related data rule can have zero static
credit and still carry the scenario.
Positive controls expect valid commands to succeed on their own and on an unrelated family while the first
family is mid-scenario. Opt into [generated rule scenario tests](#rule-scenario-tests) to execute these items
against your application. The generated predicate checks the records observed by your adapter.

Use `dt check --base <ref> --json` to review changes to the label, participants and individual clause readings
alongside changes in which decisions the rule answers. Added and edited rules appear even when no finding matches.

Enable `"rules": { "dependencies": true }` to generate a standalone `<Context>.dependencies.ts` module
with one exported array per command. `dt show <command>` summarizes dependencies, coordination pairs and adapter notes.
Add `--full` for the full entries. Each entry describes a
counterpart participant for a `never` refusal or an `allow` guard. Follow `from.via` on the command's own
participant to get the root ID, then use `key.via` to look up the counterpart by that ID. Both paths use the
declared reference name or `id` for the root itself. A command that can act in multiple participant roles can
have multiple entries for the same counterpart. `reads.states` lists state and kind selectors, and `changedBy`
lists commands that can change what the clause reads. Use the entries to review the split between reading and committing in the
adapter and identify what to re-read under the lock. For `many`, protect the whole matching set, including new
matches. For `optional`, protect absence as well as an existing match. The adapter is responsible for enforcement.

- `bothMove` flags a potential coordination conflict. Each side has a command that can make the forbidden
  condition true. `dt show <command>` names those pairs. Proving non-I-confluence would require two individually
  valid executions from a common reachable state whose merge violates the rule.
- `staleRead` means a peer can make the guard true after the read. In a step `never`, only the named side performs
  the step that can violate the rule.
- `none` means there is no modeled move toward the guard on the peer side. Changes that move away from it can
  still appear in `changedBy`.

For a pair in one context, consider whether the aggregate boundary should move. Across contexts, if a late
correction is acceptable, state `allow` + `settled`. Use `dt check --base <ref>` for a summary of dependency changes
and `dt show <command> --base <ref> --full` for the entries before and after. Try
`dt -r examples/shop show Order.cancel` to see the payment coordination pair. The command's JSON includes the plain
`dependencies` array, with `dependencyNotes` in the same order for pairs and hints. See `schema/show-command.schema.json`.

<!-- topic: decisions -->
### Open decisions

For a policy `P when E -> Y.T`, `dt check` detects when a competing command `K` can move an instance
of `Y` out of a state where `T` can run. The compact block groups open items by topic ID. `dt show <topic>` lists
admission and outcome by order, questions for the requester, and remaining obligations. Use `--full` for findings
and rule evidence. `dt ask` gives the requester up to one numbered business question
per order in each topic. Each question uses the topic's initiating and emitting commands. When no command emits the event, the sheet uses
the event. A separate line lists any alternative steps covered when run directly, and follow-up steps
appear once per topic. The sheet skips answered decisions and briefly states what is already decided
when an order still has an open decision.

Fix static errors first. Open decisions include unanswered orders and obligations the model can express.
Reported lines include obligations no clause can discharge, unknown terms in stated answers, and reaction assumptions.
Use `dt show <topic> --full` to read the reasons. Reported lines never affect the check's exit code.

[Rule levels](#configuration) control which topics appear. A topic is hidden when both its target and emitter
contexts are `off`. When the event has no modeled emitter, its context takes the emitter's place. The `questions`
and `tests` levels both allow topics to appear. When topics are hidden, the command prints a note on stderr,
and `dt check --json` and `dt ask --json` include their count and IDs in `omittedTopics`.

A topic pairs the event's emitting command with the traced initiator of the competing command. The topic ID
joins their qualified names in lexical order with `~`, as in
`Dispatch.Shipment.dispatch~Ordering.PurchaseOrder.cancel`. An external event uses its qualified name.
Tracing stops when a command has zero or multiple triggering policies, when a trigger has zero or multiple
modeled emitting commands, or before revisiting a command. Related topics link conflicts across these boundaries.
For `B -> P1 -> M -> P2 -> K`, the paths are from `B`, directly via `M` with `P2 -> K`, and directly via `K`.

Before the first model edit, establish a basis in code, task text or a requester answer for each
declaration (`reaction command`, binding, `unique`, `from emitter`). A reaction command starts only through policies.
Write a rule only for what the requester answered.
Run `npx dt check --base <base>` and fix errors first. Send the sheet with
`npx dt ask --base <base> --record`, including existing affected topics. If nobody is reachable, paste the
sheet into the PR description and wait for the answers before recording them. Use `--lang ja` for Japanese or `--lang en` for English, the default.

After recording the answers, run `npx dt ask --base <base> --asked`. When a condition comes from a rule
added or changed for another question, revisit the rule if no requester answer asked for it. Otherwise ask the
remaining condition. For Closed by declaration lines, state the basis or revert. Ask the remaining New rows and
unresolved parts. For Narrowed rows, quote the
requester's earlier answer if it decides the remaining condition. Otherwise ask only about that condition. For
Related rows, use the earlier answer if it states the specific relation. Otherwise ask. For previously recorded or
preview-covered rows, use the answers you have and ask about any remaining parts. An identically worded row counts as
previously recorded when its identity changed only in binding status, binding route or emissions. When the requester
said a question was undecided, record their words with `undecided` and skip re-asking it during this change.
Report every row that stays open, including deferrals.

The ledger stores wording by identity. Row numbers are 1-based positions in JSON `rows`, including positions occupied by
deferred rows. The root, config paths, model selection and resolved base must match. By default, `--record` and
`--asked` use `$XDG_STATE_HOME/domaintrail/<workspace>/asked/<base>.json` outside the repository. If
`XDG_STATE_HOME` is unset, the path is `~/.local/state/domaintrail/<workspace>/asked/<base>.json`, including on
macOS. On Windows it is `%LOCALAPPDATA%\domaintrail\state\<workspace>\asked\<base>.json`. Each workspace has
one file per base, named with the first 12 hex digits of the resolved commit, or `no-base.json` without `--base`.
`dt session prune --yes` removes the ledger with the rest of the state for a gone workspace. Set
`DOMAINTRAIL_STATE_DIR` to replace the state root, or pass a file to either flag. Relative paths are resolved from
the working directory. A successful `--record` prints `Recorded sheet N in <path>` to stderr for both default
and explicit files. A sandboxed agent that cannot write to the default location can set `DOMAINTRAIL_STATE_DIR`
to a writable directory or pass a writable file path. Never commit the ledger.

The question ledger uses the `dt-asked/2` format. `dt ask --record` exits with code 3 if the destination ledger
uses a different format. To start a fresh ledger, delete the file at the reported path.

**Admission** asks whether the second action may succeed after the first. **Outcome** asks what should hold if both
succeed. Record each answer as behaviour when one aggregate can express it, or as a [cross-aggregate rule](#cross-aggregate-rules).
Use a state or step `never` for refusal (with `becomes` or `changes` for a step). Use `allow p.command while …`
with the condition left by the first action for acceptance. Use `settled` for the final outcome, in the same rule
as the `allow` it compensates. For what must hold at commit, use a state `never` stating the same relation.
The timing question asks what must hold when the second action completes and what should hold once its follow-ups
finish. Quote permission to catch up later in the report and leave the corresponding question open. For a missed
follow-up, ask for a common response and any exceptions, distinguishing local eligibility from refusal by a rule.
Use `settled` for expressible state and data repairs. Quote the answer in the report when a subscribed event is lost.
The developer section names guard gaps and assumptions to verify. Record a binding when code or the
task states the target. Otherwise ask. Leave items outside this change open unless answered.

Implement and test the rule, returning `RuleRefused` when the application refuses because of a rule. Use `--only-open`
to recheck unresolved items between edits. Run `npx dt check --base <base>` for the final report. Report the remaining
open decisions and list changed rules, reaction markers and bindings. Use `dt show <topic> --base <base> --full`
to quote reported lines in the requester's words. Preserve lines the model cannot express. An open or reported line
is not a failure; hiding one is. Never weaken or add a rule to make a line disappear.

`--base <ref>` resolves the working model and the model at the Git revision on each run. Each uses the `rules`
settings from its own revision, and the command prints a note on stderr when those settings differ. Newly enabled
topics appear as introduced and newly hidden topics as removed. Most grouped rows in the compact `changed:` block list up to five IDs. The JSON
shows rule additions, removals and edits with their labels and readings. It shows changes to reference cardinality,
event roles, policy bindings, available routes and the equalities each path establishes.
Adding a role can make a policy bind automatically even when its declaration is untouched.

When a policy still has a viable delivery, `dt check --base <ref>` can report emitting outcomes and starting
bindings that previously delivered and are now blocked by `never` rules. JSON carries these rows and rules
under `decisions.policyNarrowing`. These review lines exit 0 on their own, including under `open: "fail"`.
A proven M049 error exits 2.

The review leads with acceptance and refusal flips, lost answers, and renamed or removed refusal reasons. It
identifies the commands affected by refusal catalog changes. A rule ID change can affect an application's error
mapping. Next come obligations gained or lost, changes to their discharging
clause or whether they can be expressed, and other changes. The review also tracks reaction markers and their direct
paths, truncated traces, new S035 conflicts, and changes to command writes that affect an untouched rule.

Each review topic groups its binding and decision changes. Admission and outcome evidence appears by
command order and references rules by ID. A rule can gain or lose coverage when a command, transition or
binding changes. A matching rule that earns no static credit appears with the decision. Rules without a
matching finding appear with their declaration changes. `dt check --json` (under `decisions`) and `dt ask --json`
expose the comparison in `review` and `bindingChanges`.

Introduced topics precede affected topics. Changes to scenario commands, policies or resolved bindings are
strong touches. Changes elsewhere in a target or emitting aggregate are weak touches. The ask sheet tags
topics as new or existing and affected. When the change touches an open decision in a topic, the sheet covers
the open decisions on its initiating paths. A command with one actor named through a storming `ref` and `by`
uses that actor's label in the question. The developer section lists missing correlations and roles, open direct
alternatives, unresolved traces, and the count of persistent open items outside the change.
Use `dt show <topic> --base <ref> --full` for details on one topic. `dt check` counts persistent open items outside
the change. `--only-open` lists these by topic and omits answered and reported decisions and change summaries.
In text output, `dt check --base <ref>` lists edits, removals and additions, then collects expression-only edits
with proven equal results at the end. Each entry links to its source in `file:line:column` form. Removals point
to the file and line in the base revision.
The `-` and `+` lines show before and after text for functions, `requires`, invariants (including ID and primitive
constraints), `ensures`, outcome `select` clauses, values assigned by `changes`, and added, removed, or changed
`emits` entries. Long expressions with a few local edits show matching excerpts. Larger rewrites show the two text
sizes in characters. A long new function's entry starts with its text size.
New and removed aggregates and commands get one entry each when there are rules or commands to count.

`promises less` marks a retained contract that loses a value assignment or postcondition, stops guaranteeing
an event, or lets an event still listed in `emits` occur fewer or more times than previously allowed.
The review leaves the direction open when it cannot establish a loss, such as when
another clause may express the same guarantee. In JSON, the declaration entry's optional `weakenedRules` lists
the IDs marked `promises less`.

```text
Changed rules:
  workflow.dt:7:33 - Workflow.Existing:keep.requires.limit (changed, accepts less)
    - next < 10
    + next < 9
    one example: next = 9: accepted → refused
  workflow.dt:12:5 - Workflow.hasMatch (changed)
    - code.matches("A[0-9]+")
    + code.matches("B[0-9]+")
    result not compared (uses a regular expression)
  model.dt:8:9 - Workflow.Existing:reset (removed command, base HEAD): 1 assigned value
  workflow.dt:13:5 - Workflow.TaskFlow (new aggregate): 40 commands, 40 requirements, 40 assigned values, 40 postconditions
  Changes with the same result:
  workflow.dt:5:5 - Workflow.judge (changed) — same result for every input
  Use --json for the full declaration diff.
```

The example shows the fields involved in one input where the results differ, using paths such as
`state.hold.kind = Held`. A comparison may cover only inputs valid in both revisions, for example when a
type constraint changes. The report says when it uses that restriction. Adding or removing a rule leaves
only one version of the expression, so its entry has no result comparison.
`same result for every input` records a proof, such as for a rewrite from `? :` to `first`. Expression-only edits
appear at the end with one line per rule. Other edits, such as a changed return type or error, appear alongside
the comparison. `result not compared` includes a reason such as a changed parameter type,
an unsupported operation, or a reached comparison limit.

Unchanged rules that call an edited function directly or through other functions appear under that function.
The report counts callers with proven equal results together and gives an example for each compared caller
whose result changed. Use `--json` for the full declaration diff and the comparison for each caller.
Errors in either `.dt` snapshot or in rename tracking make the comparison incomplete.
`--lang ja` displays the comparison in Japanese. `--only-open` hides the section in text output.
Static diagnostics and exit codes still apply. With `--only-open --json`, `decisions` contains the open topic
counts in `open`, the in-scope open decision IDs and orders in `items`, unresolved closable obligations in `lines`,
and out-of-scope items in `persistent`.
A visible open item fails `dt check` when a target or emitter context has `open: "fail"`. With `--base`, only open
items introduced or affected by the change count toward failure. The summary marks failing rows with `[fail]`
and lists unmatched rules with a `dt show <Rule>` command.
For an `undecided` question about one rule, the target's context sets the policy. With `--base`, a new question or
a change to its target counts toward failure. Other questions stay open and appear outside the change, with
`outsideChange: true` on their entries in the JSON `undecidedRules` array.

```text
decisions: 20 open (14 fail this check), 7 reported, 10 answered (0 stated).
  open      Billing.Invoice.pay~Ordering.PurchaseOrder.cancel  4 items, 2 reported
  open      Dispatch.Shipment.dispatch~Ordering.PurchaseOrder.cancel  8 items, 4 lines [fail]
  open      Dispatch.Shipment.dispatch~Ordering.PurchaseOrder.cancelLine  6 items, 5 lines, 5 reported [fail]
  open      2 items outside this change
changed:
  1 rule  Dispatch.DispatchedOrderLinesCannotChange
next: `dt ask --base HEAD` for the open decisions. Quote the reported lines in your final report (`dt show <topic> --full`).
```

Items count admission and outcome decisions for each ordered command pair. Lines in an `open` row count open
obligations, and its `reported` count covers reported details for that same topic. A topic with reported details
only has a `reported` row.

See [Output and exit codes](#output-and-exit-codes).

The report recomputes answers from the model on each run. A path must prove the relevant instances share a
binding before a rule can answer. A direct call and a policy path each need their own evidence. The immediate
decision point uses the state after the first commit and its modeled path. The lasting point allows intervening
commits and is the one the question sheet asks about. A field fact established by a literal assignment survives
only while every possible intervening outcome preserves it.

Declaring a `reaction command` excludes its direct starts from decision analysis unless a storming contradicts it
with S035. `dt check` counts the reaction assumptions, and `dt show <topic> --full` and JSON identify the commands, policies and affected paths. Base summaries
highlight changes to the marker or its targeting policies. If the trace has no directly startable path, the
decision stays open. If a directly startable suffix remains, its first command supplies the root order. The marker
tells the detector how the application is expected to start the command. The application is responsible for
restricting access to it.

| Admission evidence | Tier and consequence |
|---|---|
| A `never` forbids every eligible success at the lasting point | `refused` with evaluated basis. The paired outcome is `notApplicable`. |
| A `never` covers all cases subject to relevant unknown terms | `refusedWhen` with stated basis. Evaluate the paired outcome. |
| A step `never` forbids a change and the command declares a write, but the value may stay equal | `refusedOnChange`. Evaluate the paired outcome and check for an equal-value obligation. A declared identity write earns no admission credit. |
| An `allow` names the second command on the bound participant and its guard holds throughout | `accepted` with evaluated basis. Evaluate the paired outcome. |
| An `allow` guard covers all cases subject to relevant unknown terms | `acceptedWhen` with stated basis. Evaluate the paired outcome. |
| Both actions affect one instance | `availability` follows its declared states and requirements. If no lasting source state is eligible, admission is refused by behaviour. |
| A clause covers only some cases, or the relevant binding or condition cannot be established | Admission stays open. Detail includes any partial coverage. |

An evaluated basis means the model determines the answer at the relevant point. A stated basis records a relevant
answer with unknown terms. Each unknown term must bear on a state or field the scenario can change, and a vacuous
condition earns no credit. For outcomes this evidence can include reactions on the path. Scenario credit is recorded
separately from basis.

For the outcome, the detector approximates what can follow when both commands succeed. A single reachable target
state can give a behavioural answer. A state `never` or `settled` can narrow the reachable outcome. A data-dependent
`settled` can state a required outcome when it bears on the target's effects or narrows its state. An answer can carry
additional obligations.

| Obligation | What resolves it |
|---|---|
| `equalValue` | An equal-value attempt could still write another field or emit an event. A requirement that makes the value change necessary supplies the missing evidence. |
| `commitTime` | A settled condition reads data on a committing participant. A state `never` over the same participant roles must forbid the same violation in the relevant commit states. |
| `skippedEffect` | A blocked follow-up can skip changes. A `settled` must cover every relevant final state and write. A lost event with a modeled subscriber can leave an effect no clause expresses. |
| `repeatedEffect` | Two distinct policies may apply the same target command. A bound `settled` equality on a field it writes can express the required result. If the target cannot be bound to the family, the obligation is reported. |
| `lostReaction` | A rule can refuse policy delivery, including delivery from an external event. Resolving the line requires the same effect coverage as for a skipped follow-up. A refusal by itself supplies no such coverage. |

A lost emission with no subscriber in the model raises no line, so an event consumed outside the model is not visible.

An item is answered when all its evidence has answers and every closable obligation is discharged. Unclosable
obligations stay visible as reported lines. Topic detail names the discharging clause and shows near misses, such as
a rule that reads the same field but leaves an obligation open. Scenario execution supplies implementation evidence.

`dt check --json` includes the emitter outcomes and kinds, competing transitions, and policy paths in `questions`.
A policy edge records the event field, target field and resolved binding. A `from emitter` role ties the
event field to the emitter's ID or reference (M039). A policy using `by application` leaves target selection
to the application (M040). When the emitter and initiator carry the same root key, a path can establish
that the actions target the same instance through a `unique` reference (M038). Through a non-unique
reference, the actions may target different instances with the same root key.

Each item in `findingGroups` is keyed by topic, first command, second command, and question type
(`admission` or `outcome`). Its evidence links all matching findings and paths across outcomes, transitions,
and kinds, with an answer or partial coverage on each evidence entry. Short IDs come from those structural
fields. `topicResults` gives open and answered counts for root orders and direct alternatives, plus reaction
assumptions for the topic. `prunedPaths` records each excluded direct path. `unmatchedRules` lists rules without
a matching finding. With `--base`, `findingGroups` contains affected items with their evidence IDs, and
`review.topics` links item evidence to `review.evaluations`. Route changes link finding and path IDs to the
before and after entries in `review.routes`, whose edge IDs resolve in `review.edges`. Rule IDs resolve in
`review.rules` or `review.ruleChanges`. Dependency changes appear last in `review.changes`,
with the command ID and before or after entries as applicable. The report also includes `affectedItemIds`, `removedItems`,
`bindingChanges`, `persistent`, `gone`, and `topicChanges`. `dt ask --json` gives each requester question
as an object with its rendered `text` and covered `itemIds`. The top-level `rows` array gives each exact `identity` its
own wording, including identities that share a displayed prompt. With `--asked`, each row carries its `annotation`
and the sheet includes annotation totals. The topic's `followUps` supplies the shared context.
`developer` includes open direct alternatives, unresolved traces, reaction assumptions, missing facts and the
persistent count. The `paths`, `details` and `persistent` fields provide further
detail. See `schema/decisions.schema.json` in the package.

<!-- topic: rename-tracking -->
### Rename and move tracking

Put `renamed from OldName` immediately after the declaration name to record a rename within the same
parent. Use `moved from OldContext.OldName` when the parent changed. Include the old aggregate and, for
a command inside a kind, the old kind in a nested move path. A context takes only `renamed from`, on one
fragment when split across files. These clauses apply to contexts, named context members, and named states,
kinds and commands. A claim can pair declarations whose contracts also changed.

```dt
// ordering/rename-tracking.dt
context Ordering {
  id PurchaseId renamed from OrderId: UUID
  persistent event PurchasePlaced moved from Sales.OrderPlaced {
    id: PurchaseId
  }
}
```

`dt check --base HEAD` validates claims against the chosen Git snapshot and reports declared and inferred
pairs. Inference uses declaration content, parents, names and resolved references. It accepts a unique
match on each side with identical normalized content and confidence of at least 0.85. Candidates with
insufficient evidence remain separate declarations in the comparison. Comparison diagnostics M054–M060
require `--base`.

`dt check --base HEAD --json` includes `renameTracking` after a completed comparison, even under
`--only-open`. Both arrays are sorted by source address and declaration kind. Candidates are sorted by
descending confidence and then by destination address. See the [JSON output](#output-and-exit-codes).

The language server inserts a clause when renaming a supported declaration. When the base already
contains the same clause at the destination and the old address is absent from both snapshots, M059
marks the clause as stale and `dt fmt --base HEAD --remove-stale-renames` removes it. Run `dt lsp --base HEAD` to
publish comparison diagnostics and enable the stale-clause quick fix in an editor. Both cleanup paths
retain persistent-event clauses for consumers of stored records. M060 identifies a disappearing persistent
event whose prior address has no valid declared successor.

<!-- topic: undecided -->
### Requester deferrals

Write `undecided` only when a person says the matter is undecided. Quote their words and record the date. Never use
it for your own doubt as an agent. Remove it when the decision is made and written as a rule. Report new or changed
deferrals in the PR.

For a question about one rule, use `about command Aggregate.command`, `about function functionName`, or
`about state Aggregate.State`. A command in a kind also accepts `Aggregate.Kind.command`. Qualify the target with its
context when needed. Use the label to state the question, and include `said "…"` and `on YYYY-MM-DD`.

```text
undecided WhoMayReopen "Who may reopen a cancelled task" {
  about command Task.reopen
  said "We have not decided whether workers may." on 2027-01-02
}
```

`dt show` displays the question beside the current rule. `dt ask` asks whether the current behavior is the decision.
`dt check` counts it as open and `--base` reports changes to the target while the question remains open.

For a question about the order of two commands, use `between` with order aspects.

```dt
// rental/decisions.dt
context Rental {
  undecided UpgradeAfterClosing "Upgrade after closing the lease" {
    between Lease.start -> Lease.close
    about followUpFailure step UpgradeAfterLease, repeatedEffect target Member.plan
    said "I have no decision on an upgrade that fails or runs twice." on 2026-12-03
  }
}
```

The command order matters. List one or more aspects separated by commas. Use `admission`, `outcome` (including
timing), `followUpFailure` (optionally `step PolicyName` or `step EventName`), `repeatedEffect` (optionally
`target Aggregate.field`), or `equalValue`. Review questions, external-event failures and reopened rows still
go through the usual review. M050 reports invalid declarations.

`dt ask --base <base>` lists held rows under **Deferred by the requester**. For a new or changed declaration,
use `--asked` so the tool can check that each row's kind, order, path and applicable step or effect appeared
on an earlier sheet. A declaration already at base can hold rows from the base model. Ask about rows introduced by
new paths or steps. Without `--base`, declarations hold matching rows on the current sheet. Use `dt ask --revisit` to put
deferred rows on the sheet for a review. `dt show <topic>` lists the declarations. Open items still count towards `open: "fail"`.

<!-- topic: modeling-practice -->
### Modeling with DomainTrail

How to grow the `.dt` model, for people and AI agents. The rules of the language are in [DSL](#dsl); this is the way
of working.

**Start from the brief.** The `///` description above a `context` says its purpose, scope, what the generated code is
for and how far to go (`/model:start` in the chat writes it). Keep to that context; ask before changing another one.

**`///` says what the element is, once.** A description is short: what the element is, not its history or a to-do.
Write it once: a context split across files has its `///` in one file only (M025). Keep a split context's
description, `terms` and context-wide types (those used by several aggregates or by none) in `<context>/context.dt`,
and open the context without a `///` in the other files. This is advice, not a rule: `check` reports only a second
description.

**One context at a time, terms first.**
- Agree on the words before the structure: the context's `terms` with their labels, and a `///` for any term people
  could read two ways.
- Name things in the business's words. A label is what people say; the ID is its stable English name.

**Aggregates by their invariants.**
- An aggregate is what must stay consistent in one decision. Draw its boundary around an invariant you can state.
  A screen, table or noun alone gives no reason to draw a boundary. Keep aggregates small.
- States (a union of states) when the allowed commands depend on where the thing is in its life; kinds (`kind K { … }`)
  when the aggregate is made as one of several kinds that differ in fields, rules or commands. Ask whether it changes
  during the aggregate's life: then a state; fixed at creation: a kind (not an enum field with optional fields, M031).

Ask when the rule must hold:
- Always, for the value itself: use a [domain primitive](#domain-primitives), value object or field type (`[1..*]`, a
  non-optional field).
- As long as the aggregate is in a state: write an [`invariant`](#invariant-expressions) on that state. Use an
  expression where the DSL can express the rule, and a label or `///` where it cannot.
- When a command is accepted: write a [`requires`](#command-requirements). Use a [verified type](#verified-types)
  for evidence of a check that needs the outside world.
- Right after a command succeeds: write an [`ensures`](#invariant-expressions) on the outcome.
- On the path to a state: use [transitions and `rule`](#lifecycle-paths).

What is always true once the work is finished, in each final state? If someone adds a command that breaks it, should
the check refuse it? Is it also true of data stored before the rule existed? If older data can break it, explain that
in `///` and leave it out of the invariants. A property every command happens to preserve today is a candidate. A
person decides whether it is a rule. If you are an AI agent, ask before declaring it.

An aggregate without an `invariant` can be right. Its states and field types may already carry the rules. If the
questions turn up no invariant, do not invent one to fill the gap.

Name a business decision or calculation and write it as a `function` when the result has no life over time and
nothing refers to it later by ID. Give it a label in the language of the business that says what it decides or
calculates, such as “decide whether the loading is complete” or “calculate the next round.” For a fixed value,
use a noun phrase such as “limit of revisions.” In DDD, a domain service is the usual home of an operation that
belongs to no aggregate, and a specification answers yes or no.

For a closed set of outcomes or reasons, return an `enum` with a label on each value. Use `String` for free text.
Call the function in the `requires` of every command that depends on the decision. `dt show <function>` lists
those commands. If none needs it, ask whether the model is missing an operation. Keep an aggregate with an ID
when the business needs to enforce that something happens only once or to keep its history.

```dt
// dispatch/shipment.dt
context Dispatch {
  id ShipmentId: UUID
  error MissingParcels

  enum LoadingResult { Incomplete "Parcels are missing" Accepted "All parcels are loaded" }
  function checkLoading "Decide whether the loading is complete"(loaded: Int, expected: Int): LoadingResult {
    loaded == expected ? LoadingResult.Accepted : LoadingResult.Incomplete
  }

  aggregate Shipment {
    id: ShipmentId
    expected: Int
    state Preparing
    state Dispatched {
      loaded: Int
      invariant allParcelsLoaded { loaded == expected }
    }

    create command prepare(id: ShipmentId, expected: Int)
      -> Preparing
      changes id = id, expected = expected
    command dispatch(loaded: Int)
      Preparing -> Dispatched
      requires allParcelsPresent { checkLoading(loaded, expected) == LoadingResult.Accepted } else MissingParcels
      changes loaded = loaded
  }
}
```

**The DSL's types, not strings.** `dt check` warns about the first two (M026, M027).
- A closed set of values is an `enum` (`enum Plan { Basic Premium }`): not a `union` whose variants have no fields,
  and not a `String` with the values in a comment. A `union` is for variants that carry different fields.
- Refer to another aggregate by its ID type: `references member: MemberId -> Member`. Never copy its fields, and never
  keep its ID as a `String` or `UUID` (`memberId: String`).
- Each aggregate and entity has an ID type of its own (`id LeaseId: UUID`, and `id: LeaseId` in it).

**Commands as contracts.**
- A command says what it needs (`requires`), what it changes, and exactly which events it emits (`emits` is exhaustive:
  see [Command events](#command-events)). A failure is a named error, and it emits nothing.
- Reactions between aggregates or contexts are `policy`s on events, not commands calling commands.
- The DSL holds structure, contracts and rules expressible in domain terms, including decisions as `function`. Write
  those expressions in the model. The application writes how a command computes its result in `decide` where the model
  leaves it open, plus checks marked `@externalCheck`, factories of verified types, and everything outside the domain
  layer.

**From a storming.** When a storming feeds the context (its brief says so), take the Design Level's commands,
aggregates and events as the starting point, not as the answer. Use the questions above to find any invariants the
storming left implicit. Then add `ref`s in the `.dtes` to the new `.dt` symbols that resolve. Open hotspots are
questions to ask, not gaps to fill by guessing.

**Small steps.** Change a little, run `dt fmt` and `dt check` until it exits 0, and keep the model valid between
steps. Do not rename or remove what the people did not ask to change: other files, generated code, the chat and the
[journey file](#the-journey-file) refer to the IDs (a rename asked for: update the journey's keys too). The journey the
session works on says why and how far: keep to it. Unsure what to do next? `/guide` (the composer's ガイド button) shows where you are on the way to your goal and
what the files show at once, then has the AI coach you, in the modeling as in the storming.

<!-- topic: generated -->
## Generated TypeScript

Run `dt check --for-generation` to check the model before generating TypeScript. It adds the generation gate for
decisions and the TypeScript target checks, such as G001 for unsupported regex constructs. Model errors have the same
code, source location and message as in `dt generate ts`, in text and JSON. Output paths and other project requirements,
such as enabling contract tests for external checks, are checked during `dt generate ts`.

Per context a module (`Sales.ts`, …) with ID brands, enums, value objects, entities, unions, a discriminated union per
stateful aggregate (`DraftOrder | ConfirmedOrder | …`), event / error types with a `type` tag, a function type per
command and an `<Aggregate>Commands` interface to implement, a decision type per command and a shape constant per
aggregate for its generated constructors (see [Bound command constructors](#bound-command-constructors)), plus `index.ts` and `_runtime.ts`. A
generated error's `type` is qualified by its context (`Sales.EmptyOrder`, `Sales.InvalidOrderId`), so equal names in
different contexts remain distinct when their results are combined. Its TypeScript interface keeps the simple name
inside the context module (`Sales.EmptyOrder`).

Each enum `<Name>` also exports `<Name>Values`, a readonly tuple of literal names in declaration order, and
`is<Name>(value: unknown): value is <Name>`, which checks exact, case-sensitive membership. Value labels remain
comments on the type. An empty enum has an empty tuple and its guard always returns false. For example, import
`Review` from the generated index to use `Review.ActionValues` and `Review.isAction`.

Derive a rule's value list from the generated enum and function, so it follows the model. This works well for one enum
or another small set of values:

```ts
const blockedActions = Review.ActionValues.filter(Review.blocked);
```

For rules with several parameters, use [the `equivalent` comparison](#compare-a-generated-function-with-its-previous-implementation);
it already explains how to choose candidates and that a pass covers only the supplied combinations. DomainTrail generates
and checks the domain layer; translating a rule to another system and checking the translation belongs to the application.

Generated contexts expose `commandRuleRefusals`, the set of `never` rule IDs that can refuse each command,
and a typed `ruleRefused(command, rule, root)` constructor. It takes a local `Aggregate.command` key and returns
`RuleRefused` with `type`, `rule`, `clause: 'never'`, the qualified `command`, and the binding's `root` key.
These exports are independent of rule level. Return this reason whenever a `never` rule causes a refusal.
The rule ID is the domain reason. Map it to an API code or status in the application.

`reactionCommands` lists the marked commands. Their generated decisions and bound constructors name the
delivering policies in JSDoc and use the usual command signatures.

A context with commands also exports `commandErrors`: a literal-typed map from `'<Aggregate>.<command>'` to the error
`type` values its decision may return. It includes an empty array for a command with no declared errors. The entries
come from the command's `errors` and its `requires … else` declarations; they do not include errors from primitive
constructors or verified factories. For example, `Sales.commandErrors['Order.confirm']` can feed documentation without
parsing TypeScript types.

A domain primitive gets a branded type, a constructor contract `Make<Name>` and a generated constructor `make<Name>`;
a verified type its base with a property of its own and the contract of its factory `Make<Name>`, which you write (see
[Verified types](#verified-types)); invariants and requirements get check functions (see
[Generated checks](#generated-checks)); a policy the type of its handler and the input of its command (see
[Reactions to events](#reactions-to-events-policies)). A field set is an interface that the elements using it extend (`interface Expense extends Common.Tenanted`; for a stateful aggregate, its
`…Common`). The JSDoc of every declaration that comes from the DSL ends with `@see <file>:<line>`, the declaration's
place as `dt check` prints it (relative to the config root, e.g. `@see sales/order.dt:51`); editing the `.dt` sources
moves these lines, and generating again rewrites them. The JSDoc of a `references` field links its target by the name
the module uses for it (`@see {@link Customer}`, `@see {@link Sales.Order}` from another context), so that hover and
go-to-definition reach the aggregate; a context named only by such a link is imported for its types
(`import type * as Sales from './Sales.js'`, with a comment that tells linters the import is used).

The examples in this section are generated from `examples/shop` in the repository, a fuller version of the Sales
context of the DSL examples (with labels, and `emits NoteChanged?` on `changeNote`).

Unions to name groups of them, each generated only when it has a member:

| Type | Members |
|---|---|
| `DomainEvent` | every event of the context |
| `PersistentEvent` | the events declared `persistent` |
| `Aggregate` | every aggregate of the context |
| `<Aggregate>Event` (`OrderEvent`) | the events the aggregate's commands may emit (also of other contexts) |

A command takes its parameters as **one object** after the aggregate, typed `<Command><Aggregate>Params`
(`ConfirmOrderParams`): a call names each parameter (`commands.confirm(order, { at })`), so two parameters of one type
cannot be swapped unnoticed, and reordering them in `.dt` breaks no caller. An optional parameter is an optional
property (`note?: string`), left out when not given; a misspelt name is an excess property, a compile error. A command
without parameters takes none (`commands.start(work)`); a factory takes only the object
(`commands.place({ id, customer })`). The labels of the parameters are on the properties:

```ts
/**
 * The parameters of Order.confirm, by name.
 * @see sales/order.dt:51
 */
export interface ConfirmOrderParams {
    /** 日時 */
    readonly at: Timestamp;
}

/**
 * Order.confirm (Draft -> Confirmed)
 * 注文を確定する
 * @requires hasItems (明細が1件以上) else EmptyOrder: items.length > 0
 * @changes none — the command changes no common field
 * @emits OrderConfirmed — exactly once when the command succeeds
 * @see sales/order.dt:51
 */
export type ConfirmOrderCommand = (
    order: DraftOrder,
    params: ConfirmOrderParams,
) => Result<{
    readonly Confirmed: {
        readonly aggregate: ConfirmedOrder;
        readonly events: { readonly 'Sales.OrderConfirmed': OrderConfirmed };
    };
}, EmptyOrder>;
```

`null` spells absence in `.dt`. Generated TypeScript represents `T?` as `T | undefined`. Generated checks also
read a runtime `null` as absent and preserve the input record. Validate other malformed input at the boundary,
such as a string in an `Int` field, `NaN` or an unsafe integer.

The success value is **keyed by the outcome**: the target state's name (an aggregate without states: the aggregate's
name, `{ Customer: { aggregate, events } }`), holding the aggregate in that state and its `events`. Every command has
this shape, also with one target. With several targets the value is a union, and each branch rules out the other keys,
so a value holds exactly one outcome:

```ts
export type ProgressWorkCommand = (
    work: InProgressWork,
    params: ProgressWorkParams,
) => Result<
    | {
          readonly InProgress: {
              readonly aggregate: InProgressWork;
              readonly events: { readonly StepRecorded: StepRecorded };
          };
          readonly Completed?: never;
      }
    | {
          readonly Completed: {
              readonly aggregate: CompletedWork;
              readonly events: { readonly StepRecorded: StepRecorded; readonly WorkCompleted: WorkCompleted };
          };
          readonly InProgress?: never;
      },
    never
>;
```

`events` is always there, one property per event of that outcome, keyed by the event's name (its `type`; an event of
another context by its simple name) and typed by its multiplicity:

| `emits` | property of `events` |
|---|---|
| `X` | `X: X` |
| `X?` | `X?: X` |
| `X[0..*]` | `X: readonly X[]` (also when empty) |
| `X[1..*]` | `X: readonly [X, ...X[]]` |
| `X[n..m]` (others) | `X: readonly X[]`, the bounds in JSDoc (not checked by the types) |
| none | `NoEvents` (only `{}` is assignable) |

The JSDoc says the same in words, one `@emits` line per entry (`@emits WorkCompleted — exactly once when it ends in
Completed`). Return the value with `ok`, which takes its type from the contract, so that the compiler checks the
object exactly: a missing event is reported as `Property 'Sales.WorkCompleted' is missing …`, an event the outcome does not
emit as `… 'Sales.WorkCompleted' does not exist in type …`:

```ts
return ok({ Confirmed: { aggregate: confirmed, events: { 'Sales.OrderConfirmed': { type: 'Sales.OrderConfirmed', orderId: order.id, confirmedAt: at } } } });
```

A command takes the aggregate in any source state of its transitions. When every source state has the same outputs
(`Draft | Confirmed -> Cancelled`), it is a plain function, as above. When the outputs differ by source state — the
targets differ by transition, or the events do (`emits RefundRequested when Confirmed ->`) — the command is generic
over the input state, and its result is the one of that state, looked up in an object keyed by the source states. A
caller with a `DraftOrder` gets a `DraftOrder` back, never a `ConfirmedOrder`; a caller with
`DraftOrder | ConfirmedOrder` gets either:

```ts
export type ChangeNoteOrderCommand = <S extends DraftOrder | ConfirmedOrder>(
    order: S,
    params: ChangeNoteOrderParams,
) => {
    /** @emits NoteChanged? — at most once when the command succeeds */
    readonly Draft: Result<{
        readonly Draft: {
            readonly aggregate: DraftOrder;
            readonly events: { readonly 'Sales.NoteChanged'?: NoteChanged };
        };
    }, never>;
    /** @emits NoteChanged? — at most once when the command succeeds */
    readonly Confirmed: Result<{
        readonly Confirmed: {
            readonly aggregate: ConfirmedOrder;
            readonly events: { readonly 'Sales.NoteChanged'?: NoteChanged };
        };
    }, never>;
}[S['state']];
```

<!-- topic: app-layer -->
### Application layer

Keep a use case as the boundary around a pure command: load the aggregate, obtain values from repositories or services,
call the command adapter implemented with generated `decide<Command><Aggregate>`, then save the result and publish its
events. The application handles I/O and translates raw input into domain values; it does not restate the model's
business rules.

Use generated availability helpers to decide whether a command can be called; do not compare `state` by hand for that
decision. `can<Command><Aggregate>` narrows the aggregate to its source state, while
`anyState<Aggregate>Commands` returns the typed `CommandUnavailable` error when a command is unavailable. Comparing
`state` to narrow an aggregate so you can read fields of a particular state is fine. The shop uses the type guard while
retaining its application-level `NotAllowed` response:

```ts
// examples/shop/src/app/use-cases.ts
if (!Sales.canConfirmOrder(order)) return notAllowed('confirm', order.state);
```

The command adapter binds the handler to the generated decision:

```ts
// examples/shop/src/domain/order-commands.ts
confirm: Sales.decideConfirmOrder({
```

A reference to another aggregate is only an ID. If the use case must ensure that the referenced aggregate exists, load
it in the application before calling the command, as `placeOrder` does. That existence check is application I/O, not a
state rule to duplicate in the model. A policy for `OrderConfirmed` may narrow the loaded order to read its confirmed
fields; it is not checking command availability:

```ts
// examples/shop/src/app/policies.ts
if (order?.state !== 'Confirmed') throw new Error(`order ${event.orderId} is ${order ? order.state : 'not found'}, not Confirmed`);
```

Do not copy a requirement's thresholds or conditions into the application to decide whether to fetch evidence. A
generated `check<Command><Aggregate>Requires` helper returns only the first failing requirement in declaration order;
it needs the full parameter object and an aggregate narrowed to a source state. In the trial packet, for example,
`Checkout.checkConfirmOrderRequires` takes `order: Checkout.DraftOrder` and all of `ConfirmOrderParams`. Its optional
`approval` parameter lets the app query with the evidence absent:

```ts
// With `order: Checkout.DraftOrder` and `params: Checkout.ConfirmOrderParams`:
const failed = Checkout.checkConfirmOrderRequires(order, { ...params, approval: undefined });
```

Choose among these approaches:

1. When the evidence parameter is optional, call the helper without the evidence and fetch it when that requirement's
   ID is returned. This is valid only if no earlier requirement can fail, or after earlier requirements are handled;
   the helper returns the first failure, so `stockAvailable` masks `properApproval` when stock is unavailable.
2. Fetch the evidence unconditionally.
3. If you copy the condition into the application, add a test comparing that retrieval decision with the model's
   condition.

Do not rely on a planned API.

There are two kinds of failure. A domain rejection is a `Result` error declared by the model; return it to the caller.
An application contract violation or bug, such as a policy handler that cannot produce its required input, is an
application failure and should throw or be handled at the application edge. Do not turn an infrastructure failure
into a domain error.

Run `dt check`, `dt generate ts`, and the generated contract and model-based tests after changing application code.

<!-- topic: decide -->
### Bound command constructors

A command is implemented as a **decision**: for its outcome, the fields to `set` and the `events`. The generated
context module provides a bound constructor for every command, named `decide<Command><Aggregate>` (for example,
`Sales.decideConfirmOrder`). It supplies the aggregate shape, outcome targets, command availability and generated
checks, so application code only provides handlers and, when required, an `extras` object. A command with source states
has one handler per source state; creates and commands without states take one handler function.

```ts
/**
 * Order.confirm, decided per source state; implement it with `Sales.decideConfirmOrder`.
 * Each outcome gives the fields of `set`; the bound constructor makes the aggregate and checks its contract.
 * @requires hasItems (明細が1件以上) else EmptyOrder: items.length > 0
 * @changes none — the command changes no common field
 * Draft -> Confirmed — set: confirmedAt (new in Confirmed); carried over: id, items, customer, note
 * @see sales/order.dt:51
 */
export type ConfirmOrderDecision = {
    /** @emits OrderConfirmed — exactly once when the command succeeds */
    readonly Draft: (order: DraftOrder, params: ConfirmOrderParams) => Result<{
        readonly Confirmed: {
            readonly set: { readonly confirmedAt: Timestamp };
            readonly events: { readonly 'Sales.OrderConfirmed': OrderConfirmed };
        };
    }, EmptyOrder>;
};
```

`set` holds exactly what the command decides, by the rules of [Command changes](#command-changes): the target state's
new fields and the fields in `changes`. Every one is required; an optional field is typed `T | undefined`, and an
outcome with nothing to set has `NoChanges` (only `{}` is assignable). Anything else is a compile error that names the
field: `items` in the `set` of `confirm` is reported as
`'items' does not exist in type '{ readonly confirmedAt: Timestamp; }'`, a missing `confirmedAt` as
`Property 'confirmedAt' is missing in type '{}' …`. The JSDoc lists `@changes` and, per outcome, what is set, carried
over and dropped.

The bound constructor calls the handler with the aggregate and its parameters (destructure them where that reads
better, `(order, { at }) => …`). It makes the aggregate from `set`, the other fields carried into the target state,
and the target `state`; fields outside the target are dropped. A create's aggregate is its `set` and kind. Events and
handler errors pass through unchanged. The constructor checks command availability (kind and source state) and
requirements before calling the handler. After the handler succeeds, it checks the outcome choice, postconditions,
and then the resulting aggregate's invariants for its target state and kind. This includes create commands. A
requirement failure returns its declared `else` error before the handler runs. Choice, postcondition, and invariant
violations throw because they indicate an implementation bug or a gap in the model.

Decisions enforce invariants expressed in the DSL and built-in integrality checks for inline `Int` fields. Invariants
marked `@externalCheck` and declarations without an expression require separate checks from the application or its
contract tests. The constructor requires no extra arguments for invariant checking.

`restore<Aggregate>` still trusts the record supplied by the caller. If you add an invariant, old records can still
be restored. A command on such a record throws if its result violates the invariant. If the input already violated
one of the reported invariants, the error identifies it when the input can be evaluated. Repair the record with a
command whose result satisfies the invariant, or migrate stored records before adding it.

```ts
/**
 * The fields of Order as data for generated command constructors: the common fields, and the fields of each state on top of them.
 * @see sales/order.dt:13
 */
export const OrderShape: Shape = {
    fields: ['id', 'items', 'customer', 'note'],
    states: { Draft: [], Confirmed: ['confirmedAt'], Cancelled: ['reason'] },
};
```

The generated constructor gives each handler its command-specific type. The result is assignable to the command's
contract without a type assertion, and each handler is checked against its own transition — deciding the Confirmed
outcome in the `Draft` handler of `changeNote`, or leaving a handler out, is a compile error:

```ts
// src/note.ts — your code
import { Sales, ok } from '../generated/domain/index.js';

const noteChanged = (order: Sales.Order, note: string | undefined) =>
    note === order.note ? {} : { 'Sales.NoteChanged': { type: 'Sales.NoteChanged', orderId: order.id, note } as const };

export const changeNote: Sales.OrderCommands['changeNote'] = Sales.decideChangeNoteOrder({
    Draft: (order, { note }) => ok({ Draft: { set: { note }, events: noteChanged(order, note) } }),
    Confirmed: (order, { note }) => ok({ Confirmed: { set: { note }, events: noteChanged(order, note) } }),
});

export const confirm: Sales.OrderCommands['confirm'] = Sales.decideConfirmOrder({
    Draft: (order, { at }) => {
        return ok({ Confirmed: { set: { confirmedAt: at }, events: { 'Sales.OrderConfirmed': { type: 'Sales.OrderConfirmed', orderId: order.id, confirmedAt: at } } } });
    },
});
```

The contract can still be implemented directly, returning the aggregate itself; then nothing keeps the command from
changing a field it does not list, and a generic contract needs a type assertion on its result (TypeScript does not
narrow `S` inside the implementation).

**Postconditions.** The types keep a decision from setting a field it does not list, but not from setting a listed one
to another value than `changes x = e` gives, or from breaking `ensures`. The bound constructor always runs the
generated `check<Command><Aggregate>Ensures` whenever the check emitter generates one; the emitter is the single
source of truth, and callers cannot disable this check. It checks each success value after the handler and choice
check:

```ts
export const confirm: Sales.OrderCommands['confirm'] = Sales.decideConfirmOrder({
    Draft: (order, { at }) => ok({ Confirmed: { set: { confirmedAt: at }, events: { 'Sales.OrderConfirmed': { type: 'Sales.OrderConfirmed', orderId: order.id, confirmedAt: at } } } }),
});
```

A violated postcondition throws, as a bug of the decision rather than a domain error (it is in no error type):
`DomainTrail postcondition violated: Sales.Order:confirm.changes.confirmedAt: confirmedAt = at`, with the
`Postcondition` as the error's `cause`. Commands without a generated postcondition check have no extra postcondition
work. The postconditions are documented on the
command and decision types, one `@ensures` line per `ensures` (named after its outcome in the block form).

**Requirement extras and error payloads.** The constructor builds each requirement's `else` error automatically when
each field has a source with the same name and type: it looks first for a command parameter, then a uniquely matching
parameter field, then an aggregate field. The source must be present whenever the error field is required. For an
`on`-case requirement, aggregate fields are read after narrowing to that kind (and state where relevant); a common
requirement can use only fields present in all applicable kinds and states. For example, `DuplicateSku { sku }` is
built from `params.item.sku`. An optional error field with no source is omitted. If any required field cannot be
built this way (including when a parameter-field match is ambiguous), the constructor's `extras.rejects` is required
and must provide a function for that requirement name:

```ts
Sales.decideDoSomethingOrder(handlers, {
    rejects: { cannotBuild: (order, params) => ({ type: 'Sales.CannotBuild', value: params.value }) },
});
```

Requirements without expressions need an external predicate in `extras.checks`; declared `@externalCheck` choice
rules use the same object. `extras.checks` is required if either kind is needed. When both are needed, supply both
members. The constructor signature omits `extras` entirely when no external check or custom rejection is needed.
Requirements run in declaration order, and the first failure wins. Choice applicability and generated choice rules
are supplied automatically after a successful handler; only external choice checks come from `extras.checks`.

Code that handles any command — saving the aggregate, publishing the events — uses `outcome` and `eventList` from the
runtime. `outcome(value)` gives `{ to, aggregate, events }` (`to` is the key: the target state). `eventList(events)`
gives the events as one list: arrays flattened, absent optional events skipped, sorted by event type (an order of
convenience: the contract has none).

```ts
// src/confirm.ts — your code: the application around a command
import { eventList, outcome, type Sales, type Timestamp } from '../generated/domain/index.js';

export interface OrderStore {
    save(order: Sales.Order, events: readonly Sales.OrderEvent[]): Promise<void>;
}

export async function confirm(commands: Sales.OrderCommands, store: OrderStore, order: Sales.DraftOrder, at: Timestamp): Promise<Sales.EmptyOrder | undefined> {
    const r = commands.confirm(order, { at }); // the time is a parameter: the command is pure
    if (!r.ok) return r.error;
    const { aggregate, events } = outcome(r.value);
    await store.save(aggregate, eventList(events));
    return undefined;
}
```

A command's requirements are documented on its type and on its decision, one `@requires` line each, and the
errors of their `else` are part of its error type (after those of `errors`, each once):

```ts
/**
 * Review.accept (Reviewing | Escalated -> Accepted)
 * 受入
 * @requires authorizedApprover (承認者である) else NotApprover: contains(policy.approvers, person)
 * @requires noOpenBlocker (未解決の阻害がない) else Blocked: openBlockers == 0
 * @requires signedOff (本人の承認が記録済み) else NotSignedOff: not expressed in the DSL
 * @changes none — the command changes no common field
 * @emits nothing
 * @see review/review.dt:24
 */
export type AcceptReviewCommand = (
    review: ReviewingReview | EscalatedReview,
    params: AcceptReviewParams,
) => Result<{
    readonly Accepted: {
        readonly aggregate: AcceptedReview;
        readonly events: NoEvents;
    };
}, Conflict | NotApprover | Blocked | NotSignedOff>;
```

**Commands in any state.** A command's type takes only its source states (`ConfirmOrderCommand` takes a `DraftOrder`), so calling it in another state
does not compile. An aggregate loaded from a store can be in any state, and the model already says which states each
command takes. For every aggregate with states or kinds, the generated module therefore also has, for each command that
is not a factory (ADR 0036, 0037):

- `can<Command><Aggregate>(aggregate)`: whether the command can be called in the aggregate's state; a type guard that
  narrows the aggregate to the command's input.
- `<Command><Aggregate>Unavailable`: the error of calling the command in another state, a `CommandUnavailable` of the
  runtime: `{ type: 'CommandUnavailable', aggregate, command, state, expected }` (and `kind` with kinds), where `state`
  is the aggregate's state and `expected` the command's source states. It is `never` when every state is a source
  state. An aggregate with kinds and no states has none.
- `<Command><Aggregate>NotForKind` (with kinds): the error of calling a command of another kind, a `CommandNotForKind`
  of the runtime: `{ type: 'CommandNotForKind', aggregate, command, kind, expected }`, where `expected` lists the kinds
  that have the command. It never passes for that aggregate (its kind is fixed); `never` for a common command.
- `<Command><Aggregate>FromAnyState`: the command for an aggregate in any state (and kind): its own result, or `Err`
  of `…Unavailable` (or `…NotForKind`).

Once per aggregate, it also has `anyState<Aggregate>Commands(commands)`, your commands for an aggregate in any state (a
state that is not a source state gives `…Unavailable` without calling the command), `available<Aggregate>Commands(aggregate)`,
the commands that can be called in its state (to offer them in a UI), and `<Aggregate>Availability`, the source states
of each command as data. Every state rejection has one `type`, `'CommandUnavailable'`, never one of the command's own
errors, so code that handles any command can treat them alike (a policy that finds the aggregate already moved on may
skip it). What to show, and how, is up to the caller: map `aggregate` and `command` to your API's error codes.

```ts
// src/cancel-any.ts — your code: cancel an order loaded in any state
import { Sales } from '../generated/domain/index.js';

export function cancelLoaded(commands: Sales.OrderCommands, order: Sales.Order) {
    const r = Sales.anyStateOrderCommands(commands).cancel(order, { reason: 'Requested' });
    if (!r.ok && r.error.type === 'CommandUnavailable') return `cannot cancel a ${r.error.state} order (only ${r.error.expected.join(', ')})`;
    return r;
}

export const cancelOffered = (order: Sales.Order): boolean => Sales.availableOrderCommands(order).includes('cancel');
```

With a lifecycle selector, the source states are those of the aggregate's kind. A command with no source state at all
for a kind cannot be called on an aggregate of that kind (the kind never changes): through `anyState…`, that throws, as
a bug of the caller. So does a command given a state that is not one of its source states (through a cast): the
command's own type takes only its source states, and a call that bypasses it is a contract violation, not a domain
error. The bound constructor supplies availability and checks the kind and source state before the handler runs.

<!-- topic: your-code -->
### Generated code and your code

Use `dt show Order.confirm` to see the generated export names and locations. Add `--full` for the Decision and
Params declarations.
`dt show Order` groups the aggregate's exports and includes its model-based test spec when configured. For a
command's `Unavailable` and `FromAnyState` types, use the command lookup or `--format json`.
Each module's path is relative to the working directory. Its exports appear as `kind Name :line`, with line numbers
from the current model's generated output. If the files on disk differ, `dt show` gives the command to regenerate them.
Use `--format json` for full declarations and individual export paths.

The generated files are the **contract and the implementation of stated expressions**, your code fills the **open parts**:

- Generated: types — the shapes of the model, the command signatures (`ConfirmOrderCommand`, `OrderCommands`) and their
  decisions (`ConfirmOrderDecision`), and the constructor signatures of domain primitives (`MakeQuantity`) — plus
  data without logic: one shape constant per aggregate (`OrderShape`), the field names used by generated constructors, and one
  availability constant (`OrderAvailability`), the source states of each command (see
  [Bound command constructors](#bound-command-constructors)) — plus code derived 1:1 from DSL expressions: model
  `function` bodies, `select` decisions, `ensures` and the checks of invariants and requirements, the equality of value
  types and the constructors of domain primitives (see [Generated checks](#generated-checks)). Invariants and
  requirements also
  appear as JSDoc (`@invariant`, `@requires`). `_runtime.ts` holds public helpers (`ok`, `err`, `outcome`, `eventList`,
  `fromAnyState`, `parseDecimal`, and the generated constructors' internal decision helpers) that are the same for every model.
- Yours: how a command computes its result in `decide` where the model leaves it open (returning the error of the first
  requirement that does not hold; pure functions, see [Pure commands](#pure-commands)), checks marked `@externalCheck`,
  the factories of verified types (the checks outside the aggregate, see [Verified types](#verified-types)), and
  everything outside the domain layer, such as storage and transport. Keep these in your own files, which import the
  generated modules (never the other way round) and are
  type-checked against them. Your code may call the generated checks, or implement its own (a hand-written
  `Make<Name>` like the one below); the generated tests use the generated checks as the oracle either way.

```ts
// src/primitives.ts — your code
import { err, ok, type Sales } from '../generated/domain/index.js';

export const makeQuantity: Sales.MakeQuantity = (value) =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the factory: the check is on this line
    Number.isInteger(value) && value >= 1 && value <= 999 ? ok(value as Sales.Quantity) : err({ type: 'Sales.InvalidQuantity', value, invariant: 'valid' });
```

Do not edit generated files: change the `.dt` sources and generate again. Adding properties or methods to generated
types (declaration merging, editing the output) is not supported; write functions that take the generated types.

A complete example is [`examples/shop`](https://github.com/hisamekms/domaintrail/tree/main/examples/shop) in the
repository: the model, what `dt generate ts` writes from it, and the code written against it — the command
implementations and a small application layer around them (repositories, an event store, policies across contexts),
with the contract tests and a demo.

<!-- topic: lint -->
### Linting your code

When `generate.ts.domain` is configured, run `dt generate ts` before linting; it creates `<generate.ts.out>/oxlint.domain.json`.
Extend that file from your oxlint config (see [Pure commands](#pure-commands)). Keep tests outside the domain source
directory, or use explicit source-file globs that omit colocated `*.test.ts` files. Run oxlint with `--type-aware` and
`oxlint-tsgolint` installed to enable
`typescript/no-unsafe-type-assertion`.

A domain type is a brand: `Sales.OrderId` is a `string` the compiler tells apart, `Common.Amount` a `Decimal` that holds
its invariants, `Sales.AvailableEmail` the evidence of a check. A cast (`'x' as Sales.OrderId`, `amount as
Common.Amount`) makes one without its constructor, so nothing checks the invariants or makes the check: never cast to
a domain type, a verified type or `Decimal`. Make them instead:

| Type | Make it with |
|---|---|
| ID, domain primitive | `make<Name>` (generated; or your own `Make<Name>`), e.g. `Sales.makeOrderId(crypto.randomUUID())` |
| verified type | its factory `Make<Name>`, which you write (see [Verified types](#verified-types)) |
| `Decimal` | `parseDecimal(text)` from the runtime: digits with an optional `-` and fraction, else `undefined` |

A value that cannot fail to be valid (a sum of non-negative amounts is an `Amount`) still goes through its constructor;
a failure there is a bug, so throw. In tests, make the values the same way and assert the result rather than cast a
fallback. The generated JSDoc of every branded type says how to make it (`Make it with makeAmount; never as Amount`).

Let the linter enforce it with the type-aware rule that reports narrowing casts (it allows `as const` and widening):
oxlint's `typescript/no-unsafe-type-assertion` (with `--type-aware`, which needs `oxlint-tsgolint`) or typescript-eslint's
`@typescript-eslint/no-unsafe-type-assertion`. Leave the generated directories out: they make the domain types, so they
cast.

```jsonc
// .oxlintrc.json — run `oxlint --type-aware`
{
  "plugins": ["typescript"],
  "rules": { "typescript/no-unsafe-type-assertion": "error" },
  "ignorePatterns": ["generated/**"]
}
```

```js
// eslint.config.js — typescript-eslint with type information
import tseslint from 'typescript-eslint';

export default tseslint.config(
    { ignores: ['generated/**'] },
    {
        files: ['**/*.ts'],
        extends: [tseslint.configs.base],
        languageOptions: { parserOptions: { projectService: true } },
        rules: { '@typescript-eslint/no-unsafe-type-assertion': 'error' },
    },
);
```

The legitimate casts are in factories only — your `Make<Name>`, a verified type's factory — each with a disable
comment that says why: `// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the factory: …` (ESLint:
`// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- …`).

`dt generate ts` prints `hint: no lint rule against casts to domain types found (no-unsafe-type-assertion); see dt guide
lint` (in `--format json`, in `hints`) when no lint config mentions the rule: it looks for `.oxlintrc.json`,
`.oxlintrc.jsonc`, `oxlint.config.*` and `eslint.config.*` in the config's directory and the directories above it up to
the top of the git repository (only the config's directory without one). It is a heuristic — the files are searched as
text for `no-unsafe-type-assertion`, not evaluated — so a rule shared from a package is not found: set
`"lintHint": false` in `domaintrail.jsonc` then.

<!-- topic: checks -->
### Generated checks

Every invariant and requirement with an expression becomes a pure function in the context's module, translated 1:1
with the semantics of [Invariant expressions](#invariant-expressions): equality by value / all fields / `id` / tag and
fields, `exists` and the logical operators as written, regular expressions as JavaScript (`matches` is `RegExp.test`), `length` as
the string's `length`, Decimals (carried as strings) and Ints compared as numbers, Timestamps by time.

| Generated | For | Returns |
|---|---|---|
| `check<Name>(value)` | an ID or domain primitive with declared invariants or based on `Int` or `UUID` | violated invariants in declaration order after the built-in `integer` or `uuid` check, when applicable |
| `make<Name>` | every domain primitive and ID | implements `Make<Name>`. Returns a `Result` for types with declared or built-in invariants. `Invalid<Name>` carries the first violated invariant, including `integer` or `uuid` when applicable. Other constructors return the value itself |
| `check<Name>(x)` | a value object, entity or union with invariants or inline `Int` fields | the violated invariants, including `integer.<field>` entries. A union checks the active variant |
| `check<State><Aggregate>(x)`, `check<Aggregate>(x)` | an aggregate with invariants or inline `Int` fields | the violated invariants for the applicable state and kind, including `integer.<field>` entries |
| `check<Aggregate>Common(x)` | every aggregate with states or kinds | the violated invariants of the common part, including its `integer.<field>` entries. Each state or kind check reports these first |
| `check<Command>Requires(aggregate, params)` | a command with requirements (a factory: `(params)`) | the name of the first requirement that does not hold, or `undefined`; it takes the command's parameters object as it is |
| `check<Command>Ensures(aggregate, params, value)` | a command with a postcondition (a factory: `(params, value)`; without parameters, no `params`) | the first `Postcondition` its success value `value` violates, or `undefined` (see below) |
| `equal<Name>(a, b)` | every value object, entity and union | the equality of `==`, `unique` and `contains` |

```ts
/** The first requirement of Order.confirm that does not hold, in declaration order; `undefined` when all hold. */
export function checkConfirmOrderRequires(order: DraftOrder, _params: ConfirmOrderParams): 'hasItems' | undefined {
    if (!(order.items.length > 0)) return 'hasItems';
    return undefined;
}
```

A `function` becomes a function of the module of the same name. An aggregate parameter has the aggregate's type (`o:
Order`, the union of its state types), so every narrower type of it is assignable, and the checks pass the aggregate
as they have it: `isOpen(order)` with `order: DraftOrder | ConfirmedOrder` in `check<Command>Requires`, the success
value's aggregate for `after`. `match (o)` tests `o.state` / `o.kind`, which TypeScript narrows. An invariant of the
aggregate that passes `this` to a function makes `check<Aggregate>Common` take the aggregate (`Order`), as
`match (this)` does.

```ts
export function isOpen(o: Order): boolean {
    return (o.state === 'Draft' ? true : o.state === 'Confirmed' ? true : false);
}
```

The postconditions of a command (ADR 0043) are checked on its success value, outcome by outcome (the key of `value`,
from each source state): first each `changes x = e`, then the **frame** — a field the outcome does not list in
`changes` is the input's (`after.x == before.x`), and an optional field it makes exist without listing it is absent
(`after.x == null`), and an aggregate with kinds keeps its kind (checked first) — then each `&&`-conjunct of `ensures`. An `emitted.Event.field` relation checks the payload in that success outcome's `events` map; a `match (after)` case narrows the event map for target-specific events. A bare `changes x` leaves the value open. Values compare
as `==` does: Decimals by value (`1.5` equals `1.50`), lists element by element, value objects, owned entities and
unions by their fields, references and IDs by ID, dates and times by their canonical text. Almost every command has a
postcondition (a carried field), so almost every command has the check; one with none (a create whose `changes` are
all bare, with no optional field left out) has no function. The result says which one, as data:

```ts
/** A postcondition a success value violates (runtime). */
export interface Postcondition<Id extends string = string> {
    readonly id: Id; // 'Sales.Order:confirm.changes.confirmedAt', '…->Confirmed.unchanged.note', '…->confirmed.ensures'
    readonly outcome: string; // the key of the success value: 'Confirmed'
    readonly kind: 'changes' | 'unchanged' | 'ensures';
    readonly field?: string; // of `changes` and `unchanged`
    readonly source: string; // 'confirmedAt = at', 'after.note == before.note', a conjunct of `ensures`
}

// generated (Sales.ts), for `command confirm(at: Timestamp) Draft -> Confirmed changes confirmedAt = at`
export function checkConfirmOrderEnsures(order: DraftOrder, params: ConfirmOrderParams, value: SuccessOf<ConfirmOrderCommand>): Postcondition<…> | undefined {
    if ('Confirmed' in value && value.Confirmed !== undefined && order.state === 'Draft') {
        if (value.Confirmed.aggregate.confirmedAt !== params.at) return { id: 'Sales.Order:confirm.changes.confirmedAt', outcome: 'Confirmed', kind: 'changes', field: 'confirmedAt', source: 'confirmedAt = at' };
        if (value.Confirmed.aggregate.id !== order.id) return { id: 'Sales.Order:confirm->Confirmed.unchanged.id', outcome: 'Confirmed', kind: 'unchanged', field: 'id', source: 'after.id == before.id' };
        // … the other fields it carries over
    }
    return undefined;
}
```

`SuccessOf<C>` (runtime) is the success value of command type `C`. An outcome that `value` does not hold is not
checked, and neither is the choice of the outcome. Pass the check to `decide` (see
[Bound command constructors](#bound-command-constructors)), or call it on the result of a command written by hand.

The translation reads like the `.dt` it comes from: a violated `!(A) || B` is tested as `A && !B`
(`if (order.reason === 'Other' && !(order.note !== undefined))`), lambda variables keep their names
(`(item) => item.quantity > 0`; the second element of `unique(items, item => item.sku)` is `item2`), and strings are in
single quotes. A parameter of the command is read from the parameters object (`params.reason`). A lambda variable gets
a number (`item2`) only when its name would clash with another variable in scope, the check's parameters, a reserved word of TypeScript or a name the module imports; the generator's own temporaries
start with `$` (`$0`), which a `.dt` name cannot.

A constraint without an expression cannot be generated. Instead the check gets a **slot**: a type naming the
function your code provides, and a `…With` variant that takes it and combines it with the generated parts, in
declaration order. Generated code never imports your code; you pass the function in:

```ts
// generated (Sales.ts), for `invariant reserved "予約語でない"` in `primitive Sku`
export type SkuDeclaredChecks = { readonly reserved: (value: string) => boolean };
export function checkSkuWith(checks: SkuDeclaredChecks): (value: string) => readonly InvalidSku['invariant'][];
export const makeSkuWith: (checks: SkuDeclaredChecks) => MakeSku;

// your code
export const makeSku = Sales.makeSkuWith({ reserved: (value) => !RESERVED.has(value) });
```

The same holds for the other checks: `<Type>DeclaredChecks` and `check<Type>With(checks)` for value types and
aggregates (one object per aggregate, keyed by invariant name, for all its states), and
`<Command>DeclaredRequires` and `check<Command>RequiresWith(checks)` for requirements (a requirement's slot takes the
aggregate and the parameters object, as the check). A type without such a
constraint has only the plain function. The slot of an aggregate's own invariant takes `<Aggregate>Common` (an
invariant of the aggregate holds in every state, so it reads only the common fields), the slot of a state's invariant
that state's type; `check<Aggregate>CommonWith` exists when the aggregate's own invariants have a slot.

<!-- topic: tests -->
### Generated tests

With `generate.ts.tests` in the config, `dt generate ts` also writes **contract tests** into `<out>/tests` (or
`generate.ts.tests.out`). They check what the types cannot — the values — and use the generated checks as the oracle:

| | Checks |
|---|---|
| T1 | `make<Name>` accepts exactly the values that hold the invariants, with values at and next to each bound of ranges and lengths, strings for regular expressions, and on `UUID` UUIDs and strings next to one, and reports the first one violated |
| T2 | when a requirement does not hold, the command returns the `else` error of the first such requirement; when all hold, none of the `else` errors |
| T3 | after a successful command, the aggregate holds the invariants of its state (the aggregate's and the state's) |
| T4 | events whose bounds the types do not express (`X[2..5]`) are emitted that many times |
| T5 | purity: the same input twice gives deep-equal results, and the input is not changed |
| T6 | with `required` policies: for every event, each handler input has the expected fields, types, invariants and multiplicities. Bound policies also check target IDs or factory parameters against the selected event role |
| T7 | after every successful command, its generated postcondition check verifies each `changes x = …`, each field the outcome keeps unchanged, each `ensures` clause, and each emitted `from emitter` role |

T7 calls the command's generated `check<Stem>Ensures` with the original aggregate and params and the success value. A
violation reports the outcome, postcondition kind and field, source text, input, and returned value. Commands without a
generated check omit T7.

Inputs are generated with [fast-check](https://fast-check.dev) from the types: IDs, ranges, lengths and regular
expressions of domain primitives, enums, value objects, entities, unions, collections with their multiplicities, and
aggregates per state. A parameter of a verified type gets values of its base type, taken as verified (the check
passed); `arbitraries` overrides it like any other type (`{ Sales: { AvailableEmail: … } }`). **Inputs are always valid**: only values that hold their invariants are used, and parameters
are values of their types; what a command does with invalid input is outside its contract. Values of one type are
drawn often from a small pool, so that duplicates, list membership and `!=` are decided both ways.

Command cases also try values from comparisons in `requires` and `select`, including comparisons inside model
functions. They try literals and neighbouring numbers, and copy values between fields, parameters and list elements
when the model compares them. Edited inputs are checked again against the types and invariants. A literal named in
a comparison can supplement a type's custom arbitrary, subject to its constraints. A copy can use a value drawn
from the same custom arbitrary. An enclosing override can supply its own fields, so those fields are not copied
into a separately overridden type. Random draws still exercise refusals. Runs are deterministic (fixed seed,
configurable), and a failure shows the shrunk counterexample and the seed.

The generic helpers of the tests are **`domaintrail/testing`**, a subpath of the domaintrail package, which your
project already has as a dev dependency to run `dt`. Install fast-check as a dev dependency too (an optional peer
dependency of domaintrail); generated product code uses neither. Each test module states the version of domaintrail
that generated it and, when it is loaded, fails unless `domaintrail/testing` is compatible with it (as with
`^<version>`: at least as new, of the same minor version while the major is 0): after upgrading domaintrail, run
`dt generate ts` again. `tests/index.ts` exports the suites of the contexts and `register`; the helpers themselves
(`cases`, `suite`, the types `Suite` and `TestCase`) are imported from `domaintrail/testing`.

Per context, `tests/<Context>.ts` exports `contract(impl, options?)`, returning a suite of named test cases
(`{ name, children }` of `{ name, run, todo? }`) for any runner, and `arbitraries(options?)`. `impl` lists what to
test, each optional: the constructors (`make: { Quantity: makeQuantity }`) and the commands per aggregate
(`Order: orderCommands`); for a context whose policies are `required`, also `policies` (its `<Context>PolicyHandlers`),
which is not optional. The handlers run as your code wires them, with whatever data they read: give them what the
generated events need (below, a confirmed order for any ID). With `generate.ts.tests.runner` (`bun`, `vitest`, `jest`, `node`), `tests/_register.ts`
registers a suite with that runner, and the test file is a few lines:

```ts
// examples/shop/src/contract.test.ts
import { parseDecimal, timestampOf, type Billing as BillingTypes, type Sales as SalesTypes } from '../generated/domain/index.js';
import { Billing, Common, Sales, register } from '../generated/domain/tests/index.js';
import { billingPolicies } from './app/policies.js';
import { customerCommands } from './domain/customer-commands.js';
import { invoiceCommands } from './domain/invoice-commands.js';
import { orderCommands } from './domain/order-commands.js';
import { makeAmount, makeCustomerId, makeEmailAddress, makeInvoiceId, makeOrderId, makeOrderItemId, makeQuantity, makeSku } from './domain/primitives.js';

register(
    Sales.contract({
        make: { Quantity: makeQuantity, Sku: makeSku, CustomerId: makeCustomerId, OrderId: makeOrderId, OrderItemId: makeOrderItemId },
        Order: orderCommands,
        Customer: customerCommands,
    }),
);
const ok = <T>(r: { ok: true; value: T } | { ok: false }): T => {
    if (!r.ok) throw new Error('invalid example');
    return r.value;
};

// The policy cases feed Billing's handlers generated `OrderConfirmed` events, so the order a handler reads comes from
// here: a confirmed order with that ID. The tests run the handlers with whatever they are wired to.
const confirmed = (id: SalesTypes.OrderId): SalesTypes.ConfirmedOrder => ({
    state: 'Confirmed',
    id,
    customer: ok(makeCustomerId('5f0c3a2e-8d41-4b7a-9e6f-1c2d3e4f5a6b')),
    items: [
        {
            id: ok(makeOrderItemId('0b9d7c6e-2f13-4a85-b1c4-7e8f9a0b1c2d')),
            sku: ok(makeSku('ABC-0001')),
            quantity: ok(makeQuantity(3)),
            unitPrice: { amount: ok(makeAmount(parseDecimal('12.50')!)), currency: 'USD' },
        },
    ],
    confirmedAt: timestampOf(new Date('2026-10-24T09:00:00Z')),
});
let invoices = 0;
const invoiceId = (): string => `00000000-0000-4000-8000-${String(++invoices).padStart(12, '0')}`;
const correlations: BillingTypes.BillingCorrelations = {
    invoicesByOrder: async (id) => [ok(makeInvoiceId(id))],
};
const policies = billingPolicies({ correlations, loadOrder: async (id) => confirmed(id), newInvoiceId: () => ok(makeInvoiceId(invoiceId())) });

register(Billing.contract({ make: { InvoiceId: makeInvoiceId }, Invoice: invoiceCommands, policies, correlations }));
register(Common.contract({ make: { EmailAddress: makeEmailAddress, Amount: makeAmount } }));
```

Options, all optional:

- `seed`, `runs`: fast-check's seed (default 42) and the number of ordinary generated inputs per case (default
  100). Command cases with comparison hints try up to another quarter of that count, rounded up.
- `arbitraries: { Sales: { Sku: fc.stringMatching(/^ABC-\d{4}$/) } }`: replaces the arbitrary of a type, by context
  and type name (aggregates per state, e.g. `DraftOrder`). See [When a generator runs out of valid inputs](#when-a-generator-runs-out-of-valid-inputs).
- `declared: { Sales: { Sku: { reserved: … }, Order: { … }, AcceptReviewCommand: { signedOff: … } } }`: the checks of the
  constraints without an expression, by context and type or command type; the same functions your code passes to the
  `…With` checks. A constraint whose check is not passed is listed as a **todo** case ("not expressed in the DSL and
  not checked"), and the tests accept either outcome where it would decide.
- `examples: { Order: { states: { Draft: [order] }, commands: { confirm: [[order, { at }]] } } }`: valid aggregates per
  state (mixed into the generated ones) and arguments per command, as the command takes them: the aggregate and the
  parameters object (run first, before the generated ones). Examples must hold their invariants; one that does not
  fails the case.

A failing case says what was expected, e.g. `Order.cancel(…) made an aggregate that violates 'otherNeedsNote'`. Change
the implementation — or, if the implementation is right, the DSL (here a missing `requires` on `cancel`).

If a command passes its registered cases without accepting any input, the runner prints one notice with the number of
inputs tried, including examples. Cases draw the same inputs, so the notice counts those draws once. It ranks the
first failing requirements by frequency and identifies errors whose cause the tests cannot confirm. Checks on a
successful result checked nothing. Use the `examples` key shown in the notice for valid, accepted inputs that the
random draws and individual comparisons still miss, such as several conditions that must hold together. If the
types are hard to draw, you can also adjust their input arbitraries. The notice does not affect the test result.

**Recursive value types** (a tree, an expression) are drawn like the others, built with `fc.letrec`: the types on one
cycle (`Expr` and `Call`, each holding the other, even in different contexts) are defined together. Values are biased
towards shallow ones, which keeps runs fast and counterexamples small, and go at most `maxRecursionDepth` deep: how
many times a value nests through its cycle, counted where the cycle could end — a union's variant (a variant out of the
cycle, such as `lit`, is the only one drawn once the depth is reached), an optional field (then absent), a list that may
be empty (then empty). A value of depth 1 holds no other; a binary tree of depth 4 has at most 15 nodes. The depth is
set in the config, overall and per type by qualified name; the types of one cycle use the greatest depth among them:

```jsonc
"tests": {
  "maxRecursionDepth": 4, // the default
  "types": { "Modeling.Expr": { "maxRecursionDepth": 3 } }
}
```

Raise the depth when the rules only show in deeper values; lower it when runs are slow. A recursive type whose
invariants reject most drawn values (a tree that must be balanced, an expression that must type-check) stops with the
message naming the type, as any other: pass its arbitrary in `arbitraries`. Inside a cycle, the arbitrary passed is used
for the nested values too, so it may build its values itself, with `fc.letrec` or from smaller valid ones:

```ts
// balanced trees: built by height, so every value holds the invariant
const tree = fc.letrec<{ t: Tree }>((tie) => ({ t: fc.oneof({ depthSize: 'small', maxDepth: 3 }, fc.constant({ children: [] }), tie('t').map((c) => ({ children: [c, c] }))) })).t;
register(M.contract(impl, { arbitraries: { M: { Tree: tree } } }));
```

**Outside the contract tests** are the factories of verified types (`MakeAvailableEmail`, with your repositories and
services) and the constraints without an expression where you pass no check. The model-based and rule scenario suites
can exercise application code through adapters.

#### When a generator runs out of valid inputs

Generated arbitraries use direct bounds such as `lines.length > 0`.
An invariant that relates fields, such as a total that must equal the sum of its lines, can reject almost every draw.
After 1,000 consecutive rejections the error names the invariants that rejected inputs and gives the exact
`arbitraries` key. Rejections are counted for each invariant, so the counts can add up to more than the number of draws.
Check that the model admits valid values, then build related fields from the same draw. In this example, `impl` is the
implementation you pass to the generated contract tests, and each `PlacedOrder` line carries an amount.

```ts
import fc from 'fast-check';
import { Sales, register } from './generated/domain/tests/index.js';

const { OrderId, OrderLine } = Sales.arbitraries();
const lines = fc.tuple(OrderLine, fc.array(OrderLine)).map(([first, rest]) => [first, ...rest] as const);
const placedOrder = fc
    .record({
        state: fc.constant('Placed' as const),
        id: OrderId,
        lines,
    })
    .map((order) => ({ ...order, total: order.lines.reduce((sum, line) => sum + line.amount, 0) }));
const options = { arbitraries: { Sales: { PlacedOrder: placedOrder } } };
register(Sales.contract(impl, options));

// Use the same options if you sample the state directly.
fc.sample(Sales.arbitraries(options).PlacedOrder, 5);
```

Include the state's other required fields and use the domain constructor if the total is a domain primitive.
The state arbitrary still checks its invariants, including on overrides. Command results are checked separately.

#### Compare a generated function with its previous implementation

When moving a pure function into the model, use `equivalent` from `domaintrail/testing` to compare the generated
function with its previous implementation. The helper works with any test runner without fast-check.
This Bun example uses `Review.canProceed` and the generated enum values from [Enum matches and grouped cases](#enum-matches-and-grouped-cases).

```ts
import { expect, test } from 'bun:test';
import { equivalent } from 'domaintrail/testing';
import { Review } from './generated/domain/index.js';

function oldCanProceed(action: Review.Action, ready: boolean, note: string, score: number): boolean {
    if (action === 'Approve' || action === 'Revise') return false;
    return ready && note.length > 0 && score >= 0;
}

test('the generated review decision agrees with the previous implementation', () => {
    const compared = equivalent({
        model: Review.canProceed,
        reference: oldCanProceed,
        inputs: [Review.ActionValues, [false, true], ['', 'x'], [-1, 0, 1]],
    });
    expect(compared).toBe(60);
});

test('review decisions agree across prepared histories', () => {
    const histories: Review.Action[][] = [[], ['Revise', 'Resume'], ['Resume', 'Revise']];
    const compared = equivalent({
        model: (history: Review.Action[]) => history.map((action) => Review.canProceed(action, true, 'x', 0)),
        reference: (history) => history.map((action) => oldCanProceed(action, true, 'x', 0)),
        inputs: [histories],
    });
    expect(compared).toBe(histories.length);
});
```

Supply one candidate list per parameter. Include all enum and Bool values when the product is small. For text and
numbers, choose representative values on both sides of each boundary and include the boundary itself where applicable.
Use `fc.sample` with generated `arbitraries()` to draw valid values of declared types. See the sampling example in
[When a generator runs out of valid inputs](#when-a-generator-runs-out-of-valid-inputs) (`dt guide tests`).
Write cases by hand for malformed stored data. To compare sequences, pass prepared histories as the candidates
for one parameter. Review the product of candidate counts before deliberately raising `maxCombinations`.

A passing test shows agreement with the chosen reference on the supplied combinations. To check agreement with a
query or another implementation, compare with that implementation. If reading or classifying records can change the
result, start both paths from the same stored records. Comparing functions on already-classified inputs skips that
step. List known differences as separate examples with their own expected results.

Both functions must be synchronous and pure, and must leave their arguments unmodified because the helper passes the
same values to both functions. The helper returns the number of combinations compared. It compares results deeply by
default and distinguishes `null` from `undefined`. Pass `equal(modelResult, referenceResult)` to use a custom
comparison. An empty candidate list or a product above `maxCombinations` (100,000 by default) fails before either
function runs.

<!-- topic: mutate -->
### Mutation testing with `dt mutate`

`dt mutate` finds changes to model functions and command requirements that your tests would let through. It tries one edit at a time in memory.
It replaces each operand of `&&` with `true` and each operand of `||` with `false`. For a ternary, it forces the
condition to `true` and `false`, or tries the operands when the condition is a logical chain. It applies the same edits
to each condition in a `first` and swaps neighbouring conditional branches before `else`. It skips a swap when the
results have the same text or when both conditions use `==` to compare the same expression with distinct literals or
enum values. It also negates each Bool-valued enum or union match arm for one matched value at a time. A
`comparison boundary` mutation toggles equality in `<`, `<=`, `>` or `>=`. It skips a comparison that is the
entire condition of a ternary, even with parentheses. The model and generated files stay on disk as written.
The test command can still make its own writes.

For each written `requires` clause with a condition, a `requires clause` mutation replaces that condition with
`true`. This includes factory commands and kind-specific `on` cases. A clause shared across states or kinds
counts once. Clauses declared without an expression and clauses already written as `true` are left out.

`dt mutate` does not try replacing enum-valued match arms. A `Not tried` line gives their count and the selected
functions that contain them, even when no mutations run. The count includes nested matches and counts one arm per
matched value in a group. If an arm's result is another match, a ternary or a `first`, only the eligible match arms
inside it count. Enum results of ternaries and `first` do not count, since the command already tries their conditions.
The line has no effect on verdicts, summary counts or the exit code.

Add a `mutate` section to `domaintrail.jsonc`:

```jsonc
{
  "mutate": { "runner": "bun", "tests": ["test/model/**/*.test.ts"] }
}
```

Set `runner` to `bun` for Bun's test runner or `node` for Node's test runner. The `tests` list contains globs relative to the
workspace. A file that resolves outside the workspace, including through a symlink, is rejected.
Use files with their own expected results. During the baseline and every mutation run, Bun and Node skip generated
contract and rule scenario cases registered through the generated `register`. Other tests in the same file still run.
The report names the configured files where it skipped cases and explains that their expectations follow the changed
model. With an explicit command after `--`, it reports the skip without file names. See
[Mutation testing in practice](#mutation-testing-in-practice) for choosing tests and reviewing the results.

`dt mutate` runs the workspace's test files. Running it on changes you do not trust executes their code, just as
`bun test` does. The command asks for no workspace approval.

Generate TypeScript, then select a context, function, aggregate, or command with `--only`.
Use `--changed` to select the functions and commands changed since a Git revision.

```sh
dt generate ts
dt mutate --only Review.canProceed
dt mutate --only Review.Task
dt mutate --only Review.Task.complete
dt mutate --only Review --timeout 10 --jobs 4
dt mutate --changed "$(git merge-base origin/main HEAD)"
```

Use `--only`, `--changed`, or both. Together they select the intersection. `--changed <ref>` compares the exact Git
commit with the working tree, including uncommitted edits. If the base branch has moved on, comparing its tip can
include other people's changes. Pass a merge base explicitly for a branch comparison, as in the example.

Use `--only Context` for a whole context, `--only Context.function` for one function,
`--only Context.Aggregate` for an aggregate's commands, or `--only Context.Aggregate.command` for one
command. If an aggregate and a function share a target, that target selects the function. Use the full
command target to select clauses on that aggregate.

The Git comparison uses whole written declarations. Function changes include signatures, bodies, string literals
and `@equivalentMutation` claims. A new or changed command selects every eligible clause, because checks
run in declaration order. This includes changes in the command's kind-specific cases. Formatting,
display labels and `///` descriptions leave the selection unchanged. The report gives the resolved commit,
selected and removed functions, selected commands, removed clauses (including those of removed commands),
and unselected model call sites that call selected functions. If the revision cannot be read, use `--only`.
With `--changed`, an empty selection or one without any mutations runs no tests and exits 0.

The command checks that each expected generated file matches a fresh generation before running any tests. It lists
missing, symlinked or stale files. Fix any output path symlinks and rerun `dt generate ts`.

Bun and Node load an in-memory overlay of the generated modules. The baseline uses the original model and
runs each matching file in its own process. It records duration and the functions and generated command checks
each file calls, including calls through other model functions or child processes that inherit the environment.
It also records which candidate clauses the check evaluated and whether they were violated. A clause after an
earlier refusal or outside its applicable kind or states is left unevaluated. A file that only imports the module
records no calls. If any files fail or time out, the command names them and exits before trying mutations.

Each mutation runs the files that reached the function or evaluated the clause, fastest first, and stops at the
first failure. This includes files that evaluated the clause only with inputs that satisfy it. When no selected test
calls a command's generated check, one `Not tried` notice gives the number of skipped clauses. A hand-written
implementation may enforce those rules itself. The notice has no effect on counts or the exit code. If the run has
only these notices, it exits 0 and reports that no mutation was tried.

The baseline and different mutations can run test processes in parallel. Set `--jobs <n>` to a positive integer
to limit how many processes `dt mutate` starts at once. The default is half the available logical cores
(`os.availableParallelism()`), rounded down, with a minimum of one. The same test file can run several times at once
against different mutations. Use `--jobs 1` if your tests share a port, a fixed file or a database.

A file that times out after running concurrently with another test process is retried once with no other test process
from the command active. The retry determines the result. A failing baseline file is also retried under these conditions.
If it passes alone, the baseline names it, suggests `--jobs 1` and exits 3 before any mutations run. Test output is
shown for baseline failures, baseline timeouts and runner errors. Long output is truncated.

`--timeout` sets the limit in seconds for one file in either phase. By default, each mutation uses 30 seconds
or three times that file's baseline duration, whichever is greater. With Bun, the per-test timeout is raised to
the file's limit. A timeout set in an individual test can be hit under load and count as a kill.

To run a whole test command for every mutation, pass it after `--`, for example
`dt mutate --only Review.canProceed -- bun test review.test.ts`. This form overrides the configuration,
runs sequentially and streams the command's output. It cannot be combined with `--jobs`.
For each context with function mutations, the baseline must pass and load its generated module directly through
Bun or Node. The default timeout is the larger of 30 seconds and three times the context's baseline duration.
Function mutations run the whole command. Requires mutations use that command's baseline records for the same
coverage and survivor reasons as configured runs.

| Verdict | Meaning |
| --- | --- |
| `killed` | A test run against the changed model failed. |
| `survived` | All the selected tests passed. For a requires clause, the report says whether a selected test violated it. If a test violated it and still passed, check its assertion on the result. |
| `no coverage` | No eligible test reached the function, or a generated check was called but never evaluated the clause. |
| `order untested` | The tests passed after swapping two `first` branches. The swap may be equivalent if the conditions never hold together. This verdict has no effect on the exit code. |
| `claimed` | The tests passed for a negated arm marked with `@equivalentMutation`. Review the reason and callers. |
| `stale claim` | The tests failed for a negated arm marked with `@equivalentMutation`. Remove the annotation. |
| `invalid` | The edit caused model errors and the tests were skipped for that mutation. |
| `timeout` | The test file or explicit command exceeded its limit. |
| `error` | The runner failed, for example when the explicit command exited without loading the selected module. |

Use `@equivalentMutation("reason")` on its own line before a single Bool-valued enum or union match arm in a function
when negating that arm has no observable effect for its callers. Split a grouped arm before annotating one value.
Explain the condition that makes the change equivalent. The annotation has no effect on evaluation, and the runner
still tries the negation. A passing test run can also mean the tests missed the change. In review, check the original
and changed expression, the reason, and the caller locations in the claim report. Check callers in hand-written code
separately because the report lists model callers only.

**Upgrade before annotating.** `dt` 0.21.0 and older report a syntax error on a `.dt` file with
`@equivalentMutation`. Before writing the first annotation, upgrade every place that runs `dt`, including local
installations and CI, and update the project lockfile.

| Exit code | Meaning |
| --- | --- |
| 0 | At least one mutation was valid, with no survivors, uncovered mutations, stale claims, timeouts or runner errors. Also when `--changed` finds no mutations or all candidate clauses belong to unused generated checks. |
| 1 | A mutation survived, had no coverage or had a stale claim. Any mutation timeouts still appear in the summary. |
| 2 | The original model has errors. |
| 3 | Usage, setup, baseline or runner failure, every mutation invalid, or a timeout with no exit-1 verdict. Runner errors take precedence. |
| 130 | Interrupted with Ctrl+C. |

The command is POSIX only and changes model expressions only. It leaves calling code outside the mutation scope.
`dt mutate` is experimental. Its output, set of mutations and options may change in a minor version.

<!-- topic: mutate-practice -->
### Mutation testing in practice

**Choose tests that call the model in memory.** Point `mutate.tests` at those files. Include a test that uses a
database, the network or another process only if that test is the only way to observe a mutation. If a run is slow,
time the matched test files individually to find slow files first.

You can include files that use the generated `register` for contract or rule scenario suites alongside your own
tests. `dt mutate` skips those generated cases because their expectations can change with the model. A file whose
only tests are skipped contributes no coverage unless other code in the file calls the model. Importing generated
arbitraries or other helpers is fine. If you run the generated cases yourself, for example by looping over `cases`,
leave those files out of `mutate.tests` so their expectations cannot decide a verdict. Ordinary test runs still run
the generated suites.

Calls to `modelBased` with a generated `<Aggregate>ModelSpec` run against the unchanged model during
`dt mutate`, including specs extended with object spread. The original model stays active through awaits in the
spec, adapter and implementation in the same process. Calls there contribute no mutation coverage. Other tests
in the same file, concurrent tests and hand-written specs can still detect mutations. Bun and Node both support
this behavior. With an explicit command, the runner still executes the whole command for switchable mutations.

Some mutations are generated separately because they also change artifacts outside the function. For these
mutations, `dt mutate` excludes any selected file or explicit command that runs a generated model-based check.
If no eligible test remains, the verdict is `no coverage`. The report names affected configured files and says
when the explicit command was affected. Use a compatible version of `domaintrail/testing` wherever the tests call
`modelBased`. The runner reports incompatible support when it loads an instrumented generated spec.

**Run at the scope of the change.** Use `--only Context.function` while editing a function and `--changed` with
the pull request's merge base for review. Select one command with `--only Context.Aggregate.command` or all
commands on an aggregate with `--only Context.Aggregate`. Run a whole context with `--only Context` after larger
test changes and before a release. `--changed` compares written functions and commands, so test edits alone
select no mutations.
Run `dt generate ts` first so the generated files match the model.

**Start with `no coverage`.** Call the uncovered function through a real use case, or use inputs that reach the
command clause by passing any earlier requirements. For a surviving clause that no selected test violated,
try an input that violates it. If a selected test violated it but passed without it, check that the test asserts
the refusal. An unused-check notice can point to a hand-written implementation that enforces the rule itself.

A survivor may also be a rule that the application layer already refuses earlier. A survivor alone cannot
establish a missing test. Results cover the selected tests only.

If a `comparison boundary` mutation survives, test the limit itself. For `age >= 18`, assert the expected outcome
at age 18, since ages on either side give the same results with `>`.

**Test the outcome the business rule demands.** Use values at the boundary and change one condition at a time
from a passing case. A member must be at least 18 and have signed a waiver to enter:

```dt
// admission.dt
context Admission {
  function canEnter(age: Int, waiverSigned: Bool): Bool { age >= 18 && waiverSigned }
}
```

Suppose the tests admit an 18-year-old with a signed waiver and deny an 18-year-old without one. In
`dt mutate --only Admission.canEnter`, replacing `age >= 18` with `true` survives because both tests use age 18.
Add this test to the same file, here `test/model/admission.test.ts` with the default generation output:

```ts
import { expect, test } from 'bun:test';
import { canEnter } from '../../generated/domain/Admission.ts';

test('a signed waiver does not admit a 17-year-old', () => {
    expect(canEnter(17, true)).toBe(false);
});
```

The mutation now fails the test because it admits the 17-year-old, so the report marks it `killed`.

**Explain equivalent mutations.** Use `@equivalentMutation("reason")` on an eligible match arm and give a reason
a reviewer can check against the rule and its callers. Where the annotation is unavailable, explain why the
mutation is equivalent in the pull request. Avoid adding a test that invents a distinction. Agents must preserve
the model's meaning when addressing survivors and provide evidence for any equivalence claim. Reviewers should
read the added tests and check the reasons for the claims.

**Use the results to find gaps.** Killing every mutation cannot show that the tests are sufficient. The command
never tries changing `==` or `!=`, reversing a comparison, changing a numeric constant or replacing an enum result.
Prioritize the business impact of a survivor over reaching a count of zero.

**Introduce CI as feedback first.** Survivors, `no coverage` and stale claims cause exit 1 on completed runs without
runner errors. In a GitHub Actions job triggered by `pull_request`, fetch full history to compute the merge base:

```yaml
steps:
  - uses: actions/checkout@v6
    with:
      ref: ${{ github.event.pull_request.head.sha }}
      fetch-depth: 0
  # Set up the runtime and install the project's pinned dependencies here.
  - name: Check mutations in changed model functions and commands
    continue-on-error: true
    env:
      BASE_SHA: ${{ github.event.pull_request.base.sha }}
    run: |
      base=$(git merge-base "$BASE_SHA" HEAD)
      bun run dt generate ts
      bun run dt mutate --changed "$base"
```

With `continue-on-error: true`, the step shows the result in the job log. Once the team can keep the run clean,
remove that setting and make the job a required check in the branch rules.

<!-- topic: validate-transition -->
### Validate one transition

Each aggregate with commands exports `validate<Aggregate>Transition(t, checks?)`. Its input is a discriminated union: the
command name, the aggregate before the command when it is not a create, the command params, and the observed command
result (`ok` with its success value or `err` with its error). The validator is a relational oracle for model-based
tests: it checks one transition against generated model checks and never receives or runs the implementation's decision.

Availability is checked for every result. For an error result, it then checks requirements and the declared error type.
For a success result it checks applicable choices, generated postconditions (`changes`, unchanged fields and `ensures`),
the resulting aggregate's invariants, and the exact event contract including event counts. It collects violations across
these checks; a postcondition check reports its first violated postcondition. When external checks exist, `checks` is
required and contains only the applicable groups: `requires: { command: CommandDeclaredRequires }`,
`choices: { command: CommandChoiceChecks }`, and/or `invariants: AggregateDeclaredChecks`. A command entry is required
when that command has external checks of that kind.

The result is `{ ok: true }` when every applicable check holds, otherwise `{ ok: false, violations }`. Each violation
has an `id`, `kind`, source text and `.dt` `site` (`file` and 1-based `line`); where inexpensive it also includes the
expected contract and observed `actual` value. Kinds are `availability`, `requires`, `error`, `choice`, `changes`,
`unchanged`, `ensures`, `invariant` and `events`. The function validates the supplied result only; it does not call the
command or decide what result should be produced.

<!-- topic: rule-scenarios -->
### Rule scenario tests

Opt a context in with `rules.contexts.<Context>: "tests"` in `domaintrail.jsonc` (see
[Configuration](#configuration)). `generate.ts.tests` controls the test output and runner. If you omit it,
`dt generate ts` uses the default test settings.
Its generated test module exports `ScenarioAdapter` and `scenarios(adapter)`. Register this suite with the same
runner as `contract(impl)`. The `policies` setting continues to govern whether the contract suite takes policy
handlers. A scenario expects delivery of applicable required policies. A missing optional policy is reported
as unsupported scope when the scenario needs its delivery.

Implement the context's generated `ScenarioAdapter` and pass it to `scenarios(adapter)`.
The generated `ScenarioItem`, `ScenarioCommand` and `ScenarioAggregate` types describe the items and qualified
names your adapter handles. A command name uses `Context.Aggregate:command`. A `RuleRefused` error uses
`Context.Aggregate.command`.

| Hook or option | Contract |
|---|---|
| `ScenarioAdapter.open(request, observe)` | Create a fresh session for `request.rule`, `request.item` and `request.schedule`. Seed two isolated families with valid starting states and inputs for the scheduled commands and controls. |
| `seed`, session `family` and `unrelated` | Supply distinct root keys. The harness chooses which is primary using the seed and reports that choice in the case name. |
| `target(command, family, attempt)` | Return the target record ID or reserve a new ID for a factory. Use the attempt to distinguish overlapping invocations. |
| `run(call)` | Invoke the application with the selected ID and any explicit `call.input`. Return `{ ok: true, outcome }` or `{ ok: false, error }`. |
| `read(aggregate, id)`, `matches(aggregate, reference, family)` | Read the persisted record by ID and enumerate every match on the reference, including a `unique` reference. |
| `snapshot(family)` | Return stable, structured-cloneable records and application effects. |
| `hold(family)`, `work(family)`, `deliver(family, reaction)` | Pause automatic delivery, expose pending and in-flight work, and run one occurrence explicitly. |
| `waitForInFlight(family)` | Optional. Await active work while queued work stays held. |
| `split(call)`, `overlapping.unsupported` | Supply a read/commit split or document why overlapping reads are unavailable. |
| `netEffect(family, item)`, `equalValueInput(command, family)` | Optional comparison and input hooks. The session hook takes precedence over the adapter hook. |
| `report(result)`, `dispose()` | Optionally receive an executed case's unsupported evidence or failure status on the adapter and release resources on the session. |
| `unmatched[clauseId].unsupported` | Document the missing scenario path. The exercise check still runs. |

Call and await the observer at the commit or refusal boundary, before later work changes the evidence. A commit
reports the command, outcome, instance and its prior record. A refusal reports the command, instance and
`reason: { kind: 'domain', error }` with the actual domain result's error, or
`reason: { kind: 'technical', reason }` for an operational refusal such as a version conflict or timeout.
Include the actual decision input on commits and refusals so the oracle can check requirements and proposed values.
Use the invocation's attempt ID so the harness can compare the reported observation with the returned result.
`snapshot` returns comparable plain data for the family's records, versions, events and other application effects.
Keep delivery bookkeeping in `work`. Participant changes require matching commit observations. If an occurrence
runs several subscribers together, use `RuleFamilySnapshot` with `kind: 'byRecord'` and observe every affected
record under the same delivery ID. Include record-owned versions, events and effects in that record's snapshot
value. Each changed record must match its observed commit. Independent effects must stay unchanged.

Hold automatic reactions per family and expose queued occurrences and in-flight work through `work`. `deliver`
runs one occurrence and allows it to be replayed by the same ID. Carry the originating attempt through reactions
and compensation. Use the delivery ID as the reaction target command's observed attempt so the suite can witness
its commit or refusal. A refusal or an explicit `{ kind: 'noop', reason, id }` can witness delivery when the target
is absent, its state or kind is outside the command's source states, or the descriptor identifies a data requirement
that can fail there. An explicit no-op always needs the intended target ID. Otherwise the delivery must commit the
target command. When an application-selected policy takes work outside the tracked family, return
`{ unsupportedScope: reason }` from `work` so the case reports the missing scope. If another adapter hook
cannot witness the requested scope, it can throw `UnsupportedRuleScope` with a reason. Supply
`waitForInFlight` when in-flight work can finish with queued deliveries held.

| Reported reason | Oracle check |
|---|---|
| `RuleRefused` | Check the rule ID, clause, command and root, then the generated predicate on the decision binding. A false claim fails. A factory attempt uses the reserved ID and reported join input. Missing binding or data can make a claim unsupported. |
| `CommandUnavailable` | Verify the source state or kind disallows the attempt. |
| Expression-backed local requirement | Verify `check<Command>Requires` for the observed source and input. A false claim fails. Missing input for a parameterized command leaves the claim unsupported. |
| Body-less requirement, declared error without a check, or verified-type error | The reason is recognized and unsupported as evidence. |
| Unknown domain error | Report a model gap. It earns no credit. |
| Technical refusal | Count it separately as unsupported under any scenario credit. It supplies no domain evidence. |

| Scenario credit | Required evidence |
|---|---|
| `refusal` | An observed refusal leaves the family unchanged. A checked `RuleRefused` exercises its clause. A competing rule claim can also exercise an independently established refusal when the command is available and the item's predicate holds. |
| `conditionalRefusal` | Check the same refusal evidence under the guard. A commit without a violation can leave the case unsupported. A false refusal claim or a violated `never` fails. |
| `success` | An attempt succeeds under the `allow` guard. A refusal fails when binding and eligibility establish that the command should succeed, or when the claimed reason is false. Proven blockers, missing evidence and technical refusals can leave a case unsupported. |
| `bothSucceed` | Observe both commits and check the outcome rule. A stated outcome leaves an unwitnessed pair unsupported. |
| `none` | Check applicable predicates and controls. The case supplies no admission assertion. |

- **Pre-drain and post-drain** model two ways the second command can meet outstanding policy work. Pre-drain
  serializes the command attempts while the first command's reactions remain queued. It checks applicable `never`
  clauses before delivery can repair a violation. Post-drain runs the first family's work before the second attempt.
  `settled` checks run at quiescence. The summary records rule-refused deliveries separately. Settlement and
  effect checks still need their own evidence. A reaction command runs through policy delivery.
  If its modeled prefix cannot prepare that delivery, the case reports the missing path.
- **Success controls** run commands alone and on an unrelated family. Adapters must retry or absorb technical
  conflicts in success controls so the invocation reports a successful commit. The duplicate-delivery case
  replays the same occurrence and compares family snapshots for idempotency.
- **Overlapping reads** use the session's `split` hook to finish both initial decision reads before either commit
  continuation runs. The harness can observe an `allow` guard becoming true at the first commit. A missing
  hook fails the overlapping case unless the adapter supplies `overlapping: { unsupported: "reason" }`.
- **Delivery orders** use fresh sessions and witness both policies reaching the same target from distinct
  origins. Supply `netEffect(family, item)` on the adapter or session to compare family-relative effects outside
  the participants in delivery-order and pre-drain runs against a fresh matched post-drain baseline. A missing
  comparison is reported separately from any credit earned.
- **Equal value** uses `equalValueInput(command, family)` on the adapter or session to supply the exact input.
  The harness passes it in the invocation. A commit without a violation earns no refusal credit. A missing
  hook is reported as unsupported.

- **Unsupported** means an individual case or comparison could not establish the evidence it needs. The
  reason explains whether to change a hook or model, fix the application, or accept an expected post-drain refusal.
  An unsupported comparison can coexist with admission or commit credit.
- **Never exercised** is a failing clause-level check. A clause with a credit-bearing item needs at least one case
  that earns credit. Other clauses need a complete guarded binding check at a paired commit.
- **Failing** means the oracle found a violation or inconsistent evidence, such as a successful command missing
  its commit observation. For a rule violation, fix the application decision and retain the boundary observation.

`ruleScenarioSummary(suite)` reports exercised cases, complete guarded commit checks, failures, unsupported
cases and comparisons, technical refusals, model gaps, net-effect comparisons and rule-refused deliveries.

#### Minimal in-memory adapter

This example uses the generated Shop fixture and a small in-memory command handler. In an application,
connect the same hooks to the real command handler, storage and policy queue. The queue in this example
only runs through explicit delivery.

```ts
import { Billing, register } from './generated/domain/tests/index.js';
import type { RuleInvocation, RuleReaction } from 'domaintrail/testing';

const adapter: Billing.ScenarioAdapter = {
    overlapping: { unsupported: 'this fixture has no separate read and commit stages' },
    open(_request, observe) {
        const family = 'order-1';
        const unrelated = 'order-2';
        const invoiceId = (key: string) => `invoice-${key}`;
        const orders = new Map([family, unrelated].map((id) => [id, { id, state: 'Draft' }]));
        const invoices = new Map([family, unrelated].map((order) => {
            const id = invoiceId(order);
            return [id, { id, order, state: 'Open' }];
        }));
        const pending = new Map<string, RuleReaction[]>();

        async function execute(call: RuleInvocation<Billing.ScenarioCommand | 'Billing.Invoice:void'>) {
            const { command, id, attempt, family } = call;
            const cancelling = command === 'Sales.Order:cancel';
            const paying = command === 'Billing.Invoice:pay';
            const aggregate = cancelling ? 'Sales.Order' : 'Billing.Invoice';
            const records = cancelling ? orders : invoices;
            const before = records.get(id)!;
            const input = call.input ?? (cancelling ? { reason: 'Requested' } : paying ? { paidAt: '2026-01-01T00:00:00Z' } : undefined);
            const fields = { command, id, attempt, family, aggregate, input };
            const allowedSource = cancelling ? before.state === 'Draft' : before.state === 'Open';
            const blocked = cancelling ? invoices.get(invoiceId(family))?.state === 'Paid' : paying && orders.get(family)?.state === 'Cancelled';
            if (!allowedSource || blocked) {
                const error = allowedSource
                    ? { type: 'RuleRefused', rule: 'Billing.CancelOrPay', root: family, clause: 'never', command: command.replace(':', '.') }
                    : { type: 'CommandUnavailable' };
                await observe({ ...fields, at: 'refusedAttempt', reason: { kind: 'domain', error } });
                return { ok: false, error } as const;
            }

            const outcome = cancelling ? 'Cancelled' : paying ? 'Paid' : 'Voided';
            records.set(id, { ...before, state: outcome });
            await observe({ ...fields, at: 'commit', before, outcome });
            if (cancelling) {
                const reaction = { id: `${attempt}-void`, policy: 'Billing.VoidCancelledInvoice', origin: attempt };
                pending.set(family, [...(pending.get(family) ?? []), reaction]);
            }
            return { ok: true, outcome } as const;
        }

        return {
            family,
            unrelated,
            target: (command, key) => command === 'Sales.Order:cancel' ? key : invoiceId(key),
            run: execute,
            hold() {},
            work: (key) => ({ pending: pending.get(key) ?? [], inFlight: 0 }),
            async deliver(key, reaction) {
                pending.set(key, (pending.get(key) ?? []).filter(({ id }) => id !== reaction.id));
                await execute({ command: 'Billing.Invoice:void', family: key, id: invoiceId(key), attempt: reaction.id });
            },
            read: (aggregate, id) => (aggregate === 'Sales.Order' ? orders : invoices).get(id),
            matches: (_aggregate, _reference, key) => [...invoices.values()].filter(({ order }) => order === key).map(({ id }) => id),
            snapshot: (key) => ({ order: orders.get(key), invoice: invoices.get(invoiceId(key)) }),
        };
    },
};

register(Billing.scenarios(adapter));
```

#### Adapters for database applications

Call and await `observe` after the transaction commits and before releasing messages to the broker. With a
transactional outbox, write the outbox rows inside the transaction and hold the relay until observation completes.
Use queries for `read`, all-match correlation lookups and family snapshots. Include the relevant rows, versions,
durable events and application effects, and return them in a stable order. Keep broker offsets, acknowledgement
state and attempt counters in delivery bookkeeping.

Use an isolated test queue or subscription and pause automatic consumption for the test families. Let `work`
report pending and in-flight deliveries. Run the actual consumer handler from `deliver` and retain the original
message envelope so the same message ID and payload can be replayed. Wait for the handler and any tracked
downstream work before declaring the family quiescent.

Place the split after the application's initial decision reads. Resume through the normal commit path, including its
concurrency controls. Shop uses a per-family lock around a guard recheck and save. In a database-backed application,
use a transaction that protects the entire family decision, for example by locking a common family row before
re-reading the guard and writing the outcome.

See `examples/shop/src/rule-scenarios.test.ts` for the adapter that holds Billing's void-invoice reaction and tests
the `CancelOrPay` rule. Generated decision JSDoc and question reports describe static model evidence. Run the
scenario suite to get execution evidence for the adapter's fixtures and schedules.

<!-- topic: model-based -->
### Model-based tests

Generated contract tests check one command call at a time. Model-based tests run sequences against an implementation
through an adapter, so they check how the application or persistence layer stores aggregates and publishes events as
commands are used over time. The generated `validate<Aggregate>Transition` remains the oracle for each domain
transition; the adapter is the real implementation under test.

The adapter is asynchronous and is specific to one aggregate:

```ts
interface Adapter<A, Id, Result, Event> {
    reset(): Promise<void>;
    execute(command: string, params: unknown, id?: Id): Promise<Result>;
    snapshot(id: Id): Promise<A | undefined>;
    drainEvents(): Promise<readonly Event[]>;
}
```

`execute` returns the command result, including its success aggregate and declared emitted events when successful. The
adapter stores that aggregate and queues the events that the application actually published. `snapshot` reads the
stored aggregate; `drainEvents` returns and clears the publication queue; `reset` clears the implementation between
generated runs.

For every step, the runner reads `before`, executes the command, drains published events, reads `after`, and calls
`validate<Aggregate>Transition({ command, before, params, result }, checks)`. It then checks persistence and events:

- On success, `after` must structurally equal the aggregate in the result. Drained events are sorted by event type and
  compared by full payload; ordering between different event types is ignored, while same-type events retain their order.
- On error, the stored aggregate must still equal `before`, and no events may have been published.
- Independently, before each command the snapshot must equal the abstract state: the aggregate from the last
  successfully validated result for that ID. This catches storage drift between commands.

The runner checks two separate properties. Both generate a shrinkable array of step descriptors with a length from zero
through `maxCommands` (12 by default). The sequence property runs 100 generated cases by default; `rejections` runs
150 to improve coverage of state-dependent rejection candidates. Set `runs` to use the same explicit count for both. A
step may be skipped; otherwise its generated index selects a command among those applicable in the current model state,
then generates params only for that command. Params are deterministically sampled from the selected command's
arbitrary, so replay uses the seed and path unchanged. Selection is uniform by default. Pass
`weights: { addItem: 8 }` to favor a self-loop command when useful states require many repetitions; unspecified weights
are 1 and a weight of 0 disables that command in generated steps. Uniform choice makes states that need many repeats
unlikely. Weights apply to both properties and are included in `onRunDetails`; supply the same options to replay a run.
By default, fast-check shrinks a failing case to a smaller counterexample. Set `endOnFailure: true` to stop at the first
failure without shrinking; this is useful for mutation checks that only need to establish that a defect is detected.
The reported failing case may be longer, and its replay path refers to that unshrunk case.
Params are drawn deterministically from
each command's generated arbitrary, so the same seed and replay path reconstruct the same run. Creates are ordinary
prefix commands: every create command is considered, and its own params arbitrary supplies its factory input. A create
whose ID is already in the model is skipped. Transition steps select a known aggregate ID by generated index. Each
successful result becomes the next abstract state. A successful step with no state or event change is retained in the
trace and marked `noOp: true`.

`rejections` uses the same descriptors to build a valid prefix, then injects one generated command and params pair at a
position selected from zero through the prefix length. Positions near the end are more likely, while an empty prefix
is still possible. The injected command is selected among model-rejected candidates: one unavailable in its target's
expected state, or one whose params fail `check<Command><Aggregate>Requires`. The adapter must return an error without
changing any modeled aggregate or publishing events. A rejected command that changes another known ID is also a
violation. External checks must be supplied through the spec when requirements, choices, or invariants need them.

`onRunDetails` reports one detail object per property, including the number of successful non-create sequence steps,
the ratio of successful creates to attempted creates, and the ratio of executed non-skip descriptors to generated
non-skip descriptors.
`propertyB.attempts` counts candidate params/target pairs checked for the rejection injection; `pre` counts those
rejected by model availability or requirements; `skipped` counts those that passed those checks; and `preRatio` is
`pre / attempts`. It measures the share of candidate pairs eligible for rejection, not the share of fast-check runs
that reached a precondition. A property with zero effective cases fails with a reason; set `property` to the other
property to run only that property.

Each aggregate with commands has a generated `<Aggregate>ModelSpec` beside its contract tests. It provides the command
flags, parameter arbitraries, availability and requirement checks, ID extraction, transition validator, and structural
equality. Pass it with an adapter to `modelBased`:

```ts
import * as SalesTests from '../generated/domain/tests/Sales.js';
import { modelBased } from 'domaintrail/testing';

test('Order persistence follows the model', async () => {
    await modelBased(SalesTests.OrderModelSpec, orderRepositoryAdapter, { seed: 42, runs: 200 });
});
```

A failing run reports its property (`sequences` or `rejections`), that property's fast-check `seed` and replay `path`,
and the replayed, shrunk command sequence including target IDs. Reproduce it with `{ property, seed, path }`; a path
without a property is an error. Each property uses its own deterministic seed; pass the reported seed unchanged. The
message truncates long paths, while `error.mbt.path` retains the full path. The thrown `ModelBasedError` also carries
`error.mbt`, the same details as a machine-readable object. Violations include ID, kind, source, expected and actual
values, and a model `site` (`file:line`) at the top level when the generated validator supplies one. Kinds are
`persistence` (saved aggregate mismatch), `events-published` (event list mismatch), `drift` (snapshot disagrees with
the abstract state), `oracle` (generated transition validator rejects the result), `availability` and `requires`
(implementation accepted an injected unavailable or requirement-invalid command), `rejection-side-effect` (a
rejected command changed the target's state, another modeled aggregate, or the event stream), and `stray-change` (an
unexpected creation under another known or candidate ID).

Event lists are sorted by event type and compared by full payload. Ordering between different event types is ignored;
events of the same type retain their relative order. The runner snapshots IDs in the abstract model and the current
candidate create ID; a stray write to an ID the model has never seen cannot be detected. The generated validator also
does not currently reject a `CommandUnavailable` result whose `command` or `state` fields are wrong; that result-shape
detail is outside the model-based harness checks.

For fast tests of reachable pure-domain states, `pureAdapter(commands, spec)` looks up the current aggregate and calls
the generated bound decision `commands[name]` in its create or transition form. It supplies an in-memory map and event
queue, storing successful aggregates and making their events available through `drainEvents`. For an unavailable
transition it fabricates a `CommandUnavailable` result from the model's availability predicate without calling the
bound decision. Use an application adapter to test the application's own unavailable-command handling, persistence,
and event publishing.

`modelBased` resolves to a `ModelBasedReport`:

```ts
interface ModelBasedReport {
    properties: {
        sequences?: { coverage: ModelCoverageItem[]; details: ModelBasedRunDetails };
        rejections?: { coverage: ModelCoverageItem[]; details: ModelBasedRunDetails };
    };
    coverage: ModelCoverageItem[]; // the merged view of the properties that ran
}

interface ModelCoverageItem {
    status: 'verified' | 'failed' | 'unverified' | 'unreachable';
    kind: 'transition' | 'outcome' | 'check';
    id: string;
    source: string;
    evidence?: { held: number; enforced: number; evaluated: number };
    checkGroup?: 'requires' | 'choice' | 'ensures' | 'invariant';
}
```

Transitions use generated command/source/outcome metadata, outcomes identify each command outcome, and checks use the
same stable IDs and kinds as `validate<Aggregate>Transition` violations: requires, choice, ensures, changes,
unchanged, and invariant. Check items include evidence counters for `held`, `enforced`, and `evaluated`. Each generated
outcome carries its own source states, kind, and postcondition IDs. This keeps kind and state branches separate, such
as `changeNote: Draft -> Draft` and `changeNote: Confirmed -> Confirmed`. Shared invariant items list all commands
that can evaluate them.

Static reachability starts at every create outcome target and follows transition branches to a fixed point, keeping
kind along each edge. An item without a source branch reachable from a create is `unreachable`; a reachable item that
was not exercised with its relevant check evaluation is `unverified`. A transition and outcome become `verified` only
after the result passes the generated transition oracle and persistence and event checks. A validator violation marks
a check `failed` only when both its stable ID and violation kind match; it marks the executed transition failed too.

Requires checks need both kinds of evidence: `held` increments only after a successful result whose outcome matches
the branch, when the command was available and the requirement held;
`enforced` increments when the command was available, that requirement failed, and the application rejected it with
the matching error. A requires check is `verified` only when both counters are nonzero. An availability-only rejection
does not count. Ensures, changes, and unchanged checks are evaluated only for the executed outcome; they are verified
after that outcome passes validation. A choice is verified only when validation evaluates it (an external choice needs
supplied checks). An invariant is verified when validation evaluates it on a resulting aggregate. Evidence counters
are committed only after the whole step passes validation, persistence, event, and side-effect checks. Violations
with a matching ID and kind are `failed`; otherwise missing evidence leaves a check `unverified`.

The merged report adds evidence from every property that ran, so held and enforced evidence can complete a requires
check across `sequences` and `rejections`. Any failure keeps the merged item failed; merged check status is otherwise
decided from the combined evidence. For transitions and outcomes, merged status is failed if either property failed it,
verified if either property verified it, and otherwise retains its static unverified or unreachable status. Only
properties that ran appear in `properties`; each contains its coverage and `ModelBasedRunDetails`.

`formatCoverage(report)` returns a text table with one row per merged item (`status | kind | id | source`). Check rows
show requires evidence in the status column, including `held only` and `enforced only`; other check groups show their
evaluated count.
Pass `coverage: { file: 'coverage.json' }` to write the same report as JSON through Node's filesystem API. On failure,
`ModelBasedError.mbt.coverage` contains the property reports and merged coverage, including failed items. A failure to
write this report on a failed run is attached as a note without replacing the original model-based error; on a
successful run, a write failure is a plain error that names the requested file. Generated specs expose `kindOf` only
for aggregates that declare kinds, so a domain field named `kind` is never mistaken for the aggregate kind.

The shop example's [Order model adapter](../examples/shop/src/app/model-adapter.ts) drives the actual use cases,
in-memory repositories, and event store. It supplies generated IDs and command time through the application's
providers, maps use-case results to the domain result shape expected by the generated spec, reads snapshots from the
Order repository, and drains events observed on the event bus. Its e2e test runs both properties with default options
and asserts that every Order transition, outcome, and check is verified, including held and enforced evidence for
each requires check. Its mutants drop items on repository save, save a wrong confirmation timestamp, or publish an
event after a rejected `addItem`; each is expected to fail on seeds 1 through 10.

<!-- topic: metadata -->
### Technical metadata

Technical fields (see [Domain fields and technical fields](#domain-fields-and-technical-fields)) are added by your code,
around the generated types. Keep the two apart in an envelope, `{ event, meta }`, rather than an intersection
(`E & Meta`): names cannot clash, and domain and technical fields stay separate. `dt` generates no envelope type.

```ts
// src/stored.ts — your code: metadata of stored events and aggregates
import type { Sales } from '../generated/domain/index.js';

export interface EventMeta {
    readonly eventId: string;
    readonly recordedAt: Date;
    readonly correlationId?: string;
    readonly causationId?: string;
}

/** What Sales records in addition. */
export interface SalesEventMeta extends EventMeta {
    readonly accountId: string;
}

export type Stored<E, M extends EventMeta = EventMeta> = { readonly event: E; readonly meta: M };

export type StoredSalesEvent = Stored<Sales.PersistentEvent, SalesEventMeta>;

export interface AggregateMeta {
    readonly version: number;
    readonly createdAt: Date;
    readonly updatedAt: Date;
}

export type Versioned<A, M extends AggregateMeta = AggregateMeta> = { readonly aggregate: A; readonly meta: M };

export interface OrderRepository {
    load(id: Sales.OrderId): Promise<Versioned<Sales.Order> | undefined>;
    save(order: Versioned<Sales.Order>, events: readonly Sales.OrderEvent[]): Promise<void>;
}
```

Metadata that only some kinds of event carry can be keyed by the event's `type`:

```ts
// src/meta-by-event.ts — your code
import type { Sales } from '../generated/domain/index.js';
import type { EventMeta } from './stored.js';

interface MetaByEvent {
    'Sales.OrderPlaced': { readonly channel: 'web' | 'store' };
}

export type MetaOf<E extends { type: string }> = EventMeta & (E['type'] extends keyof MetaByEvent ? MetaByEvent[E['type']] : {});

/** One envelope per kind of event, so that a union of events gives a union of envelopes. */
export type StoredEvent<E extends { type: string }> = E extends unknown ? { readonly event: E; readonly meta: MetaOf<E> } : never;

export const channelOf = (s: StoredEvent<Sales.OrderPlaced>): 'web' | 'store' => s.meta.channel;
export type StoredSalesEvents = StoredEvent<Sales.DomainEvent>;
```

<!-- topic: output-dirs -->
### Output directories

By default every context goes to `generate.ts.out`. Contexts listed in `generate.ts.contexts` go to their own
directory instead, e.g. a shared context into a package used by several applications. Each directory written to gets
its own `_runtime.ts` and an `index.ts` re-exporting only the contexts in it; a module imports other contexts by
relative path (`import type * as Common from '../../packages/shared/src/generated/Common.js'`). The runtimes are
identical, so values typed with one are accepted where the other is expected.

When those directories are packages of a monorepo, a relative path crosses from one package into another. Give the
context the module through which its package exports its generated code, next to its `out`:

```jsonc
{
  "generate": {
    "ts": {
      "contexts": { "Common": { "out": "packages/shared/src/generated", "module": "@acme/shared" } },
      "tests": {},
    },
  },
}
```

- Generated code in another output directory imports the context from the module (`import type * as Common from
  '@acme/shared'`; a value import when a generated check calls one of its functions); code in the same directory keeps
  the relative path. The package exports the context's generated module under that name (an entry pointing at
  `Common.ts`, or an index that exports all of it).
- With contract tests, the context's tests are written into its package, `<out>/tests` (with their own `index.ts`,
  and `_register.ts` with a runner; the package needs domaintrail and fast-check as dev dependencies), and the tests of other directories take its arbitraries from `<module>/tests`: the
  package exports its `tests/Common.ts` under that name. The options of a context's tests name the contexts whose tests
  are next to them and those of other packages they draw values from, so a package's tests import only the packages
  it depends on.
- `module` needs `out`. Keep one configuration for the whole repository: every context is still read, checked and
  generated together, and the Live View shows them all.

Each run replaces the files generated before (recognized by their header). The files written are recorded in
`generated.json` in the workspace's state directory, outside the workspace (see `dt guide config`, Where dt keeps its
files), and generated files of earlier runs that are no longer written (an output directory moved, a context removed)
are deleted, along with a directory left empty. Only recorded paths inside the root
and not reached through a symlink are deleted; other entries in that file are ignored. Other files are never deleted —
neither hand-written files nor generated files you edited — and generation stops instead of overwriting one.
<!-- topic: storming -->
## Event Storming (`.dtes`)

`.dtes` files hold **stormings**: Event Storming as text, next to the `.dt` files of the same workspace. A storming is
exploration, not a contract: which events happen and in which partial orders, then — at Design Level — who issues which
command, looking at which information, which aggregate or external system handles it and emits its events, and which
policy reacts to which event. The relations are Event Storming's grammar itself (ADR 0032): a command's body is its whole
row, read model → issuer → command → handler → events. Nothing is generated from
it, and no tool changes a `.dt` file because of it, or a `.dtes` file because of the model.

- **From a storming to a model (UC1).** Write events, timelines and hotspots only (Big Picture), and ask about what is
  unclear. Add actors, external systems, read models, commands, policies and aggregates as they are agreed (Design
  Level). Then propose the `.dt` model ([From a storming to `.dt`](#references-to-the-model-ref)), and add to the
  storming only the `ref`s that resolve. Never change existing `.dt` files without confirmation.
- **From a model to a storming (UC2).** Write a storming of the existing model, with `ref`s to its events, aggregates
  and commands, and walk concrete scenarios as timelines: the normal one, exceptions, retries, other contexts. Record
  what is unclear as hotspots. Report the diagnostics (mechanical inconsistencies between the two files) apart from the
  business findings (improvements of the model, made only when people decide them).

`dt check`, `dt fmt`, `dt open`, `dt collab` and `dt lsp` take the `.dtes` files with the `.dt` files: the default `sources` find
both, and a config that sets `sources` lists a `.dtes` glob itself (see [Configuration](#configuration)). `dt check`
fails on a `.dtes` error as on a `.dt` one. `dt generate ts` reads the `.dt` files only, and `.dtes` errors do not block
it. `dt show` shows the `.dt` model only. Keep the stormings in a directory of their own, `stormings/<name>.dtes`.

```dtes
// stormings/order-to-cash.dtes
/// From an order to its payment, across Sales and Billing.
storming OrderToCash "注文から入金まで" { // an ID, unique in the workspace, and an optional label
  event OrderPlaced "注文を受け付けた" {
    ref Sales.OrderPlaced // the .dt event it is (optional, fully qualified)
  }
  event OrderConfirmed "注文が確定した" {
    ref Sales.OrderConfirmed
  }
  event OrderCancelled "注文が取り消された" {
    ref Sales.OrderCancelled
  }
  event RefundRequested "返金が依頼された" {
    ref Sales.RefundRequested
  }
  event InvoiceIssued "請求書が発行された" // no counterpart in the model: no ref
  event InvoicePaid "請求書が支払われた" {
    ref Billing.InvoicePaid
  }
  event PaymentFailed "支払に失敗した"
  event PaymentAuthorized "与信が通った" {
    from PaymentService // a fact the payment service decided: we only record it
    level design // a detail of the mechanism: shown at Design Level only
  }

  actor Customer "顧客"
  external PaymentService "決済サービス" // issues a command (by), handles one (handledBy) or sends an event (from)
  readmodel OrderTotal "注文金額" {
    from OrderConfirmed // the events it is fed from
  }

  aggregate Order "注文" {
    ref Sales.Order
  }
  aggregate Invoice "請求書" {
    ref Billing.Invoice
  }

  command PlaceOrder "注文する" {
    by Customer
    handledBy Order
    emits OrderPlaced
  }
  command CancelOrder "注文を取り消す" {
    by Customer
    handledBy Order
    emits OrderCancelled
  }
  command ConfirmOrder "注文を確定する" {
    ref Sales.Order.confirm // Context.Aggregate.command
    by Customer // who issues it: an actor or an external system
    handledBy Order // who handles it: exactly one aggregate or external system (or an open hotspot asking)
    emits OrderConfirmed // what comes of it, produced by its handler
  }
  command IssueInvoice "請求書を発行する" { // issued by the policy below: no `by`, no `reads`
    ref Billing.Invoice.issue
    handledBy Invoice
    emits InvoiceIssued
  }
  command RecordPayment "入金を記録する" { // on what the payment service sends, our invoice decides
    ref Billing.Invoice.pay
    by PaymentService
    handledBy Invoice
    emits InvoicePaid, PaymentFailed // possible outcomes: neither all of them nor exclusive
  }
  command RefundOrder "返金する" {
    by Customer
    emits RefundRequested
  }

  policy BillConfirmedOrder "確定した注文に請求する" { // from Sales to Billing: a policy may cross contexts
    on OrderConfirmed // when this happens,
    reads OrderTotal // looking at this (the policy decides),
    issues IssueInvoice // it issues this one command
  }

  timeline Normal "通常の注文" {
    OrderPlaced
    OrderConfirmed
    InvoiceIssued
    PaymentAuthorized // hidden at Big Picture: InvoiceIssued is then followed by InvoicePaid
    InvoicePaid
  }
  timeline PaymentRetry "支払の再試行" {
    OrderPlaced
    OrderConfirmed
    InvoiceIssued
    PaymentFailed
    PaymentFailed // again: another occurrence
    InvoicePaid
  }
  timeline CancelAfterConfirm "確定後の取消" {
    OrderPlaced
    OrderConfirmed
    group Cancelled "取消の結果" { // one step, no order inside
      OrderCancelled
      RefundRequested
    }
  }

  hotspot RetryLimit "支払は何回まで再試行する？" {
    on PaymentFailed
  }
  hotspot WhoRefunds "返金は何が処理する？" { // not decided: asked, never guessed (S024 is off while it is open)
    on RefundOrder
  }
  hotspot IssuedEvent "請求書の発行をイベントにする？" {
    on InvoiceIssued
    status resolved
    resolution "する。Billing に InvoiceIssued を追加する"
  }
}
```

| Element | What it is | Its clauses |
|---|---|---|
| `event` | something that happened in the business, a fact in the past tense | `ref Context.Event`, `from <external>`, `level design` |
| `actor` | a person or role that may issue commands | none |
| `external` | an external system that may issue commands, handle them, or send events | none |
| `command` | an operation someone attempts | `ref Context.Aggregate.command`, `by`, `on` (the events the actor issuing it reacts to), `reads`, `handledBy` (exactly one, or an open hotspot), `emits` |
| `policy` | a business rule: when one of its events happens, it may issue its command | `on` (one or more), `reads` (what it looks at to decide), `issues` (exactly one command); `by <actor>` when a person applies it |
| `aggregate` | a candidate consistency boundary that handles commands | `ref Context.Aggregate` |
| `readmodel` | information that whoever decides (a command's issuer, or a policy) looks at | `from <event>` |
| `hotspot` | a question or an important point, open or resolved | `on` (one sticky at most), `status`, `resolution` |
| `timeline` | a partial time order of events | event IDs and groups |
| `group` | events of one step of a timeline, without an order among them | event IDs, each once |
| `exception` | an exception from the main flows: a timeline that branches off one | event IDs and groups, then `then <Event>` (optional) |
| `stage` | a time section of the flow: its main flows and exceptions | `after <Stage>` (at most one), then `timeline`s and `exception`s |

- `kind ID "label"`, with a `{ … }` body for clauses, one per line. `///` lines above a declaration are its
  description. The IDs of a storming are one namespace across kinds, timelines and groups included; a clause or a
  timeline names an element of the same storming by its ID (never one of another storming).
- **The relations are Event Storming's grammar** (ADR 0032), and the only keywords: a command is issued `by` an actor
  or external system (several are alternatives), who `reads` read models to decide it; it is `handledBy` an aggregate
  or an external system, which `emits` its events; a policy is `on` events, `reads` read models and `issues` one
  command (S031; a command a policy issues has no `by` and no `reads`: the policy is its issuer and decides, S025,
  S030); a read model is fed `from` events; an event that arrives
  without a command of ours comes `from` an external system; a hotspot is `on` any sticky. A command issued `by` an
  actor may be `on` the events that person reacts to (ADR 0032 §14): a person's judgement on noticing the event, not
  a rule. A rule you can say in one sentence (「〜したら必ず〜する」) is a policy, `policy { by <actor> }` when a person
  applies it by hand; unsure which, a hotspot, never a guess. A list is one clause, `emits A, B`. Only a policy
  connects two commands. A command is a whole row: without its issuer, `handledBy` or
  `emits` it is an error (S024), and so is an actor, external system, aggregate or read model that no relation names
  (S027) — unless an open hotspot is `on` it. **Never fill a relation by guessing**: what is not decided is a hotspot
  `on` the element, asking it. `dt guide dtes-quick` is the syntax on one screen.
- **From outside, and on a schedule.** `event E { from Ext }` when we only record a fact the outside system decided; a
  command `by Ext` when our aggregate decides something on what it sends. A schedule is a time event
  (「毎晩2時になった」) and a policy `on` it, not an external system called "batch". A policy may be `by` an actor: a
  rule a person applies by hand.
- **Relations are possibilities**, never execution: several `by`s are alternatives; `emits` lists outcomes that may
  happen, neither required, exclusive nor complete; a policy is evaluated when any of its `on` events happens and may
  issue its command, with no guarantee that it runs. A policy issues one command (S031): several commands are several
  policies, each with what it looks at. A policy needs no context of its own and may cross contexts. `reads` says that
  the information is used to decide, by whoever decides (the issuer of a command, or a policy), not how it is read.
- **Timelines** hold event IDs and groups only. A timeline is partial and proves no causality; an event may appear in
  several timelines and several times in one, each an occurrence of its own; timelines are never merged into one global
  order. A group is a set: its order and ID carry no meaning. An event in no timeline is fine.
- **Stages, main flows and exceptions.** A flow in several phases is a `stage` per phase, in time order, each
  `after` the one before it. In a stage, a `timeline` is a main flow and an `exception` an exception: written so,
  never guessed from the order. The first `timeline` is the *trunk*, drawn as one straight row through every stage.
  Every other timeline starts with the step it branches off at, written again: a step of the trunk (its first, to share
  the start), or of another timeline that branches off itself. An exception may end with `then <Event>`: it returns to
  that step of a main flow, of its own stage first, or of a later or earlier one. Another normal path is another
  `timeline` from its branch event. Events stay declared in the storming, and may appear in several stages. Once a
  storming has stages, every timeline is in one (S020); without stages, `exception`s and `then` work the same at the
  top level, and a storming with neither keeps its timelines as before.
- **Design Level only.** An event with `level design` is a detail of the mechanism (a reservation, an authorisation,
  an internal failure or retry) rather than a business fact: Big Picture leaves it out, and Design Level shows it.
  Without the clause, an event is shown at both levels; `level design` is the only level (S016), on events only, and
  its place is the last clause, after the `ref`. To show such an event at Big Picture too, remove the clause.
- **Hotspots** are `open` unless `status resolved`, which needs a `resolution "…"`. Resolved means the business agreed,
  not that the `.dt` model has it. Keep the resolved hotspots that matter (an exception, a boundary, an invariant) and
  delete the trivial ones: git keeps the history.
- Not in the DSL: positions and layout, conditions, guards, compensation, ordering or transactions. Not diagnosed:
  Big Picture completeness (events in no timeline or not referenced, read models without `from`, elements without
  `ref`), timeline order against the causal relations, and policies across contexts.
- `dt fmt` formats a storming: 2 spaces per level, each element, clause, timeline step (`then` included), group event
  and timeline of a stage on its own line, an element without clauses on one line, comments kept. It puts the clauses
  of a body in one order, each with its comments: `ref`, `by`, `reads`, `handledBy`, `emits`, `on`, `issues`, `from`,
  `status`, `resolution`, `level`; in a policy `on`, `reads`, `issues`, `by` (「〜が起きたら、〜を見て、〜を出す」); in
  a command `by`, `on`, `reads`, `handledBy`, `emits`.
- Files written for v0.1 (`actor X`, `target X` in a command) are errors (S023), and so are the `reads` of a command a
  policy issues written for 0.8 (S030): `dt migrate dtes` rewrites them.

A storming in stages:

```dtes
// stormings/certificate.dtes
/// A resident certificate from a convenience store: what is prepared, then issued, then handed in.
storming CertificateIssuance "住民票のコンビニ交付" {
  event CertificateAsked "住民票を頼まれた"
  event MethodResearched "取り方を調べた"
  event LeftWithCard "カードを持って出た"
  event StoreVisited "コンビニに行った"
  event CardRead "カードを読み取った"
  event PinEntered "暗証番号を入力した"
  event PinLocked "暗証番号がロックされた"
  event PinReset "暗証番号を再設定した"
  event FeePaid "手数料を払った"
  event CertificateIssued "証明書が発行された"
  event CertificateHandedIn "証明書を提出した"

  hotspot ResetWhere "再設定は市役所だけ？" {
    on PinReset
  }

  stage Preparation "準備" {
    timeline PrepareFlow "通常" { // the first timeline: the trunk
      CertificateAsked
      LeftWithCard
    }
    timeline ResearchFirst "調べてから" { // another normal path, from the step it shares
      CertificateAsked
      MethodResearched
      LeftWithCard
    }
  }
  stage Issuance "コンビニでの発行" after Preparation {
    timeline IssueFlow "通常" {
      StoreVisited
      CardRead
      PinEntered
      FeePaid
      CertificateIssued
    }
    exception Locked "暗証番号のロック" { // branches off at CardRead, written again
      CardRead
      PinLocked
      PinReset
      then PinEntered // back to the main flow
    }
  }
  stage Submission "提出" after Issuance {
    timeline SubmitFlow "通常" {
      CertificateHandedIn
    }
  }
}
```

<!-- topic: dtes-quick -->
### The `.dtes` syntax on one screen

A storming's relations are Event Storming's grammar (ADR 0032): each command's body is its whole row, read model →
issuer → command → handler → events (event → issuer, when the actor issuing it reacts to an event: `on`); a policy's
body is its row, event → read model → policy → command. `reads` is on
the row of whoever decides: the issuer's command, or the policy. Write in this style, clauses in this order (`dt fmt`
keeps it).

```dtes
// stormings/dispatch.dtes
storming Dispatch "配車" {
  event RequestReceived "依頼を受け付けた" {
    from OrderSystem // a fact the outside system decided: we only record it
  }
  event NightlyCutoff "毎晩2時になった" // a time event: a schedule is an event and a policy, not an external "batch"
  event CarAllocated "配車を組んだ"
  event AllocationFailed "配車できなかった"
  event DriverNotified "ドライバーに知らせた"
  event RequestCancelled "依頼が取り消された"
  event RequestHeld "依頼を保留した"

  actor Dispatcher "配車担当"
  external OrderSystem "受注システム"
  external Messenger "通知サービス"
  readmodel UnassignedRequests "未割当の依頼" {
    from RequestReceived // the events it is fed from
  }
  aggregate AllocationPlan "配車計画"

  command BuildAllocation "配車を組む" { // issued by a policy: no `by`, and no `reads` (the policy has them)
    handledBy AllocationPlan // who handles it: an aggregate or an external system, exactly one
    emits CarAllocated, AllocationFailed // its outcomes, produced by the handler
  }
  command NotifyDriver "ドライバーに知らせる" {
    handledBy Messenger
    emits DriverNotified
  }
  command CancelRequest "依頼を取り消す" {
    by OrderSystem // who issues it: an actor, or an external system when our aggregate decides on what it sends
    handledBy AllocationPlan
    emits RequestCancelled
  }
  command HoldRequest "依頼を保留する" {
    by Dispatcher
    reads UnassignedRequests // what the issuer looks at to decide
    handledBy AllocationPlan
    emits RequestHeld
  }
  command ReassignByHand "手で配車し直す" {
    emits CarAllocated
  }
  command CheckHeld "保留を確かめる" {
    by Dispatcher
    on RequestHeld // a person's judgement on noticing the event, not a rule (a rule is a policy)
    reads UnassignedRequests
    handledBy AllocationPlan
    emits CarAllocated
  }

  policy AllocateAtCutoff "2時になったら配車する" { // a rule from an event to a command (a person's judgement is a command's `on`)
    on NightlyCutoff
    reads UnassignedRequests // what the policy looks at to decide
    issues BuildAllocation // one command per policy
  }
  policy NotifyWhenAllocated "配車したら知らせる" {
    on CarAllocated
    issues NotifyDriver
  }
  policy CallBack "失敗したら組み直す" {
    on AllocationFailed
    reads UnassignedRequests // what the person applying it looks at
    issues ReassignByHand
    by Dispatcher // a rule a person applies by hand: the policy issues the command, without `by` in it
  }

  hotspot WhoReassigns "手配車は何が処理する？" { // not decided: asked, never guessed
    on ReassignByHand
  }

  timeline Normal "通常" {
    RequestReceived
    NightlyCutoff
    CarAllocated
    DriverNotified
  }
}
```

| In | Relation | Names | Means |
|---|---|---|---|
| `command` | `by` | actor, external | who issues it (none when a policy `issues` it) |
| `command` | `on` | event | the events the actor issuing it reacts to, by judgement (only with `by` an actor) |
| `command` | `reads` | read model | what the issuer looks at to decide (none when a policy `issues` it) |
| `command` | `handledBy` | aggregate, external | who handles it and produces its events (exactly one, or an open hotspot) |
| `command` | `emits` | event | its possible outcomes |
| `policy` | `on` | event | when the event happens, … |
| `policy` | `reads` | read model | … looking at the read model, … (what the policy decides with) |
| `policy` | `issues` | command | … it issues the command (exactly one) |
| `policy` | `by` | actor | the person who applies the rule by hand (optional) |
| `readmodel` | `from` | event | the events it is fed from (optional) |
| `event` | `from` | external | it arrives from outside, without a command |
| `hotspot` | `on` | any sticky | the question is about it (one) |

- Only these keywords; a list is one clause, `emits A, B` (`dt fmt` merges `by A` and `by B` into `by A, B`).
  `actor` and `target` inside a body are v0.1 (S023), and `reads` on a command a policy issues is 0.8 (S030):
  `dt migrate dtes` rewrites them.
- **From outside.** `event E { from Ext }` when we only record a fact the outside system decided (an order arrived, a
  payment was authorised); a command `by Ext` when, on what it sends, our aggregate decides something (accepts or
  rejects it).
- **On a schedule.** A time event (「毎晩2時になった」) and a policy `on` it, not an external system called "batch".
- **A rule or a person's judgement.** A rule you can state in one sentence (「失敗したら必ず組み直す」) is a policy, `by`
  the actor when a person applies it by hand; a person who notices an event and decides to issue a command is that
  command's `on`. Unsure which: a hotspot, never a guess.
- Errors, each with a fix in its hint: a target of the wrong kind (S003: `by` an aggregate is `handledBy` it, `reads`
  an event is a read model fed `from` it, `emits` a command is a policy between them); a relation the element does not
  take (S006: a command never `issues`); a second `handledBy` (S004); a command without its issuer, `handledBy` or
  `emits` (S024); `by` on a command a policy issues (S025); a relation twice (S026); an actor, external system,
  aggregate or read model that takes part in no relation, at Design Level (S027); an event both emitted and `from` an
  external system (S028); `reads` on a command a policy issues, which belongs in the policy (S030); a policy issuing
  more than one command, to split (S031); `on` on a command without `by` (S032: a rule is a policy's `on`; the hint
  names the policy issuing it); `on` on a command `by` an external system (S033: that is a policy issuing a command
  handled by it). An info (S029) points at an event nothing produces at Design Level (a time event a policy, or a
  person issuing a command, reacts to aside).
- **Not decided yet? Never guess.** Do not invent an actor, an aggregate or an event to make S024, S027 or S008 go
  away: put a `hotspot` `on` the command, policy or element, asking what is missing. While it is open, that element's
  incompleteness is not an error, but `dt check` lists it and the Live View draws its empty slot dashed; when it is
  resolved, write the relation.
- Big Picture (events, timelines, hotspots on events, and no command or policy) needs none of this.

<!-- topic: storming-refs -->
### References to the model (`ref`)

An event, an aggregate or a command may have one `ref`: the `.dt` symbol it is (the same concept, not a loose
relation). It is always fully qualified, and never resolved by a simple name or a guessed context:

| Element | `ref` | Names |
|---|---|---|
| `event` | `Context.Event` | an event of the model |
| `aggregate` | `Context.Aggregate` | an aggregate |
| `command` | `Context.Aggregate.command` | a command of that aggregate |

- A `ref` is optional: leave it out while the model has no such symbol, and nothing warns about an element without one,
  or about a model element that no storming mentions. Policies, actors, externals, read models, hotspots, timelines
  and groups have no `ref`: a `.dt` policy is not the counterpart of a storming's policy (below).
- S010 / S011 report a `ref` that is not fully qualified, names nothing or names another kind. When the `.dt` files do
  not parse, the `ref`s are not checked.
- **Contract warnings**, only for what is provable: S012 when a command's `ref` is a command of another aggregate than
  the `ref` of the aggregate it is `handledBy`; S013 when a command `emits` an event whose `ref` the `.dt` command never emits (a `.dt`
  command emits exactly the events of its `emits`, and none on an error). An event that the `.dt` command emits but the
  storming does not list, an `emits` of an event without `ref`, and a different multiplicity are not diagnosed.
- No tool rewrites either side: after a change of the model, the broken `ref`s are reported and fixed by hand (the
  language server goes to the `.dt` declaration of each part of a `ref`).

**From a storming to `.dt`.** An event becomes an event of the context that owns it, an aggregate an aggregate, a
command a command of the aggregate it is `handledBy` (lower camel case: `ConfirmOrder` → `Order.confirm`), with its `emits`
decided as a contract (exact, unlike the storming's). A storming's policy becomes, where it is a reaction the business
relies on, one `.dt` policy per event and command, `policy P when Event -> Aggregate.command` in the context of the
command ([Reactions to events](#reactions-to-events-policies)): deciding which pairs those are is modeling, not an
expansion of its `on` and `issues`. Actors, external systems and read models have no `.dt` counterpart; a resolved
hotspot is a decision to model (an error, a requirement, an invariant). Then add the `ref`s that resolve.

<!-- topic: storming-views -->
### Views of a storming

A storming is viewed along two independent axes, neither of which changes the `.dtes`:

- **Level.** *Big Picture* shows the events, the timelines' order, groups and hotspots. *Design Level* adds actors,
  external systems, commands, policies, aggregates, read models and the relations, and the events marked
  `level design`. Big Picture hides the details of the same file; it is not an earlier version, and every event
  without `level design` is there. A timeline's order there skips the hidden events (their neighbours are joined),
  a group of hidden events only is not drawn, timelines that differ only in hidden events share their start, a
  hotspot on a hidden event is shown without its line, and a hotspot on a sticky of Design Level (a command, a policy,
  …) is not shown.
- **Scope.** The *integrated canvas* shows every timeline, the events in no timeline and every element. A storming
  with stages also has a view of each *stage* (its main flows and exceptions, drawn as on the integrated canvas). *One timeline*
  shows its events, plus each one-hop path event → policy → command → event whose two events are both in that timeline,
  the commands that emit one of its events (their cause, as on the integrated canvas), the issuers, read models and
  handlers of those commands, the events of the view that feed those read models, the external systems its events come
  from, and the hotspots on its events and on those elements. A stage's view picks them the same way over the stage's
  events. Longer chains are not followed (a command's policy is shown only on such a path), and a hotspot without `on`
  is shown on the integrated canvas only.

The integrated canvas draws each event once, without group frames: the time order is one dashed arrow per pair of
consecutive events, naming the timelines it belongs to when not all of them do, and an event that repeats loops back
to its note. One timeline draws each occurrence of an event, and a group as a frame. Drawing an event once does not
make two occurrences the same happening, so read a path along one timeline's name. The lines have three looks: a thin
solid arrow (流れ) for every relation between stickies, a dashed arrow (時間) for the time order where the placement
cannot show it, and a quiet line without a head (問い) from a hotspot to its sticky. Relations are possibilities, not
"happened". Hovering or selecting a line says what it means in plain words (「配車を組む は 配車組 が処理する」), and
selecting it keeps its two stickies in full view.
Design Level reads left to right as Event Storming does (ADR 0032): read model → issuer (an actor or external system,
stuck on top of its command when no read model leads to it) → command → handler (an aggregate or external system) →
event → policy → the command it issues → … A read model goes to whoever looks at it to decide: a command's issuer, or a
policy (read model → policy, the read model just before the policy), or the actor applying a policy by hand (read model
→ actor → policy). When that read model is fed by the event that triggers the policy, the path through it says the
trigger, and no event → policy line is drawn beside it. An event an actor reacts to (a command's `on`) goes to that
actor beside the command, event → actor → command, from the event's note at the nearest step at or before the
command; such an actor is not stuck on its command either, and when the event feeds a read model that actor looks
at, the path through the read model says it and no event → actor line is drawn beside it. A command goes to its handler, which decides and emits
the command's events, so the `emits` arrows start at the handler; a command without `handledBy` emits them itself.
At Design Level no line joins two events in time order where the placement shows it (the steps left to right): only an
exception's branch and its `then` are drawn, and the branch only where the design's lines (event → read model → issuer
→ command → handler → event, say) do not already join its two events — the exception's label stays either way (Big
Picture draws the time order). An issuer or handler an open hotspot
leaves undecided is an empty dashed note where it would stand («未決定» 何が処理する？), so a silenced gap stays in view;
`dt check` lists them too. An
event that arrives `from` an external system has that system before it. A hotspot is stuck on top of the sticky it is
`on` (an event, a command, a policy, …), not a step of the flow.
A hotspot with `status resolved` is drawn paler, with a green check in its corner and a fainter `on` (hovering it shows
its `resolution`), so the open ones stand out; to settle one, ask the AI in the chat.
At Design Level an issuer, a read model and a handler are drawn next to each command that uses them, one note per
command — except that commands converging on the same event note through the same handler share one handler note
before it (its arrow to the event stands for all their `emits`; hovering it names them), and an external system an event comes from next to each note of that event, so their lines stay short (one
that nothing uses is drawn once). Where one view draws an event at several steps (a timeline's view, a stage, a
storming with stages), a command is drawn before each step of its events, with its own issuer, read model and handler,
a policy after each step of the events it is `on`, and a hotspot on each note of its sticky, so every chain reads left to right into its own event.
Lanes side by side at one step (an exception beside its main flow, its first event where the main flow's is) are
alternatives at the same time: a command, a policy and their copies are drawn once there, in the band of the topmost
lane, with a line to the event of each lane (ADR 0032 §13). Selecting any of these notes
selects the element and marks its other notes with a fainter dashed ring.
Every note is a square of the same size: a long label is drawn smaller, and one too long even then is cut short with
«…» (hovering it shows the whole label; S015 warns about it), so keep labels short (about 12 Japanese characters).
The layout is automatic, left to right; positions are kept in the workspace's cache directory, outside the workspace
(`layout.json`; `dt guide config`), never in the `.dtes`.
詰めて表示 in the canvas's controls closes up the gaps between the notes (every diagram, remembered per browser), and
印刷 in the view bar's 書き出し menu prints the diagram alone, fitted to one landscape page (Ctrl+P too), and its PNG
and SVG save it as a file (`dt export svg` draws the same SVG without a browser; `dt guide export`). In
`dt open`, the イベントストーミング world shows one storming at a time, with the storming and the timeline picked as
its view bar's subject (a breadcrumb at the left) and the level next to them; selecting a note shows the element, its `ref` and relations, and the timelines an event appears in (and
デザインレベルのみ for an event marked `level design`).
Selecting notes shows a toolbar above them, and 「…」 or a right-click the menu of every action on them: add them to the
chat (`Enter`), edit the label and the name (`F2`, or a double-click), see the `.dt` element of a `ref` or a timeline
the event is in, put a hotspot on any sticky but a hotspot (its question only: written at once, the AI names it afterwards), write a hotspot's resolution, copy a link to the note (`⌘⇧C`); 探す in the app bar (`⌘K`) finds
actions, notes and the domain model's elements by name. Editing is in a session only (below). After a jump to the domain model or another
timeline, the detail's back button (and the browser's Back) returns to the storming as it was shown.

A storming with stages or exceptions is drawn in time order instead: the stages left to right, each a labelled frame,
one column per step, the trunks as one straight row through every frame (the `after` arrow joins one trunk's end to
the next one's start). Every other timeline hangs below the step it branches off at, on a row of its own flowing right
and named by its label: the other main flows first, then the exceptions. The step an exception branches off at is one
note for both; a dashed arrow goes from an exception's last step back to the step of its `then`. At Design Level each step is a group of columns — read models (on the row of the issuer that looks
at them), commands (their issuers on top, a hotspot on the command above them), handlers (aggregates and external
systems, and the external system an event comes from), the event (its hotspots on top), policies (their hotspots on
top) — and the elements stand in a band above the row of the event
they belong to, an exception's on its own lane: the chain reads left to right into each event. The timeline picker
lists すべて and the main flows (the trunks of every stage are one main flow); one main flow is drawn where すべて draws
it, the other main flows and the exceptions branching off them left out, a stage left empty dashed. The exceptions are a
layer over the canvas (the toggle 「↳ 例外」 beside the breadcrumb): excluded, the canvas is laid out without their steps,
the events only they have, the hotspots on those events and their `then` arrows; its ▾, a lane's label on the canvas or
an exception's row in the navigator emphasizes one, its path dark and the rest faint. Clicking a stage's frame selects
it (its main flows and its exceptions); its row in the navigator brings the frame into view.

<!-- topic: storming-rules -->
### Diagnostics of a storming

S001–S009 and S014–S033 need only the storming. S010–S013 and S035–S036 check its `ref`s against the model. S034 needs
`dt check --storming-level=design-level`. Each example below is a whole
file with that one problem. Syntax errors are `SYNTAX`: an unknown keyword or clause, a `ref` or clause in a timeline or
group, a declaration outside a storming or inside a body, a nested group, an empty group, a keyword used as an ID
(`by`, `handledBy` and `from` included), a list with a comma too many (`emits A,`).

**S001**: two declarations with one ID, of any kinds; also two stormings with one ID in the workspace. Rename one, and
the references to it.

```dtes
// S001
storming Checkout {
  event OrderPlaced
  hotspot OrderPlaced
}
```

**S002**: a relation or a timeline step names no declaration of the storming. Declare it, or correct the name (the hint
gives the closest one).

```dtes
// S002
storming Checkout {
  event OrderConfirmed
  actor Customer
  aggregate Order
  command ConfirmOrder {
    by Customer
    handledBy Order
    emits OrderConfirmd
  }
}
```

**S003**: a reference to a declaration of the wrong kind: `by` names an actor or external, `reads` a read model,
`handledBy` an aggregate or external, `emits`, a policy's `on` and timeline steps an event, `issues` a command, a read
model's `from` an event, an event's `from` an external, a hotspot's `on` any sticky but a hotspot. The hint names the
relation that says what was meant: `by` an aggregate is `handledBy` it, `reads` an event is a read model fed `from` it,
`emits` a command is a policy between them (only a policy connects commands). A command is never a step: put its
events in the timeline.

```dtes
// S003
storming Checkout {
  event OrderConfirmed
  actor Customer
  aggregate Order
  command ConfirmOrder {
    by Customer
    handledBy Order
    emits OrderConfirmed
  }
  timeline Main {
    ConfirmOrder
    OrderConfirmed
  }
}
```

**S004**: more than one `handledBy`, `ref`, hotspot `on`, `status`, `resolution` or `level`. Keep one; a command with two
handlers is two commands, or a hotspot.

```dtes
// S004
storming Checkout {
  event OrderConfirmed
  actor Customer
  aggregate Order
  aggregate Invoice
  command ConfirmOrder {
    by Customer
    handledBy Order
    handledBy Invoice
    emits OrderConfirmed
  }
}
```

**S005**: a `ref` on a policy, actor, external, read model or hotspot. Remove it: only events, aggregates and commands
correspond to `.dt` symbols.

```dtes
// S005
storming Checkout {
  event OrderConfirmed
  event InvoiceIssued
  aggregate Invoice
  command IssueInvoice {
    handledBy Invoice
    emits InvoiceIssued
  }
  policy BillConfirmedOrder {
    ref Billing.BillConfirmedOrder
    on OrderConfirmed
    issues IssueInvoice
  }
}
```

**S006**: a clause the element does not take: relations belong to commands (`by`, `reads`, `handledBy`, `emits`),
policies (`on`, `reads`, `issues`, `by`), read models and events (`from`) and hotspots (`on`), `status` and `resolution` to hotspots,
`level` to events. Move it to the element it belongs to (an event's outcome is the command's `emits`); a command's
`issues` is a policy between two commands.

```dtes
// S006
storming Checkout {
  event OrderConfirmed {
    emits OrderPlaced
  }
  event OrderPlaced
}
```

**S007**: an event twice in one group. Remove one: a group is a set; to show the event again, put it in another step.

```dtes
// S007
storming Checkout {
  event OrderCancelled
  timeline Main {
    group Cancelled {
      OrderCancelled
      OrderCancelled
    }
  }
}
```

**S008**: a policy without `on` or without `issues`. Add the missing one when it is decided; while it is unknown, do not
guess one: put an open hotspot `on` the policy, which asks the question and turns S008 off.

```dtes
// S008
storming Checkout {
  event OrderConfirmed
  policy BillConfirmedOrder {
    on OrderConfirmed
  }
}
```

**S009**: a `status` other than `open` or `resolved`, `resolved` without `resolution`, or a `resolution` while open.
Write what was agreed in `resolution`, or keep it open without one.

```dtes
// S009
storming Checkout {
  hotspot RetryLimit "支払は何回まで再試行する？" {
    status resolved
  }
}
```

**S010**: a `ref` that is not fully qualified, or names nothing in the model. Write the whole path (the hint gives the
closest one); while the model has no such symbol, leave the `ref` out.

```dtes
// S010
storming Checkout {
  event OrderConfirmed {
    ref OrderConfirmed
  }
}
```

**S011**: a `ref` to a symbol of another kind, or to a command the aggregate does not have. Name a symbol of the
element's kind.

```dtes
// S011
storming Checkout {
  event OrderConfirmed {
    ref Sales.Order
  }
}
```

**S012** (warning): a command's `ref` is a command of another aggregate than the `ref` of the aggregate it is
`handledBy`. Correct one of the `ref`s or the `handledBy`.

```dtes
// S012
storming Checkout {
  event OrderConfirmed
  actor Customer
  aggregate Invoice {
    ref Billing.Invoice
  }
  command ConfirmOrder {
    ref Sales.Order.confirm
    by Customer
    handledBy Invoice
    emits OrderConfirmed
  }
}
```

**S013** (warning): a command `emits` an event whose `ref` its `.dt` command never emits. If it can happen, add it to
the `.dt` command's `emits` (or, for a failure, an error of it); otherwise correct the `ref` or the `emits`.

```dtes
// S013
storming Checkout {
  event OrderCancelled {
    ref Sales.OrderCancelled
  }
  actor Customer
  aggregate Order {
    ref Sales.Order
  }
  command ConfirmOrder {
    ref Sales.Order.confirm
    by Customer
    handledBy Order
    emits OrderCancelled
  }
}
```

**S014** (warning): policies, commands and events form a cycle (policy → command → event → policy). It is a cycle of
possibilities, not an infinite loop: nothing to change when the repetition is intended (a retry); otherwise check the
relations along it, or record the stop condition in a hotspot.

```dtes
// S014
storming Checkout {
  event PaymentFailed
  aggregate Payment
  command RetryPayment {
    handledBy Payment
    emits PaymentFailed
  }
  policy RetryFailedPayment {
    on PaymentFailed
    issues RetryPayment
  }
}
```

**S015** (warning): a label too long for its sticky note. Every note is the same size; its label is drawn smaller to
fit, down to a floor, and one that does not fit even then is cut short with «…» (the whole label shows on hover and in
the inspector). Shorten it, to about 12 Japanese characters (an event in the past tense), and put the details in a
`///` comment. An element without a label shows its ID, which is checked the same way.

```dtes
// S015
storming Errands {
  event CertificateReissued "マイナンバーカードの暗証番号を三回間違えてロックされたので市役所の窓口で再設定の手続きをしてから改めてコンビニのマルチコピー機で住民票の写しを発行し直した"
}
```

**S016**: a `level` other than `design`. `level big-picture` is not written: an event without `level` is already shown
at both levels. Remove it, or write `level design` for an event to show at Design Level only.

```dtes
// S016
storming Checkout {
  event PaymentAuthorized {
    level big-picture
  }
}
```

**S017**: a stage `after` itself, or stages whose `after`s go round in a circle. Stages are in time order: remove the
`after` of the stage that comes first. (An `after` naming nothing is S002, naming something else than a stage S003, a
second `after` S004.)

```dtes
// S017
storming Errands {
  event Requested
  stage First after First {
    timeline Main {
      Requested
    }
  }
}
```

**S018**: a `then` on a main flow (a `timeline`), or naming an event of no main flow. Only an `exception` returns,
and to a step of a `timeline`: write the timeline as an `exception`, name an event of a main flow, or remove `then`.

```dtes
// S018
storming Errands {
  event Visited
  event Read
  stage Issuance {
    timeline Main {
      Visited
      Read
      then Visited
    }
  }
}
```

**S019** (warning): a timeline of a stage (or, with exceptions, of a storming without stages) whose first step is in
neither the trunk nor another timeline that branches off: it is drawn apart. Start it with the step it branches off
at, written again.

```dtes
// S019
storming Errands {
  event Visited
  event Read
  event Closed
  stage Issuance {
    timeline Main {
      Visited
      Read
    }
    exception OutOfHours {
      Closed
    }
  }
}
```

**S020**: a timeline or exception outside the stages of a storming that has stages. Move it into the stage it happens
in.

```dtes
// S020
storming Errands {
  event Visited
  timeline Outside {
    Visited
  }
  stage Issuance {
    timeline Main {
      Visited
    }
  }
}
```

**S021** (warning): a second stage without `after`. It is drawn as a separate start after the stages written before
it, with no arrow from them: add `after` with the stage it follows.

```dtes
// S021
storming Errands {
  event Requested
  event Visited
  stage Preparation {
    timeline Prepare {
      Requested
    }
  }
  stage Issuance {
    timeline Issue {
      Visited
    }
  }
}
```

**S022** (warning): a stage without a main flow (a `timeline`; an `exception` is not one). Add its main flow, or
remove the stage.

```dtes
// S022
storming Errands {
  stage Issuance {}
}
```

**S023**: `actor` or `target` in a body: the relations of v0.1, replaced by `by` (who issues a command) and `handledBy`
(who handles it, an aggregate or an external system). `dt migrate dtes` rewrites them in every command; elsewhere,
move the relation into the command it belongs to.

```dtes
// S023
storming Checkout {
  event OrderConfirmed
  actor Customer
  aggregate Order
  command ConfirmOrder {
    actor Customer
    handledBy Order
    emits OrderConfirmed
  }
}
```

**S024**: a command that does not say who issues it (`by`, or a policy that `issues` it), who handles it (`handledBy`)
or what comes of it (`emits`): at Design Level a command is a whole row, read model → issuer → command → handler →
event. Add what is decided. What is not decided is never guessed: put an open hotspot `on` the command, asking it
(`hotspot WhoHandles "何が処理する？" { on ConfirmOrder }`); while it is open, S024 is off for that command. Resolving the
hotspot turns it on again, until the relation is written.

```dtes
// S024
storming Checkout {
  event OrderConfirmed
  actor Customer
  command ConfirmOrder {
    by Customer
    emits OrderConfirmed
  }
}
```

**S025**: a command a policy `issues` that also has `by`. The policy is its issuer; a person who also issues it by hand
is another command, `by` that person.

```dtes
// S025
storming Checkout {
  event OrderConfirmed
  event InvoiceIssued
  actor Clerk
  aggregate Invoice
  command IssueInvoice {
    by Clerk
    handledBy Invoice
    emits InvoiceIssued
  }
  policy BillConfirmedOrder {
    on OrderConfirmed
    issues IssueInvoice
  }
}
```

**S026**: one relation written twice in an element (`emits A` twice, or `emits A, A`). Remove the second.

```dtes
// S026
storming Checkout {
  event OrderConfirmed
  actor Customer
  aggregate Order
  command ConfirmOrder {
    by Customer
    handledBy Order
    emits OrderConfirmed, OrderConfirmed
  }
}
```

**S027**: at Design Level (the storming has a command or a policy), an actor, external system, aggregate or read model
that takes part in no relation: no relation names it, and it has none of its own (a read model fed `from` events that
people only look at takes part). Name it where it takes part (`by`, `handledBy`, `reads`, an event's `from`), or remove
it; while that is not known, an open hotspot `on` it asks where it is used and turns S027 off.

```dtes
// S027
storming Checkout {
  event OrderConfirmed
  actor Customer
  aggregate Order
  aggregate Invoice
  command ConfirmOrder {
    by Customer
    handledBy Order
    emits OrderConfirmed
  }
}
```

**S028**: an event that a command `emits` and that also arrives `from` an external system. An event comes from one
place: if the external system handles that command, write `handledBy` it in the command; if they are two happenings,
declare two events.

```dtes
// S028
storming Checkout {
  event PaymentConfirmed {
    from PaymentService
  }
  external PaymentService
  aggregate Payment
  command ConfirmPayment {
    by PaymentService
    handledBy Payment
    emits PaymentConfirmed
  }
}
```

**S029** (info): at Design Level (the storming has a command or a policy), an event that no command emits and that
comes `from` no external system. Nothing to fix while that part of the storming is at Big Picture; otherwise write the
command that `emits` it, `from` the external system it arrives from, or — for a schedule — leave it a time event that
a policy reacts to (those are not reported).

```dtes
// S029
storming Checkout {
  event OrderPlaced
  event OrderConfirmed
  actor Customer
  aggregate Order
  command ConfirmOrder {
    by Customer
    handledBy Order
    emits OrderConfirmed
  }
}
```

**S030**: `reads` on a command a policy `issues` (and that has no `by`). `reads` is written on the row of whoever
decides (ADR 0032 §9): the policy decides, so the read model it looks at is the policy's `reads`. Move it to the
policy that issues the command (`dt migrate dtes` moves it when exactly one policy does; when several do, write it in
the one that looks at it).

```dtes
// S030
storming Checkout {
  event OrderConfirmed
  event InvoiceIssued
  readmodel OrderTotal
  aggregate Invoice
  command IssueInvoice {
    reads OrderTotal
    handledBy Invoice
    emits InvoiceIssued
  }
  policy BillConfirmedOrder {
    on OrderConfirmed
    issues IssueInvoice
  }
}
```

**S031**: a policy that `issues` more than one command. Split it, one policy per command, each `on` the events it
reacts to and with the `reads` it looks at for that command. Several policies may issue one command.

```dtes
// S031
storming Checkout {
  event OrderConfirmed
  event InvoiceIssued
  event StockReserved
  aggregate Invoice
  aggregate Stock
  command IssueInvoice {
    handledBy Invoice
    emits InvoiceIssued
  }
  command ReserveStock {
    handledBy Stock
    emits StockReserved
  }
  policy AfterConfirmation {
    on OrderConfirmed
    issues IssueInvoice, ReserveStock
  }
}
```

**S032**: `on` on a command without `by`. Only the actor issuing a command reacts to an event that way. If a policy
issues it, the event belongs in that policy's `on` (the hint names it); if it is a rule, put a policy between; if a
person notices the event and issues it, add `by <actor>`.

```dtes
// S032
storming Checkout {
  event OrderConfirmed
  event InvoiceIssued
  aggregate Invoice
  command IssueInvoice {
    on OrderConfirmed
    handledBy Invoice
    emits InvoiceIssued
  }
  policy BillConfirmedOrder {
    on OrderConfirmed
    issues IssueInvoice
  }
}
```

**S033**: `on` on a command `by` an external system. An external system reacting to our event is a policy issuing a
command it handles (or one addressed to it); `on` on a command is a person's judgement.

```dtes
// S033
storming Checkout {
  event OrderConfirmed
  event InvoiceIssued
  external Billing
  aggregate Invoice
  command IssueInvoice {
    by Billing
    on OrderConfirmed
    handledBy Invoice
    emits InvoiceIssued
  }
}
```

**S034** (info, only with `dt check --storming-level=design-level`): adjacent events in a timeline have no stated origin for
the later event. Investigate whether there is a human decision, policy, external fact, or only time order. The diagnostic
does not require a causal edge.

```dtes
// S034
storming Checkout {
  event OrderConfirmed
  event InvoiceIssued
  timeline Main {
    OrderConfirmed
    InvoiceIssued
  }
}
```

**S035** (error) reports a command linked to a `reaction command` when a storming shows an actor or external
system starting it with `by`. The diagnostic gives the storming site and the domain declaration. If a policy
also issues that sticky, S025 reports the `by` clause.

```dtes
// S035
storming CancelledOrders {
  actor Clerk
  aggregate Invoice
  event Voided
  command VoidInvoice {
    ref RuleExample.Invoice.void
    by Clerk
    handledBy Invoice
    emits Voided
  }
}
```

**S036** (info) suggests `reaction command` when a domain policy targets a command and its storming references
with a known issuer are all policy-issued. A sticky with no issuer provides no evidence. A policy with `by`
still issues the command itself.

```dtes
// S036
storming Billing {
  external Sales
  event Confirmed {
    from Sales
  }
  aggregate Invoice
  event Issued
  command IssueInvoice {
    ref Billing.Invoice.issue
    handledBy Invoice
    emits Issued
  }
  policy BillConfirmedOrder {
    on Confirmed
    issues IssueInvoice
  }
}
```

<!-- topic: storming-practice -->
### Event Storming with DomainTrail

How to run a storming in `.dtes` files, for people and AI agents. The rules of the language are in [Event
Storming](#event-storming-dtes); this is the way of working.

**Start from the brief.** The storming's journey in [the journey file](#the-journey-file) says its purpose, scope, who
takes part, what the result is for and how far to go (`/es:start` in the chat writes it). Keep to that scope; ask
before going beyond it. With no journey, ask for the purpose and the first and last events before writing much. The
`///` above `storming` is only a short description of what the storming is, never the brief.

**Big Picture first.**
- Events first, and mostly events: what happened in the business, in the past tense, in the words the business uses
  (「注文を受け付けた」, not 「注文受付処理」 or 「OrderService が保存した」). One fact per event.
- Short labels: about 12 Japanese characters or 4–5 English words. A long label is usually two events or a
  description; put the detail in `///`.
- Order them in `timeline`s, the usual flow first; events that happen together go in a `group`. A flow in phases
  (preparation, the main act, follow-up) gets a `stage` per phase, each `after` the one before.
- Each failure or detour is an `exception` that starts with the event where it branches off, written again, and ends
  with `then <Event>` when it returns to the flow (in this stage or another); without `then`, the flow ends there. A
  second normal path is another `timeline` from where it splits off. The usual flow should read as one straight row.
- Anything unclear, disputed or risky becomes a `hotspot` on the events it concerns, worded as a question. Do not
  settle it by guessing; an open hotspot is a good result.
- No commands, policies, aggregates or read models yet, and no `ref`s.

In the chat, `/es:exceptions`, `/es:gaps` (events missing between two of a flow), `/es:levels` (which events show at Big
Picture) and `/es:names` (labels not in the past tense, inconsistent, too long or technical) list candidate changes to
check. Unsure what to do next? `/guide` (the composer's ガイド button) shows the map from the brief to your goal and
what the files show at once, then has the AI coach you: why the step you are at is next and one to three steps, with
the command that does a step, the places to look at and the questions to ask the people.

**Design Level next**, once the flow is agreed (the brief says how far to go):
- When the facilitator chooses to begin, read `dt guide storming-example-bp` and `dt guide storming-example-dl`, then
  run `dt check --storming-level=design-level` for the chosen storming (and `--timeline` when one flow was chosen).
  The S034 advice locates questions, not required edges: timeline order alone does not prove cause. Work on the
  facilitator's chosen scope, one flow or the whole storming.
- Make a small, visibly provisional `.dtes` edit from the current evidence and show it in the UI. State its basis,
  assumptions and one or two points that would most change the picture. Ask while editing rather than demanding a
  complete answer before drawing. A person need not know the final model at the start. Revise the same elements as
  the conversation sharpens; do not turn a provisional interpretation into a `.dt` model automatically.
- Write each command as its whole row (`dt guide dtes-quick`): who issues it, `by` an `actor` or `external` system —
  or the `policy` that `issues` it, reacting to an earlier event (「〜したら〜する」), and then no `by`; the
  `readmodel` the issuer `reads` to decide (for a policy's command, the policy `reads` it: 「〜が起きたら、〜を見て、〜を出す」,
  one command per policy); what handles it, `handledBy` an `aggregate` or an `external` system; and what it `emits`. An event that arrives from outside without a command of ours is `from` the external system.
- **Never present an inference as settled.** A plausible actor, policy or aggregate may be drawn as a provisional
  hypothesis when the current evidence supports it; say what would falsify it and keep consequential uncertainty as a
  `hotspot` on the affected element. When nobody has a basis for who issues or handles a command, or what a policy reacts to,
  do not invent an actor or an aggregate to silence the error: put a `hotspot` `on` that command or policy, asking it.
  The open hotspot is the honest result, and it turns the incompleteness error (S024, S008, S027) off.
- Fine-grained events found here (reservations, authorisations, internal failures, retries) get `level design`, so
  that Big Picture keeps the flow people agreed on. An event the people want to see at Big Picture loses it.
- Keep hotspots for what is still open; set `status resolved` with its `resolution "…"` only when the people settle
  one.

**Model references.** Add `ref` only to an element that has a counterpart in the `.dt` model and resolves; never
invent a `.dt` symbol to make a `ref` work. A storming does not change the `.dt` files: moving from a storming to the
model is modeling (see [Modeling with DomainTrail](#modeling-with-domaintrail)).

**Keep it a storming.** It records what people found, including the doubts: do not tidy it into a design document,
do not delete hotspots or events because they look redundant, and keep the IDs stable (people and the chat refer to
them).

<!-- topic: storming-example-bp -->
### Big Picture `.dtes` example

The first pass records facts and their time order. This example is also maintained in `docs/examples/storming-bp.dtes` in DomainTrail itself.

```dtes
storming Fulfillment "注文の履行" {
  event OrderPlaced "注文された"
  event OrderApproved "注文が承認された"
  event StockReserved "在庫が確保された"
  event ParcelDelivered "荷物が届いた"
  event AuditRecorded "監査が記録された"

  timeline Normal "通常" {
    OrderPlaced
    OrderApproved
    StockReserved
    ParcelDelivered
    AuditRecorded
  }
}
```

<!-- topic: storming-example-dl -->
### Design Level `.dtes` example

The same event IDs and timeline remain. The human decision and policy are provisional explanations; the delivery handoff stays a question. `ParcelDelivered` arrives from an external system. `AuditRecorded` follows it in time, but this example does not claim a causal relation between them. This example is also maintained in `docs/examples/storming-dl.dtes` in DomainTrail itself.

```dtes
storming Fulfillment "注文の履行" {
  event OrderPlaced "注文された"
  event OrderApproved "注文が承認された"
  event StockReserved "在庫が確保された"
  event ParcelDelivered "荷物が届いた" {
    from Courier
  }
  event AuditRecorded "監査が記録された"

  actor Clerk "担当者"
  external Courier "配送会社"
  aggregate Order "注文"
  aggregate Inventory "在庫"

  command ApproveOrder "注文を承認する" {
    by Clerk
    on OrderPlaced
    handledBy Order
    emits OrderApproved
  }
  policy ReserveAfterApproval "承認後に在庫を確保する" {
    on OrderApproved
    issues ReserveStock
  }
  command ReserveStock "在庫を確保する" {
    handledBy Inventory
    emits StockReserved
  }

  hotspot DeliveryHandoff "在庫確保から配送までの責任は誰が持つ？" {
    on StockReserved
  }

  timeline Normal "通常" {
    OrderPlaced
    OrderApproved
    StockReserved
    ParcelDelivered
    AuditRecorded
  }
}
```

<!-- topic: rules -->
## Rules

For business properties over related instances, see [Cross-aggregate rules](#cross-aggregate-rules)
(`dt guide cross-aggregate-rules`). That topic covers `never`, `allow`, `settled`, and their generated TypeScript contracts.
For paths within one aggregate, see [Lifecycle paths](#lifecycle-paths) (`dt guide lifecycle-paths`).

Each diagnostic names its rule. A `hint` says what to change when the message does not; unresolved names get
`did you mean …?` instead. The S rules check `.dtes` files, with an example and a fix each in [Diagnostics of a
storming](#diagnostics-of-a-storming).

| Code | Check |
|---|---|
| SYNTAX | lexer and parser errors in `.dt` and `.dtes` files. A `first` requires at least one condition before exactly one final `else`, with commas between branches. |
| M001 | types, aggregates and names in invariants and requirements resolve; `this` is not in scope in contracts, and `emitted` is only in `ensures`; an event read through `emitted` must be available in that branch (the hint lists readable events and emitting transitions/outcomes); the aggregate's fields are read by name, not as `this.x` |
| M002 | names are unique in their scope (also across files of one context; a function among the functions and the elements of its context, and its parameters); types based on `UUID` and `Int` reserve their generated invariant names `uuid` and `integer`, respectively |
| M003 | an entity is owned by exactly one aggregate (warning when owned by none) |
| M004 | no ownership across aggregate boundaries (entities need `owns`, aggregates need `references`, …) |
| M005 | a reference's ID type matches the identity of the target aggregate |
| M006 | command transitions: states exist; stateful: `create` has one `-> X`, others one or more `A -> B` with sources; a state is the source of one transition per command; stateless: none. `emits … when`: its states are sources / targets of the command, it matches an outcome, a factory selects by target only, stateless: no `when` |
| M007 | `emits` / `errors` / `else` refer to existing events / errors |
| M008 | an invariant or requirement is a Bool expression |
| M009 | operators and operands have compatible types; for presence checks and `null` branches, see [Optional and limited values](#optional-and-limited-values) (`dt guide optional-values`). Emitted event values are compared by fields, not as whole values; a Decimal of known scale fits the `Decimal(n)` it is placed in (`x.round(n)` rounds it: a Decimal `x`, an Int literal `n` from 0 to 30); a domain primitive compares with the same one, literals, and (over `Int` / `Decimal`) `.length`; `match` names each alternative of the subject exactly once and does not mix aggregate states and kinds, and `this` is only a `match` subject or a function's argument. A `first` condition must be Bool, and its branches forbid `@equivalentMutation`. Warnings cover a `? :` whose else side is another `? :` (once per chain) and unreachable `first` branches (repeated conditions, literal `false` conditions, and branches after a literal `true` condition). |
| M010 | state-specific fields are used only in their own state's invariants, and in requirements of commands whose every source state has them; a kind's fields only inside its kind |
| M011 | generated TypeScript names do not collide, including rule predicates and descriptors and the events of one command (keyed by name) |
| M012 | the ownership graph has no cycle through an entity or an aggregate; a recursive value object or union has a finite value |
| M013 | aggregates and entities have an `id` field of their own ID type |
| M014 | shared contexts: only value types, no dependency on other contexts, consistent `shared`, unambiguous names (shadowing is a warning) |
| M015 | unions: at least one variant, variants match the bound enum exactly, no variant field named like the discriminator |
| M016 | field sets: plain fields only (no `id`), `with` only on aggregates, entities, value objects and events, each field name from one place |
| M017 | (warning) an event emitted by an aggregate's command has a field of that aggregate's ID type |
| M018 | an invariant or requirement without an expression has a label or a `///` description |
| M019 | a parameter of a command with `requires` is not named like a field its requirements see; a binding of a case of `match` over the aggregate is not named like a parameter |
| M020 | (warning) a `create command` has a parameter of the aggregate's ID type (commands are pure: the ID is passed in) |
| M021 | outcome contracts: an outcome lists in `changes` every non-optional field it makes exist (a create every field, `id` included; a transition the fields new in its target, a field of another type there counting as new); `changes x = e` gives a value of `x`'s type in every target that has `x`, and some target has it; `changes x = null` clears an optional field; `ensures` is a Bool, an equality that determines a field alone is written `changes x = e`, and `before` / `after` / `emitted` name no lambda parameter or binding, and `this` none anywhere |
| M022 | (warning) a field of an event or error a command emits or returns, with no source of the same name and type (parameters, their fields, the aggregate's fields), while some source has its type; ID-typed, Int, Decimal and Bool fields are exempt |
| M023 | policies: the event exists, the aggregate is one of the policy's own context, the command is one of the aggregate, the event is not of a shared context; (warning) two policies of a context state the same reaction |
| M024 | verified types: the base and the context of `for` are value types (`for` not a verified type), no cycle; a verified type types command parameters and other verified types only, no field |
| M025 | a context's description (`///` above `context X`) is written once across the files of the context; each later one names the first |
| M026 | (warning) a union has a variant with fields; one whose variants have none is an `enum` |
| M027 | (warning) a field or parameter named `<stem>Id` (`ID`; `Ids` / `IDs` for several) is not typed `String`, `UUID` or the base of the ID type when `<Stem>Id` (`<Stem>ID`) is an ID type or `<Stem>` an aggregate or entity: of its context or a shared one, else of exactly one other context (none for a field of a shared context); it takes the ID type |
| M028 | lifecycle declarations: source states of shorthand transitions and named outcomes are reachable from an `initial` state or create target for each kind with a known start. An aggregate with named outcomes and no kinds declares an initial state, outcomes have valid sources and targets and change the fields of their kind, outcome names are unique, and choice and external-check annotations are well formed. See [Lifecycle paths](#lifecycle-paths). |
| M029 | unexpressed decisions in `select`, `requires` or `invariant`, and shorthand transitions with several distinct targets for one input during generation |
| M030 | the kinds of an aggregate (ADR 0037): a common command has its behaviour in itself or in an `on` case of every kind, never both; an `on` case names a common command that is not a factory; the create commands are the kinds', one per kind; no field is named `kind`; with states, commands name their outcomes; no field of an aggregate and no parameter of its commands is named `this` or `emitted` |
| M031 | (warning) kinds that declare nothing (a readonly enum field); `on` cases of a common command that are alike in every kind (a common behaviour); a field every kind declares with the same type (a common field); a state no kind reaches; optional fields an aggregate without kinds requires only for some values of an enum field (the fields of kinds) |
| M032 | a function's body has its declared type; a call names a function of its context or of a shared context, with arguments of the parameters' types (for an aggregate parameter, that aggregate itself: `this`, `before`, `after` or such a parameter); an aggregate parameter is one aggregate of the function's context, and no function returns an aggregate; no function calls itself, directly or through others |
| M038 | `unique` requires a single-valued reference to an aggregate, with optional references allowed. It warns when the reference cannot be a route because it is outside the common fields of an aggregate. Required policy contract tests report multiple matches on a unique route |
| M039 | an event role holds one ID of the named aggregate. Each emitter supplies its own ID or the selected single-valued reference. A non-create outcome cannot write that reference while emitting the role. Create commands may assign it while emitting the role. The generated decision checks the actual payload for `from emitter` |
| M040 | select a valid policy route, disambiguate multiple routes or roles, use `all` through a non-unique reference on a non-create command, and assign a bound factory reference from a parameter on every creation outcome. Using `all` through a unique reference warns because at most one instance can match. Unpinned application-selected policies get editor hints and guidance in `dt show <policy>`. Required policy contract tests check the resolved binding. `dt check --base <ref> --json` shows resolved binding changes |
| M041 | give a cross-aggregate rule a label, at least two distinct participants, an owning context and a required root. Join other participants through a single-valued reference to the root. Optional participants require a unique reference. `dt check --base <ref> --json` shows changes to the participants and the rule's coverage |
| M042 | use a well-typed Bool rule expression and visible participants, fields and functions. Use at most one step atom, as a top-level conjunct of `never`. Keep join references stable on non-create commits |
| M043 | give the rule a nonconstant condition that reads every participant, except a root used only for joining. The check leaves data terms unknown and evaluates up to 4096 bindings or step pairs |
| M044 | warning for `settled` when a binding is always settled or a path can leave the family and return |
| M045 | invalid rule clause combination, target, or `allow` guard |
| M046 | (error) an `allow` guard cannot hold in a source state or kind, or a matching `never` forbids every success in an allowed binding |
| M047 | (warning) a possible `allow` and `never` overlap, a grid too large to check, or a paired `settled` condition with no reachable satisfying state after an allowed success |
| M048 | reaction command without a targeting policy |
| M049 | `never` rules make a policy reaction undeliverable (error), or delivery could not be established (warning) |
| M050 | Invalid `undecided` form, target, aspect, label, requester quote or date (error) |
| M051 | (warning) a `matches` pattern has an escaped backslash before an escape letter (`\\s`, `\\d`, `\\w`, …), usually a doubled `\s`, `\d`, `\w` |
| M052 | (warning) a creation-reachable state has no graph path to a terminal state, with requirements and outcome selection ignored. See M070 for refused state values |
| M053 | (error) a graph path reaches the declared state while skipping a required command. The message gives the command sequence with guards ignored |
| M054 | (error, `--base`) the claimed source is missing from the base and the clause is new |
| M055 | (error, `--base`) the claimed source still resolves in the candidate |
| M056 | (error, `--base`) multiple clauses claim one source, or multiple fragments of a context carry clauses |
| M057 | (error, `--base`) the base source has a different declaration kind or the required kind is ambiguous |
| M058 | (error, `--base`) a move points within the same parent. Use `renamed from` |
| M059 | (warning, `--base`) a carried comparison clause is stale and can be removed |
| M060 | (warning, `--base`) a persistent event disappeared without a valid declaration claiming it |
| M061 | (error) the constraints of a type or its invariants cannot all hold, including constraints on its fields |
| M062 | (warning) a condition is always true or false where it is evaluated |
| M063 | (warning) a function parameter is never read by its body |
| M064 | (error) the requirements of a command cannot all hold for a valid source |
| M065 | (error) a command result cannot satisfy an invariant of its aggregate, kind or target state |
| M066 | (error) a command result cannot satisfy its `ensures` |
| M067 | (warning) a requirement never refuses or an outcome can never be selected in any applicable kind and source state |
| M068 | (warning) a verified input selects more than one applicable outcome |
| M069 | (warning) a verified input passes the requirements and selects no outcome |
| M070 | (warning) a command can produce a concrete state value that every command in the state refuses for all arguments |
| G001 | (`dt check --for-generation`, `dt generate ts`) an expression uses a regex construct outside DomainTrail's portable subset or one the TypeScript target cannot reproduce; generation stops before writing files |
| L001 | (warning) an inline field label disagrees with the term, or context fragments disagree on the context name |
| L002 | (warning) a term is not used by any field or parameter |
| L003 | (warning) different things in one scope share a Japanese name |
| S001 | `.dtes`: the IDs of a storming's declarations are unique across kinds (groups and timelines included), and storming IDs are unique in the workspace |
| S002 | `.dtes`: a relation target or timeline step names a declaration of its storming |
| S003 | `.dtes`: a reference names a declaration of the right kind (`by` an actor or external, a command's or policy's `reads` a read model, `handledBy` an aggregate or external, `emits` / a policy's `on` and timeline steps an event, `issues` a command, a read model's `from` an event, an event's `from` an external, a hotspot's `on` a sticky) |
| S004 | `.dtes`: at most one `handledBy`, `ref`, hotspot `on`, `status`, `resolution` and `level` per element |
| S005 | `.dtes`: only events, aggregates and commands have a `ref` |
| S006 | `.dtes`: an element has only the clauses of its kind: relations in commands, policies, read models and events (`from`) and hotspots, `status` / `resolution` in hotspots, `level` in events; a command never `issues` |
| S007 | `.dtes`: an event appears at most once in a group |
| S008 | `.dtes`: a policy has at least one `on` and one `issues`, unless an open hotspot is `on` it |
| S009 | `.dtes`: a hotspot's `status` is `open` or `resolved`; `resolved` needs a `resolution`, `open` has none |
| S010 | `.dtes`: a `ref` is fully qualified (`Context.Event`, `Context.Aggregate`, `Context.Aggregate.command`) and resolves in the `.dt` model |
| S011 | `.dtes`: a `ref` names a `.dt` symbol of its element's kind (a command `ref`, a command the aggregate has) |
| S012 | (warning) `.dtes`: a command's `ref` is a command of the aggregate that the `ref` of its `handledBy` names |
| S013 | (warning) `.dtes`: a command `emits` no event whose `ref` its `.dt` command never emits (`.dt` `emits` is exhaustive) |
| S014 | (warning) `.dtes`: a type-level cycle policy → command → event → policy (possible, not an infinite loop) |
| S015 | (warning) `.dtes`: a label fits its sticky note (one too long even at the smallest font is cut short with «…») |
| S016 | `.dtes`: an event's `level` is `design` (Design Level only); without `level`, it is shown at both levels |
| S017 | `.dtes`: a stage comes `after` another stage, never itself or round a circle |
| S018 | `.dtes`: only an `exception` has `then`, naming an event of a main flow (a `timeline`) |
| S019 | (warning) `.dtes`: a timeline other than the trunk starts at a step it branches off from (of the trunk or of another timeline branching off) |
| S020 | `.dtes`: in a storming with stages, every timeline and exception is in a stage |
| S021 | (warning) `.dtes`: only the first stage comes after no stage |
| S022 | (warning) `.dtes`: a stage has a main flow (a `timeline`) |
| S023 | `.dtes`: no `actor` or `target` in a body (v0.1): a command's issuer is `by`, its handler `handledBy` (`dt migrate dtes`) |
| S024 | `.dtes`: a command has its issuer (`by`, or a policy that `issues` it), `handledBy` and `emits`, unless an open hotspot is `on` it |
| S025 | `.dtes`: a command a policy `issues` has no `by` |
| S026 | `.dtes`: a relation is written once in an element |
| S027 | `.dtes`: every actor, external system, aggregate and read model is named by a relation, unless an open hotspot is `on` it |
| S028 | `.dtes`: an event is emitted by a command or arrives `from` an external system, not both |
| S029 | (info) `.dtes`: at Design Level, an event has a source: a command emits it, it comes `from` an external system, or a policy (or a person issuing a command) reacts to it as a trigger |
| S030 | `.dtes`: a command a policy `issues` has no `reads`: the policy decides, so the read model it looks at is the policy's `reads` |
| S031 | `.dtes`: a policy `issues` one command |
| S032 | `.dtes`: a command with `on` has `by` an actor (a rule reacting to an event is a policy's `on`) |
| S033 | `.dtes`: a command `by` an external system has no `on` (an external system reacting to our event is a policy) |
| S034 | (info, only with `dt check --storming-level=design-level`) an adjacent timeline step worth examining; temporal order alone does not imply cause |
| S035 | (error) a storming shows an actor or external system directly starting a linked reaction command |
| S036 | (info) storming references with a known issuer show this policy target issued only by policies |
| J001 | `domaintrail.journey.json` reads against its schema (`schema/journey.schema.json`): JSON, the keys and enums it allows, the goals and marks of each pattern, unique journey IDs |
| J002 | (warning) a journey names a storming that does not exist (an ES journey's key, a `FromStorming` journey's `from.stormings`) |
| J003 | (warning) a journey names a context that does not exist (a `OneContext` journey's `from.context`) |
| K001 | a knowledge item's file (`knowledge/kn_*.md`) reads: its front matter, the fields and values it allows, the file named by the item's ID (the store skips a file that does not) |
| K002 | (warning) a knowledge item is `about` a sticky (`<Storming>.<LocalId>`) that no `.dtes` of the workspace has |

<!-- topic: journey -->
## The journey file

`domaintrail.journey.json`, at the workspace root next to `domaintrail.jsonc` (the directory `dt -r` names), says
what the work in the workspace is for, how far it goes and how far it has come. It is tracked by git. It is neither the
model nor configuration: a change to it never asks for trust again. Its schema is `schema/journey.schema.json` in the
package.

- `stormings`: one event storming journey per storming, keyed by the storming's ID: `purpose`, `scope`,
  `participants` (roles, never names), `use` (`align` | `modeling`), `level` (`BigPicture` | `DesignLevel`), `state`
  (`active` | `done` | `archived`), `marks` (the steps people marked done: `exceptions`, `questions`).
- `modeling`: named journeys, several allowed: `id` (a slug), `name`, `purpose`, `scope`, `constraints`,
  `participants`, `pattern` (`Whole` | `FromStorming` | `OneContext` | `Review`), `from` (`{ stormings }` for
  `FromStorming`, `{ context }` for `OneContext`), `goal` (a step the pattern ends at), `state`, `marks`
  (`{ steps, contexts: { <Context>: [<rows step>] } }`).

Only dt writes it, with a stable key order and two-space indent: a brief confirmed in `/es:start` or `/model:start`, a
goal changed, a journey marked done or archived, a step marked done in the session (a participant's acts are requests
the facilitator approves). An AI agent reads it and never edits it. **When you rename a storming or a context, rename
it in the journey file too** (an ES journey's key, a journey's `from`): `dt check` warns of a journey naming one that
does not exist (J002, J003), and the guide shows that journey as missing. A file that does not read is an error (J001),
and dt writes nothing over it until it is fixed.

<!-- topic: show -->
## Looking up one element

To understand one element of a large model, run `dt show <name>` instead of reading the `.dt` files: it prints the
element resolved, close to the DSL — the fields of field sets inline (`// with Common.Tenanted`), each field's label
with where it comes from (`(from term)`, `(from type)`; none when written inline), multiplicities, `owns` /
`references -> X`, invariants with their expressions (or `(not expressed in the DSL)`), states with their own fields
and invariants, commands with their transitions, `requires … else`, `changes`, the events of each outcome (`when`
resolved), the full error union, a verified type's `of`, `for` and `errors`, a `// file:line` location per declaration
(relative to the root), and who uses it (owns, references, its type or ID, emits, returns, `with`, verified types).

```bash
dt show                         # the contexts, elements and fixed function values
dt show Sales                   # a context: terms, functions and one line per element
dt show Sales.Order             # an element (Order alone is enough when no other context has one)
dt show Sales.Order.confirm     # a command: requirements, outcomes, events, error names and exports
dt show Sales.Order.confirm --full # includes carried and dropped fields, payloads and declarations
dt show Sales.Order.Confirmed   # a state: its fields, invariants, the commands that enter and leave it
dt show Sales.isBulk            # a function: its label, inputs, results and uses
dt show --all --format json     # one document with the whole resolved model
dt show --all --rev main --format json
dt show Sales.Order --rev main --format json
```

A name may leave out leading parts (`Order`, `Order.confirm`, `isBulk`) when it names one thing only; when it names several, they
are listed (exit 1); an unknown name gets `did you mean …?` (exit 1). It works on a model with semantic errors as far
as it resolves (unresolved types are marked `(unresolved)`, and a note on stderr gives the number of errors): the exit
code is 0 whenever the name was found, whatever the diagnostics. A model with syntax errors cannot be shown (exit 1).

A function starts with its label when present, then shows its qualified name, inputs with resolved parameter
labels, and result type. An enum or union result lists its values or variants with their labels. A function with
no inputs shows its value when the body is a literal, an enum value, or a list composed of those values without
spreads. The context and overview display the fixed value next to the function name.

The `used by` section groups calls by `requires`, `select`, `changes`, `ensures`, invariants, functions and rule
clauses. Direct uses come first. For an indirect use, `via` lists the intervening functions. Command and function
labels appear beside their qualified names when they fit on the compact line. Use `--full` for every result choice,
every use and caller label, and the body expression when the compact view leaves it out.

For a decision topic ID containing `~`, `dt show <topic>` prints admission and outcome by order, the remaining
requester questions and obligations. Use `--full` for findings, paths and rule evidence, `--base <ref>` to include
changes for that topic, and `--lang ja` for Japanese wording. `--json` includes the full structured detail. An unknown topic or element exits 1. A topic hidden by rule level `off` also
exits 1 with an explanation. Invalid model syntax exits 2 for a topic lookup.

A named lookup also prints a `ts` section for a generatable model. It lists exports as `kind Name :line` under the
generated domain and test module paths, relative to the working directory. A context lists its own exports and counts
the other exports per module. An aggregate summary leaves out per-command helper types (`Unavailable`,
`FromAnyState` and `NotForKind`). `dt show <Aggregate>.<command> --full` lists those types and implementation
declarations. Line numbers start at 1 and refer to the output from the current model.

In `dt show --full`, an outcome lists a bare `changes balance` as `sets balance (value not stated)`.
The field can still be constrained by an `ensures` clause or an invariant.

The up-to-date check compares the generated modules with the configured output paths (or the defaults). If a file is
missing or differs, the section says `generated code is out of date` and gives the regeneration command. Output
written only to a custom `generate ts --out` path is reported as out of date. If the model has errors, the lookup
prints `ts: not shown while the model has errors (dt check)`.

`--format json` prints one JSON document, the Typed Model of what was found, keyed by `show`:

- `{"show": "element", "element": {...}, "usedBy": {...}}`: the element (`id`, `kind`, `fields` with `label`,
  `labelSource`, `multiplicity`, `fieldSet`, …, `invariants`, `states`, `commands`, `location`); each command has
  `outcomes`: `[{"from", "to", "emits": [{"event", "multiplicity", "lower", "upper"}], "sets", "carries", "drops"}]`.
  A verified type has `verified`: `{"of", "for": {"type", "optional"}, "errors"}`; a policy has `policy`:
  `{"event", "aggregate", "command"}`. `usedBy` has the lists `takenOnBy`, `ownedBy`, `typeOf`, `referencedBy`,
  `idUsedBy`, `emittedBy`, `returnedBy` (commands, and verified types whose factory returns the error), `verifiedAs`
  (verified types of it), `contextOf` (verified types whose `for` it is), `discriminatorOf` and `reactedToBy` (the
  policies that react to the event), as dotted paths (`Billing.Invoice.order`, `Sales.Order.addItem(item)`). Each
  command has `triggeredBy`: the policies that run it.
- `{"show": "command", "aggregate", "command"}` (with `outcomes` and `triggeredBy`) and
  `{"show": "state", "aggregate", "state", "enteredBy", "leftBy"}`.
- `{"show": "function", "context", "function", "usedBy"}` includes the signature, source expression and location.
  `resultChoices` lists all enum values or union variants as `{ "name", "label"? }`. A fixed function value is
  included as `function.value`, with `source` and an optional enum value `label`.
  Each entry in the complete `usedBy` array has `kind` (`requires`, `select`, `changes`, `ensures`, `invariant`,
  `function` or `rule`), the qualified `owner`, the optional command or function `ownerLabel`, the clause or
  function `name`, the call's `location` and a `path`.
  A direct use has an empty path. An indirect use lists the intervening functions starting with the one that calls
  the queried function. An outcome's change is named `outcome.field`. A kind-specific clause or invariant prefixes
  its name with the kind, as in `COLLECT.windowOpen`. Its owner is the command or aggregate name that `dt show`
  accepts. See `schema/show-function.schema.json`.
- A command, function, or state with an open question includes `undecidedRules`. An aggregate includes the open
  questions about its commands and states. Each entry provides the declaration ID (`id`), question `label`,
  `targetKind`, stable `target` ID, the requester's words (`said`), and the date (`on`).
- `{"show": "context", "context"}` and `{"show": "overview", "contexts"}` include context names, labels, docs,
  shared status, terms, functions and elements. Their function entries also include `value` where available.
- `ts` for a named lookup includes `upToDate` (boolean), `modules` (entries with `kind`, `path`, `exportCount`
  and, for a context lookup, `otherExportCount`), and `exports` (entries with `kind`, `name`, `path`, `line`
  and the dotted owner name in `element`). Aggregate JSON includes its per-command helper types. For a command with
  implementation contracts, `declarations` contains the full declaration text as entries with `name` and `text`.
- `tsOmittedReason` explains why TypeScript details were omitted, for example
  `"not shown while the model has errors (dt check)"`.
- `"modelErrors": n` when the model has errors; `{"error": "...", "candidates": [...]}` when the name is unknown
  (the suggestions) or ambiguous (the matches).

`dt show --all --format json` (or `dt show --all --json`) exports the whole resolved model as one JSON document.
`--all` takes no name and requires JSON. The document has `show: "all"`, `schemaVersion: 2`, `domaintrailVersion`,
and `contexts`. Each context includes its terms and functions, and its `elements` contains the resolved element
details and `usedBy` lists. Aggregates include command contracts and invariants under `element`, plus a `states`
list alongside `element` with the same transition details as a state lookup. Rule clauses keep their expression trees
under `body`. Each `match` case lists its alternatives in `names`, including cases with a single alternative.
The JSON shape is beta and may change between minor versions. `schemaVersion` changes whenever the shape changes
incompatibly. `--full` continues to expand text command and decision topic lookups.

Use `--rev <ref>` to read model sources at a branch, tag, or commit using the current workspace configuration.
Git reads the committed files directly without creating a worktree. `--rev` works for whole-model exports and
named model lookups. Named revision lookups omit the TypeScript section because the generated files in the working
tree may differ from the revision. JSON reports this in `tsOmittedReason`, and text prints the reason on a `ts:` line.
An unknown revision exits 3 with a Git revision error. `--base` is for comparisons and cannot be combined with `--rev`.

<!-- topic: fmt -->
## Formatting

`dt fmt` rewrites every file of the workspace (the config's `sources`, like `check`) in the one canonical layout;
`dt fmt <files…>` formats only those files (paths relative to the current directory). Run it after every edit, so that
the same model is always written the same way and a diff shows only what changed. `dt fmt --check` writes nothing,
lists the files that are not formatted and exits 1 if there is one (for CI). A file with syntax errors is reported
like `dt check` does and left untouched (exit 1). The language server formats a document the same way.

Formatting changes only whitespace and three spellings: `[0..1]` becomes `?`, `[1..1]` is removed, and the commas
between enum values or between transitions are dropped. Strings and comments are preserved. With
`dt fmt --base <ref> --remove-stale-renames`, formatting also removes nonpersistent comparison clauses
that are stale against the selected revision. See [Rename and move tracking](#rename-and-move-tracking).
The layout:

- 2 spaces of indentation per level. Every member of a block (`context`, `aggregate`, `state`, `value`, `event`, `terms`,
  …) is on its own line; a block without members is `{}`. One blank line between members is kept where the author wrote
  one or more, none after `{` or before `}`. Contexts in one file are separated by one blank line.
- An enum stays on one line (`enum Currency { JPY "日本円" USD "米ドル" }`), unless it has comments or would be longer
  than 120 columns (a Japanese character counts as two); then one value per line.
- An expression body stays inline (`invariant positive { amount > 0 }`), unless it has comments, contains a `first`,
  or its line would be longer than 120 columns. Then the expression starts on its own line between `{` and `}`. Expressions that still
  overflow break from the outside in. Each part that fits stays together.
  - Member access uses no spaces around `.` or `?.`, as in `address.city` and `address?.city`.
  - A chain of `&&` or `||` has one operand per line, with the operator at the start of each indented continuation
    line.
  - A conditional starts with the condition, then puts `?` and `:` on separate lines one level deeper.
    Further conditionals in the else branch use the same indentation for their `?` and `:`.
  - A `first` always starts each branch on its own line between braces. A result that would overflow starts on the
    next line, one level deeper. Comments between branches keep their placement.
  - A long `match` puts one arm per line between braces. A result that would overflow starts on the next line, one
    level deeper. A match with an `@equivalentMutation` annotation always puts its arms on separate lines and the
    annotation on its own line above the arm.
  - Long parenthesized expressions put their contents on indented lines and the closing parenthesis on its own line.
    Calls and lists put one argument or item per line if wrapping their contents still leaves a line too long.
    A string literal or name stays whole.
- A command with at most one clause — a transition, `requires`, `changes`, `emits` with one event, or `errors` — and
  no comments stays on one line if it fits in 120 columns: `command start() Draft -> InProgress`. Otherwise each clause
  goes on a line of its own, one level deeper, in the order of the grammar, and a list of several events after `emits`
  takes one line per event, aligned after `emits `:

  ```text
  command cancel(reason: CancelReason)
    Draft | Confirmed -> Cancelled
    emits OrderCancelled,
          RefundRequested when Confirmed ->
  ```

- Parameters, `with`, `changes` and `errors` lists stay on one line, apart from expression wrapping within a
  `changes` assignment. One space after `:` and `,` and around `->`, `|`,
  `=>` and operators; none inside `( )`, `[ ]`, around `.` and `..`, or before `?`. One space before a comment at the
  end of a line.

A `.dtes` file has its own layout, in the same spirit: 2 spaces per level; every element, clause, timeline step and group
event on its own line; an element without clauses on one line (an empty `{}` is dropped unless it holds a comment); one
blank line kept where the author wrote some, one between stormings; no spaces around the dots of a `ref`; a list as
`emits A, B`. The clauses of a body go in one order, each with its comments (ADR 0032): `ref`, `by`, `reads`,
`handledBy`, `emits`, `on`, `issues`, `from`, `status`, `resolution`, `level`; a policy's go `on`, `reads`, `issues`, `by`;
a command's `by`, `on`, `reads`, `handledBy`, `emits`.

<!-- topic: export -->
## Sharing the sources and the diagrams

`dt export sources` writes the model's sources as one ZIP archive, `<workspace>-sources.zip` in the current directory
(`-o <file>` for another name, `-o -` for stdout), so that someone without git or the repository can open them and run
`dt` on them: unzip it anywhere and run `dt check` in the folder it holds. The Live View offers the same archive in its
menu (「ソース一式をダウンロード」).

- It holds the files `dt check` analyzes (the config's `sources`; only `.dt` and `.dtes` files) and the config file
  (`domaintrail.jsonc` / `.json`), below one folder named after the workspace (the root's directory), their folders
  kept: `shop/domaintrail.jsonc`, `shop/sales/order.dt`.
- Never in it: the local override (`domaintrail.local.jsonc`), `.domaintrail`, `.git`, `node_modules`, generated output,
  symlinks (neither followed nor stored), and, in a git repository, any file git ignores (even with
  `"respectGitignore": false`).
- Exits 1 when the workspace has no `.dt` or `.dtes` file.

**Drawing a diagram as SVG.**

`dt export svg` draws a diagram of the Live View as the SVG its 書き出し → SVG saves, without a browser: for the
figures of a document or a site built in CI. `-o <file>` is required (`-o -` for stdout); an existing file is replaced.

```sh
dt export svg --storming ConvenienceStoreIssuance -o all.svg
dt export svg --storming ConvenienceStoreIssuance --level design --legend -o design.svg
dt export svg --storming ConvenienceStoreIssuance --theme dark --lang en -o all-en.svg
dt export svg --storming ConvenienceStoreIssuance --exceptions exclude --heading -o main-flows.svg
dt export svg --storming OrderToCash --timeline PaymentRetry --level design -o retry.svg
dt export svg --storming OrderToCash --level design --resolved-hotspots hide -o open-questions.svg
dt export svg --model --view map --all -o map.svg
dt export svg --model --context Sales Billing --level aggregates -o - > sales.svg
```

- **An Event Storming:** `--storming <ID>`, every flow by default, or `--timeline <ID>` (one main flow, by the ID of
  any of its timelines, drawn where every flow puts it); `--level big-picture` (default) or `design`;
  `--exceptions exclude` leaves the exceptions' layer out (`include`, the default; `show` and `hide` are taken as their
  earlier names); never an exception's emphasis; `--resolved-hotspots hide` leaves the resolved
  hotspots out of any view (「解決済みを表示」 off: their notes and lines are not drawn, their stickies keep a ✓, nothing moves).
- **The domain model:** `--model`, the Structure View by default (`--level detail`, `overview` or `aggregates`;
  `--context <names…>` focuses it on some bounded contexts, their dependencies as stubs) or `--view map`, the Context
  Map (`--all` with the shared and external contexts).
- **As the Live View's export asks:** `--heading` (the line above the diagram: workspace › world › view · conditions)
  and `--legend` (under it). Besides: `--theme light` (default, on white as the Live View exports) or `dark` (on the
  dark canvas), `--lang ja` (default) or `en` for the badges, the heading and the legend, and `--names label`
  (default), `name` or `both` as the Live View's name display.
- **The same bytes every time:** every view is laid out from scratch (never from the Live View's saved layouts), with
  nothing marked as changed and no time or random ID in the file; the diagnostics' marks are drawn as on the screen.
- **Colours and text:** the colours are the Live View's stylesheet's, and the text is laid out with a table of its
  fonts' widths (Hiragino Sans and SF Mono as Chrome on macOS measures them), so labels wrap and fit their notes as the
  Live View lays them out there. The SVG names the Live View's font stacks and embeds no font: another machine draws
  it in its own (Noto Sans CJK on Linux), a little wider or narrower.
- An unknown storming, stage, timeline or context is named with the choices (exit 1); options that do not go together
  (`--timeline` with `--model`, `--storming` with `--model`, …) exit 2.

<!-- topic: output -->
## Output and exit codes

`check` (and `generate ts`, which checks first) prints one line per problem, sorted by file and position, then a
summary. An optional hint after the message starts with an indented `hint:` and may span several indented lines.
It can describe a change or suggest up to three visible names of the right kind for a name that does not resolve.

```text
sales/order.dt:2:11 - warning L002: Term 'notes' ("備考") is not used by any field or parameter in context 'Sales'.
  hint: did you mean 'note'?
sales/order.dt:8:32 - error M009: '.length' is the size of a list or a string, not of 'Money'.
sales/order.dt:12:30 - error M006: Cannot resolve state 'Confirmd' in this aggregate.
  hint: did you mean 'Confirmed'?
1 file(s) checked: 2 error(s), 1 warning(s).
decisions: 0 open, 0 reported, 0 answered (0 stated).
next: fix errors first.
```

Paths are relative to the root, lines and columns 1-based. Errors (and their hints) go to stderr, warnings to stdout.
Fix errors first; warnings do not fail the check. Other failures (missing root, invalid config, port in use, …) are one
line on stderr.

With `dt check --json` (also `--format json`) or `dt generate ts --format json`, the output is one JSON document on stdout instead, with the same
order and exit codes (JSON Schema: `schema/diagnostics.schema.json` in the package):

```json
{
  "diagnostics": [
    { "file": "sales/order.dt", "line": 12, "column": 30, "endLine": 12, "endColumn": 38, "severity": "error",
      "code": "M006", "message": "Cannot resolve state 'Confirmd' in this aggregate.", "hint": "did you mean 'Confirmed'?" }
  ],
  "summary": { "files": 6, "errors": 1, "warnings": 0 },
  "decisions": {
    "categories": { "open": [], "reported": [], "answered": 0, "stated": 0, "failing": 0 },
    "questions": [],
    "findingGroups": [],
    "totals": { "topics": 0, "scenarios": 0, "items": 0 },
    "topicResults": [],
    "unmatchedRules": []
  }
}
```

`check` adds the `decisions` object for the resolved model. `endLine` / `endColumn` point just past the problem. The optional `hint` string can contain line breaks. `generate ts` adds
`written` (the output directories) and, when exports changed since the previous generation, `exports` (an array of
objects with `context`, `added` and `removed`). Text output lists up to 20 names per changed context and gives separate
counts for any remaining additions and removals. A failure other than the diagnostics (missing root, invalid config, no `.dt` or `.dtes` file,
generation refused) is an `error` message in the document, e.g. `{ "error": "Root directory not found: domain" }`;
`diagnostics` and `summary` are there whenever the check ran.

A completed `dt check --base <ref> --json` comparison includes `renameTracking` alongside these fields.
It also includes `decisions.review.declarations`, a beta declaration diff with `schemaVersion: 5` and an `entries`
array. Each entry gives its stable declaration IDs, the kind of edit (`added`, `removed`, `changed`, or `renamed`),
and the changed items with before and after values. An accepted rename or move can carry content edits in the same
entry. For rules, `comparison` records a proof of the same result, an example with input values and both results,
or a reason the result was not compared. `compatibility` is `equivalent`, `strengthened`, `relaxed`, `breaking`, or
`unknown`, and `basis` gives the rule or the reason the class is unknown. Treat `unknown` as possibly relaxed when
gating changes. The declaration diff is also present with `--only-open`.

An open question about a single command, function, or state is a declaration of kind `undecided` with
`target`, `said`, and `on` content. Adding or removing one has `unknown` compatibility in a reliable
comparison, so it can trigger a gate for possibly relaxed changes. Within the declaration diff,
`undecidedRules` reports affected questions as `{ id, target, kind }`. The kind is `added`, `removed`,
or `targetChanged` when a retained question's target or its meaning changed. Removed questions use base IDs.
The other kinds use candidate IDs. See [ADR 0053](adr/0053-declaration-diff-and-compatibility.md) for the schema and rules.

The following fragment shows a declared move and an unresolved rename candidate.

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
        "candidates": [{ "to": "Ordering.CartId", "kind": "rename", "confidence": 0.75 }]
      }
    ]
  }
}
```

| Exit code | `dt check` | `dt ask` | `dt generate ts` | Other commands |
|---|---|---|---|---|
| 0 | No errors or open decisions configured to fail | Sheet produced, even if empty | Generated successfully | Success |
| 1 | In-scope open decisions in contexts configured to fail | | | `show` name or topic missing, hidden or ambiguous, `guide` topic unknown, `export svg` diagram missing, or unreadable root or file for commands with the default exit codes |
| 2 | Static errors | Model or storming errors | Model errors | Invalid configuration for commands with the default exit codes, incompatible `export svg` options, or invalid model syntax for a `show` topic lookup |
| 3 | Configuration, I/O or usage errors, including missing sources | Configuration, I/O or usage errors | Configuration, I/O or usage errors | `show` topic configuration, I/O or usage errors |

Warnings and info can appear on a successful check. For a decision topic, `dt show <topic>` exits 0 when found,
1 when missing or hidden, 2 on model syntax errors, and 3 on configuration, I/O or usage errors. For other lookups see
[Looking up one element](#looking-up-one-element).

`dt verify` is deprecated and will be removed in a later version. Use `dt check` for the same static checks.
If a CI job depends on the old exit codes, compare them in `dt verify --help` before switching.

For the exit codes specific to `dt mutate`, see [Mutation testing with `dt mutate`](#mutation-testing-with-dt-mutate).

<!-- topic: config -->
## Configuration

`domaintrail.jsonc` (comments and trailing commas allowed) or `domaintrail.json` is looked up in `--root` (`-r`,
default `.`) and its parents, like `tsconfig.json`; `--config <file>` (`-c`) picks one explicitly. All paths in it are
relative to the config file, and its directory becomes the root. Without a config file, the defaults apply with
`--root` as the root. When config lookup finds nothing, `check` and `generate` search up to two directories below the
root, skipping `node_modules`, `.git` and `generated`. If they find a candidate, `check` and `generate` with an explicit
`-r` warn. With an implicit root, `generate` exits with code 3 before writing. The message gives commands relative to
the working directory, such as `dt -r proj/packages/a generate ts`. To keep using the defaults at the root, create
`domaintrail.jsonc` there containing `{}`. When there are no candidates, commands use the defaults. Every key is optional.

**Your own settings: `domaintrail.local.jsonc`.** A local override beside the config file — `domaintrail.local.jsonc`
(or `domaintrail.local.json`), and `<name>.local.<ext>` beside a `-c <name>.<ext>` — holds the settings that are yours
only (a port, a model, the paths the AI reads outside the workspace) and is never committed. It is read after the
config file and merged into it: objects key by key, arrays and scalars replaced (`"sources": [...]` in it replaces the
whole list); any setting may be overridden. It is checked against the same schema: the project's file on its own
first (its errors name it), then the merge (its errors name the local file). Its relative paths are relative to its
own directory, the config file's. Without a project config file, a local file alone is the configuration. Every
command loads both (`check`, `generate`, `fmt`, `show`, `lsp`, `open`, `collab`, `agent`); `dt open`, `dt collab` and
`dt agent` print them (`Config: domaintrail.jsonc + domaintrail.local.jsonc`) and warn when git tracks the local file or
does not ignore it, with the line to add to `.gitignore` (the file is never edited for you). A file is taken only under
its exact name (`DomainTrail.Local.JSONC` is not it, even where the file system ignores case). The paths the AI reads
outside the workspace (`agent.read.paths`, see `dt guide session-agent`) are honoured **only from a local file git
ignores** (or outside any repository): in the project's file, or in a local file git tracks or does not ignore, they
are a config error.

**Approving the security-relevant settings.** `dt open`, `dt collab` and `dt agent` start only with security-relevant
settings you approved for the workspace: what the AI reads outside the workspace (`agent.read.paths` and the roles'),
`agent.run.allowedTools`, `agent.run.dt`, `collab.identity`, `collab.host`, `collab.access`, `open.host`,
`classifier` (but its `threshold`) and, with the `cloudflare` knowledge store, `knowledge.url` and `knowledge.project`
(where the knowledge and the store's service token go), as they are after the local file is merged. When they differ from the defaults and
from what you approved last for this workspace (by its real path), they are printed and asked about (`Start with
these settings? [y/N]`); without a terminal, `--yes` approves them, else the command refuses to start. Approvals are
kept outside the workspace, in `$XDG_CONFIG_HOME/domaintrail/trust.json` (by default `~/.config/domaintrail/trust.json`,
on macOS too; private to you). So a commit, or anything that writes in the workspace, cannot widen what the AI may do
without your seeing it.

```jsonc
{
  "$schema": "./node_modules/domaintrail/schema/domaintrail.schema.json",
  // the DomainTrail language version of the model: dt init writes it, dt migrate domain raises it (absent: 0)
  "language": 1,
  // globs of DSL files; "!" excludes (node_modules, .git, .domaintrail are never scanned)
  "sources": ["domain/**/*.dt", "domain/**/*.dtes", "!domain/drafts/**"], // default: ["**/*.dt", "**/*.dtes"]
  // skip what .gitignore ignores when finding sources
  "respectGitignore": true,                                 // default: true
  // a context's level overrides the project default
  "rules": { "default": "questions", "contexts": { "Billing": { "level": "tests", "open": "fail" } } },
  // print a hint on generate when no lint rule against casts to domain types is found (dt guide lint)
  "lintHint": true,                                         // default: true
  // dt mutate uses test files that reach each mutated function or requires clause
  "mutate": { "runner": "bun", "tests": ["test/model/**/*.test.ts"] },
  "generate": {
    "ts": {
      "out": "src/domain/generated",                        // default: "generated/domain"
      // policies: "optional" (a handler type each) or "required" (also <Context>PolicyHandlers, which the contract tests take)
      "policies": "optional",                               // default: "optional"
      // per context: a directory of its own instead of "out" (with "module": the name its package exports it by),
      // or its own "policies"
      "contexts": { "Common": { "out": "packages/shared/src/generated" }, "Billing": { "policies": "required" } },
      // optional settings for generated tests; the tests import domaintrail/testing and need fast-check
      "tests": {
        "out": "src/domain/generated/tests", // default: <out>/tests
        "runner": "vitest",                 // bun, vitest, jest, node
        // how deep drawn values of recursive types go, overall and per type (a cycle uses its greatest)
        "maxRecursionDepth": 4,             // default: 4
        "types": { "Sales.Category": { "maxRecursionDepth": 3 } }
      }
    }
  },
  "open": { "port": 4321, "host": "127.0.0.1" },            // dt open; defaults shown
  // the chat's message templates, listed after / with the built-in ones (dt open and dt collab); text and name: one
  // string, or { "ja", "en" }; {target} is where the selected element goes; "when" (optional): big-picture,
  // design-level, storming, model, element, aggregate, event, state, none
  "templates": [
    { "id": "glossary", "name": { "ja": "用語を確かめる", "en": "Check the terms" }, "text": "用語集と食い違うところを挙げて", "when": ["model"] }
  ],
  // the knowledge taken from the sessions (ADR 0031): see below
  "knowledge": { "store": "files" },                        // default: files, the project named after the directory
  // collab, agent and classifier: see dt guide session-config
}
```

**Dependency descriptors.** `rules.dependencies` defaults to `false`. When set to `true`, it enables
command dependency generation, display and baseline review independently of rule levels. Each side of
a baseline comparison uses its own setting.

**Rule levels.** `rules.contexts` overrides `rules.default` by context name. The default is `questions`.

| Level | What it enables |
| --- | --- |
| `off` | Suppresses question topics where all target and emitter contexts are `off`. Rules still parse and `dt check` still validates them. |
| `questions` | Includes ordering decisions in `dt check`, `dt ask` and `dt show <topic>`. |
| `tests` | Also generates the context's rule scenario suite with `dt generate ts`. If `generate.ts.tests` is omitted, generating scenarios also emits the contract test modules in the default test directory. |

A topic spanning `off` and an enabled level stays visible. For a topic without a modeled emitter, the event's
context takes the emitter's place. The decision commands print a note on stderr when they omit topics. With
`--base`, the baseline reads `rules` from the config and any local override tracked at that revision. The omission
count includes distinct topics hidden in either revision.

A context override can be a level string or an object with `level` and an optional `open` setting. The default
`open: "report"` lists items without failing. `open: "fail"` makes `dt check` exit 1 for in-scope open items in a
visible topic that touches the context as target or emitter. Reported lines never affect the exit code. The decision
commands and `dt generate ts` check the override names against the current model.

**Knowledge: `knowledge`.** Where the knowledge taken from the sessions is kept, which project it belongs to, and when it
is extracted from the talk ([Knowledge from the sessions](#knowledge-from-the-sessions)). Every key is optional; with `cloudflare`, `project` and `url` are required.

```jsonc
{
  "knowledge": {
    // files: one Markdown file per item in the workspace's knowledge/ (versions left to git; anything in it stays in
    // git's history). cloudflare: the Worker you deploy from DomainTrail's template, behind Cloudflare Access (an item
    // and its personal data can be deleted for good)
    "store": "cloudflare",                                  // default: "files"
    // the project this workspace reads and writes: lowercase letters, digits and "-", 63 characters at most. Required
    // with cloudflare, so that every clone and worktree names the same one; with files, by default the workspace's
    // directory name made into one ("My Shop" → "my-shop"), which changes nothing: the files are the workspace's own
    "project": "shop",
    // the Worker's base URL: https (http only on localhost, for wrangler dev); required with cloudflare, unused with files
    "url": "https://knowledge.example.com",
    "extraction": {
      "enabled": false,          // off unless enabled; the facilitator switches it for the session in the Live View
      "quietSeconds": 30,        // an extraction after this many seconds without a message after a person's (and after each answer of the AI, and at the end)
      "minIntervalSeconds": 60,  // at most one extraction per this many seconds
      "contextMinutes": 10,      // the talk before the new messages given as context, in minutes
      "gateContextMinutes": 3,   // the same for the light model that decides first whether to extract
      "settleSeconds": 120       // a held update or conflict applies after this many seconds of quiet on its topic (dropped if still held at the end)
    }
  }
}
```

What each store keeps, how the extraction decides and what deleting does: `dt guide knowledge`.

The `cloudflare` store's Access service token is never in the file: dt reads it from the environment variables
`DOMAINTRAIL_KNOWLEDGE_CLIENT_ID` and `DOMAINTRAIL_KNOWLEDGE_CLIENT_SECRET` (sent as `CF-Access-Client-Id` and
`CF-Access-Client-Secret`). Give the session's dt the token that writes and `dt mcp` the one that reads. Since the token
goes to `knowledge.url`, the Worker's URL and the project are security-relevant settings you approve (above). A
`"store": "files"` in your local file tries things out without the Worker, the project's `url` left unused.

CLI options win over the file: `generate ts --out`, `open --port`, `open --host` (and `collab --port`, `collab --host`). `--out` replaces `generate.ts.out`
only; contexts listed in `generate.ts.contexts` keep their own directories. Sources and output directories, `--out`
included, must stay inside the config file's directory (the root without a config file): an absolute path or one with
`..` is a config error, and an output directory reached through a symlink stops generation. A name in
`generate.ts.contexts` that is not a context of the model is a config error, reported by `generate ts` once the model
has been checked; so is a name in `generate.ts.tests.types` that is not a type of the model, and one that is not a
recursive type is warned about. Without `generate.ts.tests.out`, the tests follow `--out` (`<out>/tests`); the tests of
a context with a `module` go into `<its out>/tests`. The policies of a context
are `generate.ts.contexts.<Context>.policies` if given, else `generate.ts.policies`, else `optional` (see
[Reactions to events](#reactions-to-events-policies)).

**Sources and `.gitignore`.** The sources are the files below the root that match `sources`, outside `node_modules`,
`.git` and `.domaintrail`, and not ignored by git: every command that finds them (`check`, `generate`, `open`, `collab`, `fmt`,
`show`, `lsp`) skips the files and directories that the `.gitignore` files ignore, with git's rules (`!` negation,
`dir/` for directories only, a leading or inner `/` anchoring to the file's directory, a deeper file winning). The
`.gitignore` files that count are those of the root and its subdirectories, those of the directories above the root up
to the top of the enclosing git repository, and the repository's `.git/info/exclude`; without a repository, only those
from the root down (a `.gitignore` counts whether or not the directory is a repository). A root that the rules above it
ignore (a copy of a project in an ignored directory, checked with `-r`) is still checked, with the `.gitignore` files
from the root down only. So a generated or cloned copy of the model in an ignored directory (an editor's grammar
checkout, a build output) is not checked twice. `"respectGitignore": false` turns this off; files named on the command
line (`dt fmt <files>`) are never skipped.

**Where dt keeps its files.** Nothing of dt's is written into the workspace but the generated sources: what dt keeps of
a workspace is outside it, per user, in one directory per workspace named after it and a short hash of its real path
(`shop-3f9a1c2b`), with a `workspace.json` that records that path:

| What | Where (Linux and macOS) | Windows |
|---|---|---|
| State: the session (`session.db` and its WAL files, `blobs/`), the running server's address (`server.json`), the record of `dt generate ts` (`generated.json`) | `$XDG_STATE_HOME/domaintrail/<workspace>/`, by default `~/.local/state/domaintrail/<workspace>/` | `%LOCALAPPDATA%\domaintrail\state\<workspace>\` |
| Cache, made again when missing: the layouts (`layout.json`) | `$XDG_CACHE_HOME/domaintrail/<workspace>/`, by default `~/.cache/domaintrail/<workspace>/` | `%LOCALAPPDATA%\domaintrail\cache\<workspace>\` |

`DOMAINTRAIL_STATE_DIR` (an absolute path, or one relative to the working directory) replaces the state's root, for CI
and containers: the workspaces' directories go below it. A state or cache directory inside the workspace (or a workspace
inside one) is refused: the AI reads the workspace, and never the sessions (`agent.read.paths` refuses them too).
Directories are 0700 and files 0600, private to you, and dt never writes through a symbolic link there. Two workspaces
whose names and hashes are the same are told apart by `workspace.json`: the second is refused, and says so. A moved
workspace starts a new session (its directory has another hash); the first run says where the old one is.

Nothing there is removed by itself. `dt session prune` lists the directories of workspaces that no longer exist (deleted,
or moved), and with `--older-than <days>` also those not used for that long; `--yes` removes them. The state of a
running server is kept.

Older versions kept all of this in `.domaintrail/` in the workspace. The first command that uses the state (`dt open`,
`dt collab`, `dt agent`, the links, `dt generate ts`) moves it — the session database with its WAL files, the blobs,
the layouts — prints `Moved .domaintrail/ to ~/.local/state/domaintrail/<workspace>/` once, and deletes the emptied
`.domaintrail/`. It refuses while a server of the older version still runs there (stop it first), keeps `.domaintrail/`
as it is when the new directory already holds a session, and keeps the files in it that are not dt's. The move copies,
checks and then renames the files into place: a move cut short leaves the old directory whole, and the next run
finishes it.

A `.domaintrail/` can also come with a cloned repository, so the move takes only what it can trust:

- Nothing moves when git tracks or does not ignore anything in `.domaintrail/` (in any case of its name; dt's own
  always ignored itself), or when git cannot tell: it is left as it is, the workspace starts a new session, and the
  line says how to remove it (`git rm -r --cached .domaintrail` when it is tracked). Outside a git repository there is
  nothing to ask. A directory named in another case (`.DomainTrail`) is not dt's and is never moved.
- Only regular files of yours, in directories of yours that nobody else can write, move; the others stay, named in one
  line. The session database moves with its WAL files or not at all.
- The moved database keeps the session — messages, runs, revisions, participants — but none of its credentials: the
  sign-ins, the facilitator links, the sign-in and pairing codes, the invites and who holds the facilitator role are
  deleted, so everyone signs in again (`dt open` prints a new link; `dt collab` a new facilitator link). Only a
  database dt made moves: its schema must be exactly the one a known version of dt made (every table, column and index;
  no trigger or view, nothing more); any other is not moved.
- The record of `dt generate ts` (`generated.json`) is not moved: it says which files a run deletes. The next
  `dt generate ts` writes its output as usual and records it; generated files of earlier runs outside the output
  directories it writes (a moved output directory, a removed context) are not deleted then: delete them by hand.
- Its `.gitignore` files, a stopped server's `server.json` and an old `agent.json` are not kept either.

<!-- topic: lsp -->
## Language server

`dt lsp` is a language server (LSP) for `.dt` and `.dtes` files, speaking over stdin/stdout. Editors and AI agents start it; it
runs until the client shuts it down. It offers:

- **Diagnostics equal to `dt check`**: the same rules, severities, codes (the rule ID, e.g. `M009`) and messages,
  computed over the whole workspace (the config's `sources`) with the unsaved text of open files, after every change.
  An optional hint starts on the next line (`hint: did you mean 'Confirmed'?`) and may span several lines. The
  diagnostic's `data.hint` contains the hint text, including any line breaks. Start the server with
  `dt lsp --base <ref>` to publish comparison diagnostics against that Git revision. When the comparison
  reports a stale clause (M059), the editor can offer a quick fix to remove it.
- **Go to definition** and **find references** for types, states, events, errors, field sets and the commands of
  policies, across files and contexts (`Sales.Order` included).
- **Hover**: kind, name, Japanese name, `///` description, the expression of an invariant or requirement, the
  `emits` entries of a command and the policies that run it, the reaction of a policy, and the policies that react to
  an event.
- **Outline** (document symbols), **completion** of names, and **rename** of contexts, context elements, states,
  kinds and commands. Rename updates references and inserts `renamed from OldName` when the declaration has no
  comparison clause. If an enclosing declaration changes name, the edit keeps the recorded source of each
  descendant clause and switches between `renamed from` and `moved from` as needed. See
  [Rename and move tracking](#rename-and-move-tracking).
  Rename also supports common aggregate reference fields and event role fields. It updates policy bindings,
  explicit emitter references, and uses in expressions. If any possible use is unresolved, the editor refuses the
  rename.
- **In `.dtes` files**: the diagnostics (S rules, the `ref`s checked against the model), formatting as `dt fmt`, hover
  (kind, ID, label, `///` description, storming and `ref`), the outline of each storming, and go to definition of a
  local reference (a relation's target, a timeline step) and of each part of a `ref` (`Sales`, `Sales.Order`, its
  command), into the `.dt` files.

The workspace is the config found from `--root` or `--config` when given, else from the client's (first) workspace
folder, else from the current directory, exactly as `dt check` would find it there (with the same sources, `.gitignore`
included). When that search finds no config file, the first `.dt` or `.dtes` file opened below that directory whose directory or
a parent (up to it) has a `domaintrail.jsonc` / `domaintrail.json` makes that config the workspace: its directory is
the root, its `sources` are loaded, and the files no longer in the workspace lose their diagnostics. So opening a
repository with the model in `examples/shop/` checks that model as `dt -r examples/shop check` does. A session has one
workspace: a file opened later under another config file gets no diagnostics, and a warning says so once (open that
directory as its own project to check it). An open file outside the workspace's sources gets no diagnostics either.

A client needs only: command `dt lsp` (with `dt` on the `PATH`, or e.g. `npx dt lsp`), transport stdio, file
extensions `.dt` and `.dtes`. For Claude Code, a plugin declares it in an `.lsp.json` at the plugin root (load it with
`claude --plugin-dir <plugin directory>`); Claude then sees the diagnostics after each edit of a `.dt` or `.dtes` file:

```json
{
  "domaintrail": {
    "command": "dt",
    "args": ["lsp"],
    "extensionToLanguage": { ".dt": "domaintrail", ".dtes": "dtes" }
  }
}
```

<!-- topic: knowledge -->
## Knowledge from the sessions

A storming says what happens; the talk around it says why, how often, who said so, and what the AI found when asked.
**Knowledge** keeps that, item by item, apart from the `.dtes` and `.dt` files and tied to their stickies (ADR 0031).
The test for a piece of text: if it were deleted, would the drawing change? Then it belongs in the storming. If the
drawing stays the same but reading or changing it correctly needs the text, it is knowledge.

| | Storming (`.dtes`) | Knowledge |
|---|---|---|
| Holds | what happens, who does what, what reacts | why, how concretely, who said it, what was found |
| Size | one short label per sticky | long, with numbers, exceptions, images |
| Truth | the current agreement only (history in git) | dated: what was said stays said, even when later overturned |
| Checked | references, types, the link to the `.dt` | only that the stickies it is about exist (K002) |
| Written by | the AI tidies, people correct | taken from what people say and the AI answers; people delete what is wrong |

**An item** holds one finding: its **title** (one short line of plain text, at most 40 characters, which a closed item
shows alone), its text (Markdown, without headings — the title is its heading, and a `#` line shows as an ordinary
paragraph; images as `![…](image:img_…)`), the stickies it is `about`
(`<Storming>.<LocalId>`, so that a label can be renamed in place), its **sources** (the session, the message, its time
and a short quote, which lets a reader check the wording without the session database), a version, and the items it
**conflicts with**. Four labels, fixed for now:

| Label | Values |
|---|---|
| `when` | `as_is` AS-IS, `to_be` TO-BE, or none |
| `kind` | `rule` ルール, `flow` 流れ, `example` 例, `term` 言葉, `pain` 困りごと, `want` 要望, `decision` 決定 |
| `origin` | `said` 発言 (one person, not confirmed), `agreed` 合意 (several present agreed), `investigated` 調査 (the AI checked code or documents), `inferred` 推測 (the AI's hypothesis, said by nobody) |
| `perspective` | a role (案件担当, 営業 …), never a person's name; optional |

An item records what was said or found at a time; nothing marks it confirmed: `origin` tells how far to trust it. A
`term` is about the words of the business; the `.dt` `terms` keep defining the model's.

**Bookmarks** are shared across the project. Bookmark an item that you want to return to, for example one to discuss
with a domain expert. The ナレッジ list can show bookmarked items only, together with its other search filters. Anyone
in the project can add or remove one. A bookmark records attention, not confirmation of the finding: it does not
change the item's text, labels or content version. Corrections and extraction leave it in place. A retired item keeps
its bookmark but stays out of the ordinary list; unretiring reveals it again. Deleting an item clears its bookmark.

**Taken from the talk.** In a session (`dt open`, `dt collab`), the AI's **extractor** turns the talk into items: after
30 seconds without a message following a person's message (`quietSeconds`), right after each answer of the AI, and when
the session ends; at most once a minute (`minIntervalSeconds`). It is **off unless enabled**:
`knowledge.extraction.enabled` gives the default, and the facilitator switches it for the session with the 💡 in the
Live View's app bar (the others see a 💡 while it is on). Each extraction goes through three stages, so that the
stronger model runs only when there is something to extract:

1. messages that are surely nothing (empty, emoji only, a fixed acknowledgement) stop it, without any model;
2. a light model (`agent.extract.gateModel`, Haiku unless configured), given the new messages, the talk of the last
   `gateContextMinutes` and the stickies' names, says whether they hold a finding; it stops the extraction only when
   sure;
3. the extractor (`agent.extract.model`; no tools, a fresh Claude Code process each time) reads the new messages, the
   talk of the last `contextMinutes`, the workspace's stickies (below), the items made in this session, those about the
   stickies the talk points at and those about the stickies the new messages name by their label, and replies with
   operations: **add** an item, **addSource** (the same finding again; `said` may become `agreed`), **update** (more
   precise; with the messages it rests on as new sources) or **conflict** (both kept, linked). Each add, update and
   conflict carries the title: short and concrete (「月末締めの案件は翌月の作業になる」, not 「締めについて」), in the
   talk's language, never a person's name; an update rewrites it when the finding changed.

Both models see the same stickies: those of the storming the facilitator's page has open (else one any page has open)
and of the session's current journey; when neither is known, every storming's; at most 300. The extractor links each
finding to the stickies it is about by meaning, preferring those pointed at with `#`, so that items get their sticky
even when nobody points at one.

Each extraction's stages and what each model cost are recorded in the session database. Switched on again after being
off, the extraction picks up the last `contextMinutes` of talk, not everything said while it was off. So that a remark
in mid-talk does not become a conclusion:

- add and addSource apply at once (a wrong item costs a deletion); update and conflict are **held**, unseen, and apply
  only when the next extraction makes the same call or the topic stays quiet for `settleSeconds`; those still held when
  the session ends are dropped;
- an update carries the messages it rests on as new sources (one without is dropped) and then makes a new version,
  so that a correction can be followed to its message; only a rewording that adds no source rewrites an item made in
  this session in place; versions are kept for items of earlier sessions (and for a person's correction);
- a correction within the same stretch of talk is an update, not a conflict; questions and "maybe" are not extracted,
  or get `inferred`; `agreed` only when the talk moved on without objection;
- an extraction is sent as operations: one on an item a person corrected or deleted meanwhile is dropped, and the
  person's change stands.

Nobody approves item by item: everything extracted is kept, and what is wrong or unwanted is deleted afterwards.

**Where it is kept: the store** (`knowledge.store`, see [Configuration](#configuration)):

| | `files` (the default) | `cloudflare` |
|---|---|---|
| Where | the workspace's `knowledge/`, committed with the model | a Worker you deploy from DomainTrail's template: D1 and R2, behind Cloudflare Access |
| Versions and audit | git's history; `knowledge/audit.jsonl` | the store's own (`?history=1`, `GET /audit`) |
| Deleting | gone from the working tree, **not from git's history** | gone for good after the sweep (D1's Time Travel keeps 30 days) |
| Read outside a session | the files, `dt mcp` | `dt mcp`, the Worker's page (`dt publish`) |
| For | trying it out; projects where no personal data is spoken | projects where personal data may appear, and readers without the repository |

What must be protected is **personal data, which must be deletable on request**; keeping knowledge on GitHub, showing
it to developers and sending it to Anthropic's API are accepted. git cannot forget what was committed, so a project
where a name, a phone number or a customer's details may be spoken uses `cloudflare`.

With `files`, each item is `knowledge/<id>.md` (`kn_…`): a YAML front matter (its `title`, labels, `about`, conflicts,
session, times and sources with their quotes) and the text, written by dt in a fixed order so that a diff shows what changed; its
images are in `knowledge/images/`. `knowledge/audit.jsonl` (who changed what) and `knowledge/redactions.jsonl` (the
redaction log, IDs only) are appended, and merge with `union` (`knowledge/.gitattributes`). Commit them with the
model. A person may edit an item's file by hand; `dt check` reports one that does not read (K001) — among them one
without a `title`, as written before items had one —, which the store skips and never writes over, and an `about` that
names no sticky of the workspace (K002).

With `cloudflare`, every clone and worktree that names the same `knowledge.project` and `knowledge.url` reads and
writes the same knowledge. The Worker's migration 2 adds the title and removes the items written before it (the
feature is still in development). Deploying and upgrading the Worker, its Access application and service tokens:
`node_modules/domaintrail/dist/knowledge-worker/README.md`.

**Reading it.** In a session, the Live View marks the stickies that have knowledge, lists a sticky's items and every
item in the ナレッジ tab, each closed to its title and labels; an opened item's labels are the tab's filter chips, and
pressing one shows the tab filtered by that label ([the Live View](live-view.md#knowledge)). The session's AI reads it too: its answers and
runs get `dt mcp`'s tools when the store is usable when `dt agent` starts (`files`: `knowledge/` exists; `cloudflare`:
approved, with the token), and cite the items they rest on. Outside one, Claude Code reads it through `dt mcp`
(below), and with `cloudflare` the business reads it on the Worker's page (`dt publish`, below).

**Knowledge CLI.** `dt knowledge` uses the configured `knowledge.store` and project. It reads and manages items
created by session extraction; there is no command to create an item manually. For example:

```sh
dt knowledge list --query delivery --about Issue.Requested --when as_is --kind rule --origin said
dt knowledge list --session s1 --perspective Sales --bookmarked --retired include --limit 20 --json
dt knowledge list --retired only --limit 20 --cursor '<cursor from previous page>'
dt knowledge show kn_00000001 --history
dt knowledge show kn_00000001 --json
dt knowledge edit kn_00000001
dt knowledge retire kn_00000001 --reason replaced --replaced-by kn_00000002
dt knowledge unretire kn_00000001
dt knowledge proposals --json
dt knowledge approve rp_00000001
dt knowledge dismiss rp_00000002
dt knowledge delete kn_00000001 --yes
dt knowledge restore kn_00000001
```

`list` returns newest items first. `--query` searches item titles, text and source quotes where supported.
`--about` takes a `<Storming>.<LocalId>` sticky reference. `--about`, `--when`, `--kind` and `--origin` can each be
repeated; the other filters are `--perspective`,
`--session`, `--bookmarked` and `--retired exclude|include|only` (default `exclude`). `--limit` accepts 1–100
(default 20); pass the next cursor returned by one page to `--cursor` for the next. `--json` prints one JSON document
for each command, including an `{ "error": "…" }` document on failure. `show --history` includes earlier versions
when the store has them; the files store uses git history instead.

`edit` opens a temporary JSON document in `VISUAL` or `EDITOR`. Change `title`, `text`, `labels` and `about`; keep
`id` and `version` unchanged. Saving unchanged content leaves its version and audit unchanged; a changed edit checks the
version when saving and refuses a stale edit if the item changed while the editor was open. `retire --reason` accepts
`replaced`, `obsolete` or `wrong`; `--replaced-by` requires
`--reason replaced`. `proposals` lists open retirement proposals; `approve` applies one and `dismiss` rejects one.

Writes to the files store use the operating system username by default. Writes to the Cloudflare store require
`--actor <name>`; files writes may also supply it. CLI actor names are self-asserted and recorded with a `cli:` prefix,
not verified Cloudflare Access identities. `delete` asks for confirmation with the item's title; in a noninteractive
run, use `--yes`. `restore` can recover a deleted item before the store sweeps it (see below).

**Retiring.** An item that no longer holds — a newer item says it better, it was true and is not any more, or it was
wrong — is **retired** (廃止), not deleted: its text, sources and versions stay, as the record of what was said. A
retired item is left out of the lists, of a sticky's knowledge and of the dots, and **the AI never reads it**: the
answerer and the runner start `dt mcp --without-retired`, and the extractor is told only the retired items' titles and
reasons, so as not to make one again. Anyone in the session retires an item (廃止する, a reason or none, 元に戻す for 10
seconds) or undoes it (廃止を取り消す), in the Live View and on the Worker's page; both are in the audit log.

The AI only **proposes**: the extractor, when the talk or a decision overturns an item (`retire`), or when it brings a
retired item's topic up anew (`unretire`, instead of adding it again), and the review of a run, through the store
(`KnowledgeStore.propose`). Every proposal has a reason and its evidence — decisions, changed stickies, messages —, and
waits in 廃止の候補 at the head of the ナレッジ list until someone approves or dismisses it. An AS-IS item is never
proposed for retirement for differing from the TO-BE (a sticky drawn otherwise, a TO-BE decision): the store refuses a
proposal whose evidence is only that. A dismissed proposal is remembered: the same reason on the same evidence is not
proposed again; new evidence (another message, a new decision, another sticky) proposes it again. With `files`, a
retired item's file has a `retired:` map, and the proposals are `knowledge/proposals/<rp_…>.json`; with `cloudflare`,
the Worker's migration 3 adds them (deploy the new Worker: its README's Upgrade).

**Conflicts.** Two items that contradict each other are linked and shown side by side, with ホットスポットにする (a
message that asks the AI to add a hotspot) and 食い違いではない (the link removed from both). A conflict whose other side
was deleted no longer shows.

**Correcting and deleting.** Anyone who can open the project may correct (直す: title, text and labels, a new version) and
delete (消す), in the Live View and on the Worker's page. Deleting hides the item from everyone at once, with 元に戻す
for 10 seconds; then the store's **sweep** (the `files` store's: run by dt on its next write and every few minutes;
the Worker's: a Cron Trigger every 5 minutes) removes every version and image of it, and appends the IDs of its source
messages to the project's **redaction log**. Every dt of the project reads the log when it starts and every 3 minutes
during a session, and redacts those messages (and the copies of their text) in its own session database, so that the
sessions on other machines forget them too. With `files`, the item stays in the commits that had it: rewrite the
history (and every clone) to forget it.

<!-- topic: mcp -->
### MCP server (knowledge for Claude Code)

`dt mcp` is a Model Context Protocol server over stdin/stdout that gives Claude Code (or any MCP client) the project's
knowledge — what was said and found in its sessions (ADR 0031) — read-only, from the store the config's `knowledge`
names (`files`: the workspace's `knowledge/`; `cloudflare`: the Worker, with the service token that reads in
`DOMAINTRAIL_KNOWLEDGE_CLIENT_ID` and `DOMAINTRAIL_KNOWLEDGE_CLIENT_SECRET`). Its tools:

- `knowledge_for_element({ element, include_retired })` — the items about an element, newest first, each with its ID,
  title, labels, date and text (cut when long).
  `element` is a sticky, `<Storming>.<LocalId>` (`Ordering.CreateSpecification`), or a `.dt` element prefixed with
  `dt:` (`dt:Sales.Order.confirm`, `dt:Sales.Order`, `dt:Sales.OrderPlaced`), resolved through the stickies whose `ref`
  is that element or one inside it. The tool to call before implementing an element.
- `knowledge_search({ query, about, when, kind, origin, perspective, limit, include_retired })` — every given filter holds: `query` full
  text (titles, texts and quotes), `about` stickies or `dt:` elements, `when` / `kind` / `origin` one value or a list, `perspective` a role,
  `limit` at most 50 (default 20).
- `knowledge_get({ id, history })` — one item whole: its title and text, labels, stickies, conflicts and sources with their
  quotes; with `history`, its earlier versions (the `files` store keeps none: `git log -p knowledge/<id>.md`).

A retired item is left out unless `include_retired` is true; then it is marked `RETIRED` with its reason and the item
that replaced it, and `knowledge_get` marks it too. `dt mcp --without-retired` (what the session's AI starts) never
gives one and offers no `include_retired`.

The stormings are read again on every call. A wrong input, an unknown item or a store that cannot be reached is an
error of the tool, with its reason. With `cloudflare`, the service token goes to `knowledge.url`, so `dt mcp` opens the
store only when the workspace's security-relevant settings are approved as they are now (it cannot ask: its stdin is
the protocol's); approve them by starting `dt open`, `dt collab` or `dt agent` in a terminal once, and again after a
change of `knowledge.url` or `knowledge.project`. Register it in Claude Code from the workspace (with `dt` on the `PATH`, or
`npx dt mcp`):

```sh
claude mcp add domaintrail -- dt mcp
```

or, for everyone working in the repository, in `.mcp.json` at its root (add `"-r", "domain"` before `"mcp"` when the
config is in `domain/`):

```json
{
  "mcpServers": {
    "domaintrail": { "command": "dt", "args": ["mcp"] }
  }
}
```

<!-- topic: publish -->
### Publishing the stormings (the knowledge page)

With `knowledge.store: "cloudflare"`, the store's Worker also serves a read-only page behind the same Access: people
from the business read the knowledge there at any time, on the canvas of a storming (ADR 0031, section 11). The
Worker cannot read the repository, so `dt publish` sends it each storming's **published form**: the stickies with
their labels, links and places, as the Live View lays out the whole storming at its Big Picture and its Design Level,
with the commit and date of the drawing — no chat and no person. Run it in CI when `main` changes, so that readers
see the drawing that was agreed and merged. The same drawing published again changes nothing.

```sh
dt publish                          # every storming
dt publish --storming OrderToCash   # some of them
dt publish --prune                  # then remove the stormings the workspace no longer has
dt publish --out published/         # the forms as <ID>.json files, sent nowhere (any store)
```

A storming removed or renamed in the workspace stays on the page until `dt publish --prune` removes it (`DELETE
/published/<storming>`, a writing token only); the knowledge about its stickies stays, listed apart. `--prune` sends
nothing while a `.dtes` file has an error, so that a storming that does not parse is never taken for removed.

It sends the **writing** service token (`DOMAINTRAIL_KNOWLEDGE_CLIENT_ID` and `DOMAINTRAIL_KNOWLEDGE_CLIENT_SECRET`)
to `knowledge.url`, so, like `dt open`, it publishes only with the workspace's settings approved: approved before, or
asked in a terminal. In CI nobody can be asked: pin the destination outside the repository with
`DOMAINTRAIL_PUBLISH_URL` and `DOMAINTRAIL_PUBLISH_PROJECT` (CI variables, not files of the repository), and
`dt publish` goes ahead only when the config names exactly that Worker and project; a commit that points
`knowledge.url` elsewhere makes it refuse instead of sending the token there. Fetch the whole history
(`fetch-depth: 0`), so that each drawing is dated by the last commit that changed its file. The Worker's README has a
GitHub Actions example.

The page shows the storming with a dot on each sticky that has knowledge (a mark for a conflict), a sticky's items
when it is selected, the ナレッジ list with its search and filters, the items about stickies no published storming
has (removed or renamed) apart, and the date of the drawing. Anyone who can open it may bookmark or unbookmark an item,
and use ブックマークのみ表示 to return to the project's shared selections. They may also correct, retire and delete, with
元に戻す for 10 seconds, and approve or dismiss the 廃止の候補; the retired items are hidden there too unless 廃止も表示.
`dt publish` sends the drawing only: a retired item gives no dot on the page, nor is it listed among the items about
missing stickies.

<!-- topic: editors -->
## Editors

**Zed.** The extension in `editors/zed` of the repository highlights `.dt` files with the tree-sitter grammar in
`tree-sitter-domaintrail`, gives brackets, indentation and an outline (contexts, their declarations, the states and
commands of aggregates), and starts `dt lsp` (diagnostics, navigation, hover, rename, formatting; see [Language
server](#language-server)). Install it with *zed: install dev extension* and the `editors/zed` directory of a clone
(it needs Rust, installed with rustup). The language server is the first of: `lsp.domaintrail.binary` in Zed's
settings, `dt` on the `PATH`, else domaintrail at the version the extension pins, installed into the extension's own
directory and run with Zed's Node. By default the extension runs no file of the project (such as its
`node_modules/.bin/dt`); to use the project's own `dt`, name it in the settings. Zed merges a project's
`.zed/settings.json` into these settings, so a project can name a command too, as for Zed's built-in language servers:
open untrusted repositories in Zed's restricted mode.

```json
{ "lsp": { "domaintrail": { "binary": { "path": "/path/to/dt", "arguments": ["lsp"] } } } }
```

Open the directory with the `domaintrail.jsonc` as the project, or a directory above it: then the first `.dt` file
opened picks the nearest config (see [Language server](#language-server)), provided no config is found from the
project directory itself. Directories that `.gitignore` ignores, such as the grammar checkout Zed keeps in
`editors/zed/grammars` when the extension is installed from a clone, are not part of the workspace.

**Other editors.** Any LSP client works with command `dt lsp`, transport stdio, file extensions `.dt` and `.dtes`
(see [Language server](#language-server)). Editors that highlight with tree-sitter (Neovim, Helix, Emacs) can use the
grammar in `tree-sitter-domaintrail`.

**`.dtes` files** have no tree-sitter grammar and are not highlighted, in Zed either; `dt lsp` gives them diagnostics,
formatting, hover, an outline and go to definition.

<!-- topic: session -->
## Collaboration sessions

A **session** is the Live View with a chat to the AI, in one of two modes. **`dt open`** is for one person: on
loopback, signed in as the facilitator by the one-time link it prints (no form), every message goes to the AI. **`dt collab`** is the
Live View shared by several people while an AI agent edits the model: the facilitator runs it on their machine, the
participants open the page in their browsers, see each other, and post **messages** in a chat, about elements of the
`.dt` model or the `.dtes` stormings; the facilitator applies messages as **runs** (requests to the agent). In both,
the agent (Claude Code) runs in the same process when `claude` is usable, on the facilitator's workspace, one run at a
time (`dt agent` runs it alone, in another terminal or on another machine). The edits reach every page through the
Live View, and every run leaves a **revision** of all the `.dt` and `.dtes` sources that can be compared or restored.
Sessions need Node.js for `node:sqlite`. The Langium dependency requires Node.js 22.22.2 or later in the 22 line,
24.15.0 or later in the 24 line, or 26 or later. In the repository,
`docs/session-first-run.md` walks through a first run with Claude Code, and ADR 0026 has the decisions behind them.

**The commands.** All four find the workspace like `dt check` (`-r`, `-c`):

- `dt open` — the Live View and a chat for you alone, at `http://127.0.0.1:4321` (`--port`, `--host`, or `open.port` /
  `open.host`; `--base <ref>` compares with a git revision), until Ctrl+C. It prints a one-time link instead of the
  plain address: opened within 60 minutes, it signs that browser in as you, the facilitator (an HttpOnly session
  cookie this server alone knows: a restart prints a new link), with no join form; a browser or another program without that cookie is not let in, and no one else
  joins. It answers loopback only (never `collab.access`'s hosts). The chat, runs and revisions are kept across restarts. It refuses a
  workspace with an open collab session (resume it with `dt collab`, or end it from its collab menu). With `--host` on
  a non-loopback address it serves the Live View read-only: no chat, no agent.
- `dt open link` — another one-time sign-in link, for the `dt open` server running on the workspace (each link works
  once, for 60 minutes; all are revoked when the server stops), e.g. for another browser or after the first link
  expired, without restarting the server. It refuses a running `dt collab` server (use `dt collab link`).
- `dt collab` — the session server for several people, at `http://127.0.0.1:4321` (`--port`, `--host`, or
  `collab.port` / `collab.host`; `--base <ref>`), until Ctrl+C or until the facilitator closes the session. A
  workspace has one open session: starting again resumes it, with its sign-ins, requests, runs and revisions, and a
  `dt open` session is continued as a collab one (its history kept; open the facilitator link to hold the role). It
  prints the page's URL, a one-time **facilitator link** and the agent API's address.
- `dt collab link` — another facilitator link, for the collab server running on the workspace (each link works once,
  for 10 minutes).
- `dt agent --code <code>` — the agent alone: it pairs with the running server (`dt open` or `dt collab`) with the
  one-time code `dt collab agent-link` (or `dt open agent-link`) prints, keeps the agent API's credential in memory, and
  takes on its two roles (below) — the **runner**, which runs the queued runs one after another, and the
  **answerer**, which triages and answers the messages addressed to the AI — until Ctrl+C or the session closes;
  `--once` handles one run and exits. `--role run` or `--role answer` takes on one of them; both by default.

`dt open` and `dt collab` start the agent, with both roles, in their own process (as `dt agent` would, over loopback) when Claude Code is
usable (`claude` on the `PATH`, answering `--version`, with the flags the agent needs); otherwise they start without
it and print one line saying why (`AI: not started (…)`). `--no-agent` does not start it; `--agent claude` makes an
unusable Claude Code an error. `--agent codex` runs the installed Codex CLI for the runner, answers, triage and
knowledge extraction; it errors if Codex is unavailable. `dt agent --code <code> --agent codex` selects it for a
standalone agent. Codex uses a fresh CLI process for each turn, so the `warm` and `restartAfter` settings do not apply.
Its default model is Codex's own; set `agent.run.model`, `agent.answer.model`, `agent.triage.model`, or
`agent.extract.model` to choose a model. A Codex PreToolUse Hook enforces the default runner tool policy:
DSL file reads and edits plus `dt fmt`, `dt check` and `dt guide`. Answer turns use a read-only Hook; triage and
extraction have no tools. Codex supports `agent.read.paths` through read-only private copies, refreshed before each
turn. The Hook permits listing and reading only those copies; it never grants them as writable directories. Codex
does not accept custom Claude Code `agent.run.allowedTools` rules.
`dt view`, `dt session start`, `dt session link` and `dt session subscribe` were
removed: each fails with the name of its replacement.

**Roles.** Everyone signed in is a **participant**: they see the Live View and the session's chat, a pillar at the
right end of the page — チャット: every message posted, one card per run, and the composer; AI の作業: everything sent to the AI,
awaiting an answer, running, queued and finished — and post messages. Closed, the chat leaves a 💬 button at the bottom right of the canvas that shows whether the
agent is running or waiting for an answer and how many messages and cards are new. The **facilitator** is whoever
opened the facilitator link while signed in (never derived from Cloudflare Access); a new link moves the role (the
collab menu's ファシリテーターを引き継ぐ issues one, as `dt collab link` does), and the previous holder's pages reconnect as a participant. Only the
facilitator applies messages, answers the agent, stops and reverts runs, records and restores revisions, changes the
shared 比較対象 (baseline) and closes the session (the collab menu's コラボを終える). The server checks every role; the page
only hides what is not yours.

**The collab menu.** The page calls a session a *collab* (コラボ). The chat's head has one button — the avatars and how
many are online ▾ — that opens the participants (where each is, and → to open the view another is on) and
the collab's actions: 招待リンクをコピー for everyone (the address of the page: the Live View's URL, the public URL
behind Access in `access` mode), and 退出 for a participant (it signs out). The facilitator has いまの状態を記録,
以前の状態に復元 (below), ファシリテーターを引き継ぐ and コラボを終える instead of 退出: they hand the role over first to leave. Ending asks first and
lists what is not finished — runs queued or running and questions waiting for an answer — then 終える. Every page then shows コラボを終えました: the changes (the runs that changed
files, with how many files and who asked), the participants and how long it lasted, computed from what the page held
when it ended; the session's record stays in the workspace's state directory (outside the workspace).

**Messages and sending to the AI.** Everything posted in the chat is a **message**, shown in the stream as it is
sent. A message is **addressed to the AI** when it mentions `@AI` or replies to the AI (one of its answers, or a run);
other messages are talk between people, and no model sees them ([ADR 0030](adr/0030-modes-triage-and-the-warm-agent.md)).
An addressed message is **triaged** — nobody says whether it is a question or a request: stage 1 (on the server) takes
sure acknowledgements such as ありがとう as needing no answer; stage 2 is Clef when `classifier` is enabled
(below); stage 3 is a light model of the agent's answerer (`haiku` unless configured, no tools); still unknown is a
question. A **question** (相談) is answered at once by the answerer, read-only, in parallel with the runs: the answer is
a message of the AI replying to it. A **request** (依頼) from the facilitator is queued as a run at once; from a
participant, the answerer writes a **change proposal** (what, where, how) that the facilitator approves (as is or
edited; several approved together are one run), or rejects with a note; its author may withdraw it while it waits.
Anyone may run the `/` commands (`/es:start`, `/es:exceptions`, `/guide` …; one of each kind at a time). What changes
files is the facilitator's to approve: the candidates of `/es:exceptions` and the like are checked and applied by the
facilitator, whoever started the command, and the brief of a participant's `/es:start` or `/model:start` (they answer
its questions) waits for the facilitator's 承認, 編集して承認 or 却下. An answer (`/guide`, `/es:recap`) is for everyone;
the ✓ on a step of the guide's map that only people can judge is the facilitator's to set or clear.
Participants see only where a triage went; the facilitator sees its record (each stage's answer, confidence, reason
and model). On each message the facilitator has the robot button, AI に送る (addresses it to the AI, as a mention would
have: its triage decides what follows, and a request the facilitator sends this way is queued without a proposal), and
… (その他の操作): もう一度送る once it was sent (a run of that message, queued at once; runs are serial, so it waits as
実行待ち while another runs), コメントをつけて送る (a run with a comment for the agent first) and まとめて送る (choose
several). Shift- or ⌘-click chooses messages too; a bar then offers コメント… and まとめて送る, one
run of all of them, and Esc leaves it. Right after sending, AI に送りました offers 実行を中止, which stops the run while it
is still queued. Participants see a run once it is in the stream, and the queue in AI の作業. Every message and
AI turn has a status slot at the right end of its name row, there only when the row has a status and then as wide on
every row (the longest state of the language), so what is there lines up in one column down the chat. The row's
actions (AI に送る and …, ↩, ☺+) take no room in it: they float in a small bar over the row's top right while it is
hovered or focused (or one of their menus is open), always on touch. The state is the work's, so
only the AI turn shows it (below); a message that was sent shows, in its slot, a small link to the AI turn of its
latest run (the AI's mark and ↓), its state in the tooltip (`AI の作業へ（実行待ち）`), and a click goes to the turn —
several messages sent in one run read as one queued run, not one per message. What the run did of each message
(`✓ 対応`, `◐ 一部`, `– 未対応`) is on the message's quote in the AI turn.

**Cards.** A run is one card, updated in place: queued, running (with the time), then done, a question, declined,
failed or cancelled; its status slot shows the state where nothing else does (queued, running with the time,
declined, failed, cancelled; a question shows itself), and the facilitator's ✕ that cancels a queued or running run
stands right after it, always shown. While it runs, one small line under its quotes (and under its
row in AI の作業) tells what the AI is doing now — `読んでいます`, `書き換えています`, `確かめています` or `まとめています`, with
the file (its last segment; the path in the tooltip) or the command (`dt check`). It changes as the agent goes, is
not kept once the run ends, and appears only after the agent first tells it. A card is one chunk of change, so it is named, not numbered: the AI gives each run a short title
(about 20 characters, in the requests' language), and the card's title is the one of its first run that has one — the
runs that continue it never rename it. The AI turn's name row reads `AI · 請求書の税区分 · 19:21` (who queued it in the
time's tooltip); before the AI gave a title (still running, or a run from before titles) it reads `AI · 19:21`, the
quotes under it saying what it is about. Where a card must be named without any title (AI の作業, a reply, a mark's tooltip), the head of its first
message stands for it, on one line. In AI の作業, the cards are grouped — 答え待ち, 実行中, 待ち (in the order they will
run, numbered), 終わったもの (newest first; すべて filters only these) — and the tab's badge counts the running and
queued ones. Each card's row is its name, then, small, whose messages its first run applied (`佐藤 ほか 2 人の依頼`), how
many runs when more than one and its time span (`19:21–22:32`; the running one's elapsed time), then
what the whole card changed in the model's words: up to three elements as chips — `＋` added, `✎` changed, `−` removed,
then `#` and the element's own name (its whole name in the tooltip; a click goes to it, a removed one is struck
through) — `ほか n` and 変更を見る; the same line is under each run's text. 変更を見る lists the elements added, changed
and removed, each with what it is (`返品 の状態`), and keeps the source diff of `.dt` and `.dtes` files folded at the
bottom. A field, a parameter or an invariant counts as a change of the element it is in. The chat speaks
of the work, not of revisions: their numbers are only in tooltips and in the source diff. At its top, a quote of each message it applied (`↳ name: …`) — followed, once the run replied, by
what it did of it, in its color (`✓ 対応`, `◐ 一部`, `– 未対応`; none for a message it asks about, whose question follows; the quote is cut with … first, never that), and,
when it applied several, the reply's short note on each; a click goes to the message (hovering one does not mark the
other). A run of the same messages as the one before on the card quotes them only when its reply says what it did
of them. A
run that answers the card's question appears in the chat after the question: the facilitator's answer is a human message,
followed by a new AI card showing queued, running and the result. In AI の作業, those runs stay in one change unit.
The answer links to the question, and the new AI card links to the answer: a line joins adjacent rows, while a row separated by other messages quotes the one it follows.
A run that picks another alternative of an assumption, or applies the same messages after a completed run, is added to the same
chat card under the one before, under its time alone (`19:25`; the run's number is in its tooltip). The card stays where its first run was queued; when it
changes out of sight, a pill at the bottom of the stream (「「請求書の税区分」が更新されました」, or 「AI が回答しました」 for an answer that arrived while you were scrolled up) goes to it; its ✕ (閉じる) puts it away without moving the stream, until something else changes out of sight. Scrolled up, the stream stops following the newest; a round ↓ button at its bottom right (最新へ) goes back to the bottom and follows again, marked with how many messages and AI turns arrived below since (`@ n` when some mention you or reply to you, as on 💬). For the facilitator, a question's options can be chosen in the card (one, or several
when it says so) and 答えて再実行 queues the run's messages again with that answer at once. その他 is the last row, a
radio or checkbox like the options: its own words are written in a dialog — ✎ at the row's end, or choosing その他
while it has none (Space or Enter on it too) — with the question at its top; 決定 (⌘/Ctrl+Enter) chooses その他 with the
words, キャンセル (Esc) leaves it as it was, and 決定 on an emptied text clears it. The row then reads
`その他: <the words>` on one line (all of them on hover). In a single-choice question その他 is one of the group: the
answer is one option or the own words, never both; choosing an option deselects その他 but keeps its words, so choosing
it again brings them back. In a multiple-choice question it is a checkbox, sent together with the options chosen. Words
under an unselected その他 are not sent. On a
done card, an alternative of an assumption queues them again with that pick and a note asking for it; the facilitator's ✕ (a bordered
button first among a queued or running card's actions, and at the end of its row in AI の作業) stops it after a
dialog asks: 実行を中止しますか？ for a running run (its work so far is not applied), 待ちの実行を中止しますか？ for a
queued one, with the card's name; やめる (or Esc) keeps it, 実行を中止 stops it (its state reads 中止). The card's ⋯
reverts the work (この作業を打ち消す, asked first, below) or shows its changes (変更を見る).

Three operations look alike and are kept apart by their words: **stop** (実行を中止) a run that is queued or running;
**revert** (この作業を打ち消す) a finished piece of work, by a new change that counteracts it, history and later
changes kept; **restore** (以前の状態に復元) the whole workspace to an earlier state.

**Reverting a piece of work.** On a card whose work changed files, the facilitator's ⋯ → この作業を打ち消す takes back
what that work changed and nothing else: later work's changes stay. Asked first (〈作業名〉の変更を打ち消しますか？ —
打ち消す or やめる), it sends the facilitator's message 「〈作業名〉の変更を打ち消す」 to the chat, so everyone sees what is
reverted, and the page goes to it; the revert is then followed in the chat alone, like any request: that message and
its card below it, whose state changes as it goes. It queues like any other change: behind the run in progress and the
runs waiting (実行待ち, 前に n 件 beside the state, as on any queued card), stoppable with ✕ 実行を中止 while it waits —
never refused because something is running. When its turn comes, the revert is done one of two ways:

- **Mechanically** when it can, by the server itself (no agent needed, none needs to be connected): for each file the
  work changed, the file is set back as it was before the work when nothing changed it since; otherwise the work's
  change is reversed line by line around the later changes (as `git revert` does), against the workspace as it is
  when its turn comes. The result is checked as a run's (`dt fmt`, no `.dt` error the workspace does not have now,
  every `.dtes` parses) and written. Its card is an AI turn like any other (who did it, the server or the AI, does not
  matter to the people in the collab), done, with the elements it changed and 変更を見る. When none of the work's
  changes is left by then (they were edited away by hand, say), the revert ends without writing anything and its card
  says 打ち消すものはありませんでした.
- **By the AI** otherwise — a later change overlaps or touches what the work changed (a file it added and someone
  edited, a file it changed and someone removed), or the reverted sources would not check: the revert stays queued
  for the AI — its card shows it simply as 実行待ち, why only in the tooltip on the state — and runs as any run (running, done, stoppable), with the work's changes file by
  file; the AI reverts only those, keeps the later ones and says what it could not revert and why.

A revert stopped or failed reads as any run (中止, 失敗 and why); a call that fails (the network, say) is told under the
chat as the other actions' failures are. A work being reverted (its revert waiting or running) or
reverted already offers no second revert (a revert that failed or was stopped can be asked again); a revert is work
too, and can be reverted in turn. What the AI assumed in a reverted work is closed as 打ち消し済み (no 承認待ち, no
承認), with who reverted it and when, as the work's own card says (打ち消し済み 〈誰〉 · 〈時刻〉).
**Restoring an earlier state** of the whole workspace is the collab menu's 以前の状態に復元, the last resort: it lists
the earlier states by what they were (コラボの開始時, 〈作業名〉の前, 〈作業名〉の後, 〈作業名〉の打ち消しの前, a state
someone recorded, 復元の前 or 復元の後), and the chosen one goes through the restore below.

**Replies to an AI turn.** Hover an AI turn (on touch it is always there) and ↩ 返信 in its actions starts a
reply to its latest run — when that run ended: done, failed, declined or cancelled (a question has its answer form, and
a queued or running run is not replied to yet). Anyone can reply. A chip `↩ 「請求書の税区分」への返信 ✕` (the card's
name) sits above the composer,
whose targets start with those of the run's messages (change them as usual); ✕, or Esc on an empty text, stops the
reply. The reply is a message like any other — classified like one (a 「ありがとう」 reads as talk), sent to the AI or not
by the facilitator (AI に送る runs it at once, or まとめて送る several replies as one run; in collab mode the facilitator's own reply
too) — and shows `↩ 請求書の税区分: <what the AI said>` on one muted line at its top, a click going to the card. The run
made from replies continues the replied run's card in place, quoting the replies like any applied message, and a reply to
that run extends the same card. The agent is given the replied run as context: its messages, how it ended, its reply
(summary, per-message status, assumptions, questions) and what it changed — the unified diff of the sources between
its base and result revisions, or only the list of the changed files when the diffs of all the replied runs together
exceed `agent.run.maxPreviousRunDiff` (20480 characters by default). Answering a question gives the agent the run
that asked in the same way. The current files stay the truth for the agent: other runs may have changed them since.

**Replies to a message.** People answer each other too: ↩ just before ☺+ on any message (on hover, always on touch),
one's own included, starts a reply to it. The chip reads `↩ 田中への返信 ✕` (the author by their current name), the
composer's targets start with those of the message, and the posted reply shows `↩ 田中: <the head of its text>` on one
muted line at its top, a click scrolling to the message and flashing it (nothing shows when the message is not there).
A reply right under what it replies to (the AI's answers included, and in Solo the AI's card under your message) has
no such line: it stays at the level of the other messages, joined by a thin line in the avatar column from the avatar
of the message (or the card) it replies to down to its own, and the replies that follow it on the same message hang
on the same line.
A reply to your message is marked in your stream as a message that mentions you is; nothing else notifies, and the
stream stays one list (no threads). Applied, such a reply continues no card, and the agent is given the message it
replies to — its author and text as they were sent — as context for the request.

**Votes and reactions.** Participants signal a preference; the facilitator decides. On a question's options, everyone
but the facilitator sees ♡ at the right of each option: a click votes for it (again to take it back). In a
single-choice question each participant has one vote, and voting another option moves it; in a multiple-choice question
any number. The same goes for an assumption of a done card: ♡ on 前提 means "keep it as it is", ♡ on an alternative
asks for that one — one vote per assumption, moving. Counts show as `♡ 2`, small; your own vote is a filled ♥ in violet.
Who voted is not on the screen: hover the count for the names, or click it for a small list (on touch). The facilitator
sees the counts (and the same names) next to the options of the answer form and next to 前提 and each 別案, never votes,
and nothing is chosen for them. A vote closes when its run is no longer the latest run of its messages — answering the
question, picking an alternative, or applying the same messages again — or when the run no longer waits for an answer;
cancelling that later run before it started opens it again. Closed votes are frozen, muted and not clickable (who
voted is still on hover and click). Once answered, a question stays as it was asked — the same options in the same
order, with their frozen votes — with the filled mark on what was chosen (その他 and its words as a last row, on one line: hover it for all of them, or click it to read them in a dialog), the other
options muted, and `回答 name · time` under the questions; the amber bar is gone. Each option starts with the mark of
its kind, the shape of the facilitator's controls: ○ for a single-choice question, ☐ for a multiple-choice one, filled
(◉, ☑) once chosen; screen readers hear 選択 / 未選択. An assumption is a group of rows, one under the other —
`○ 前提: …` and `○ 別案: …` for each alternative, each with its votes —, of which one is taken. One whose alternative
was picked shows ◉ on it, the others muted, and `選択 name · time` under it (the time goes to the run the pick queued, in
the same card); one
left as it was (a later run without a pick) has nothing filled and keeps only its frozen votes. A pick is recognized by the note the page writes for it. On every message and
every AI turn, anyone (the facilitator too) can **react** with an emoji: hover the message (on touch it is always
there) and ☺+ at the end of its actions offers a row of quick emoji (`collab.quickReactions`, by default 👍 👀 🤔 🎉 ❤️ 🙏)
and ＋, a small field where any one emoji can be typed or pasted (the OS emoji picker works there; Enter adds it, Escape
closes the field), with who reacted under them. The app gives no emoji a meaning. A reaction is exactly one emoji — a
ZWJ sequence (👨‍👩‍👧‍👦), a skin tone (👍🏽), a flag (🇯🇵) or a keycap (1️⃣) counts as one; text and two emoji are refused —
kept in one form, so ❤ and ❤️ are the same reaction. The reactions placed show under the message as emoji with counts, in
the order they first appeared; yours has its count in violet with a faint violet outline; a click toggles yours; the
tooltip shows the emoji and who. A message or a turn holds at most 20 different emoji (adding to one already there is
always possible). No closing, and neither votes nor reactions count as unread or notify anyone. A page that joins late
gets every vote and reaction with the session's state.

**Requests and targets.** A request is a text (up to 10,000 characters) about **0 to 20 targets** — none means the
whole workspace, and such a message shows no target chips (nor the composer any chip). A target is a `.dt` element (a context's element, a state or a command, by its model ID), a `.dtes`
element (by storming and local ID), or one **occurrence** of an event in a timeline. In the chat's composer, type `#`
to pick an element or a storming's note by its label or name (the list shows its kind and context or storming; ↑↓,
Enter or Tab, Esc; Japanese input works, `＃` too: a candidate is never picked while the IME converts): it becomes a
chip under the text and a small chip in the text (`#支払済み`), which the caret steps over as one character and one
Backspace deletes. (The text is stored with tokens, `#name[n]` for target n, which the composer never shows.) Wherever a target is shown on its own — a chip, being
written or sent, a mention in a sent text, a card named after its first message — it reads as its own name, without
what it is in (`#支払済み`, not `#請求書.支払済み`), its whole name in the tooltip; only the `#` list keeps the kind and
where beside each name, to tell the candidates apart. (Messages written before `#` named elements have
`@name[n]`: they still read as elements.) The chips are the request's targets: delete every mention of one to
drop it, or remove it with ×, which leaves its mentions as plain text. Selecting changes nothing in the composer: to
make the selection targets, press the 💬 button next to it on the canvas (or next to the element's name in the
inspector, for something selected in the explorer or by a search), or `C`; that adds it as chips, opens the chat and
puts the caret in the text. Once everything selected is a chip, the 💬 shows a ✓. The chips take two rows at most:
`+n` shows the others, and they fold again when you send. Selecting a
note in one timeline's view of a storming targets that occurrence (the timeline and the step), the integrated canvas,
which draws each event once, targets the event's definition, and a selection of several shapes adds each of them. The
text and chips you are writing stay in your browser (IndexedDB, per session and participant) until you send them. A
sent message never changes. (Sessions from before kept a *dismissed* mark on some requests; they load and show as
messages, and the page no longer dismisses.) A sent message shows its targets above its text as read-only chips, each
by its own name (`#支払済み`, its whole name in the tooltip), and its mentions the same way, a link to each; each target shows whether it is still in the sources
(`current`), no longer found (`stale`: a target is never re-bound to something else), or `unknown` while the file it
would be in does not parse. The agent sees each request's targets numbered from 1, so `#注文[1]` in one request never
means another request's target.

**Mentioning people.** Type `@` in the composer to mention someone in the session: the list offers the others —
online first, then those away, the facilitator among them, never you — with their avatar and name; it does not open
when no one else is in the session. Picking puts `@佐藤` in the text, as one piece (stored as `@name[pN]`; a sent
message shows the name they have now), and the message names them (up to 20 people; the server checks each is a participant of the session). In the stream a
mentioned person is a link that opens the participants at them. The person mentioned sees that message with a faint
blue background in their own stream, and while their chat is closed its floating button shows `@ 2` for the new
messages that mention them instead of the count of new items. Nothing else notifies: no sound, no e-mail. The agent
reads a person mentioned as a plain `@name`, never as a target.

**Runs.** A run is up to 100 messages sent to the AI (requests) with the facilitator's comment if any (its `note`, up
to 4,000 characters); its input is frozen when it is queued, and a message stays as it was, so it can go into another run later.
A run is `Queued`, `Running`, then `Completed`, `NeedsClarification` (the agent asked questions, answered in its card), `Declined` (the agent would not do the requests: they break its rules or are not
about the model; the chat shows why, and no `dt fmt`/`dt check` runs), `Failed` or `Cancelled`; the facilitator can
cancel a queued or running one. A run **succeeds** when the agent exits 0, `dt fmt` and `dt check` ran, there is no new
`.dt` error compared with the run's base revision, and every `.dtes` file still parses; diagnostics that were there
before and `.dtes` warnings are shown (before → after), not a failure. A run that changes nothing completes with its
base revision as its result.

**The review at a run's end** (ADR 0034). A run that changed stormings is reviewed before it ends, in the same run:
dt's rules look at its changes — a hotspot it resolved while the sticky it is on stayed as it was; a sticky it changed
under a hotspot it left open; a label or name it changed that another sticky still has; a sticky it added with the label
of another one —, then the agent gets one more turn (the same conversation when warm) with what they found, the
neighbourhood of what it changed (the hotspots on it, one relation away) and, when the session keeps knowledge and
extracts it, the decisions and rules about them (never AS-IS). It fixes what is at odds with the requests within their
scope, and says why for what it leaves. Knowledge is never changed by it: an item that no longer holds is proposed for
retirement (廃止の候補, with its reason and evidence, for people to decide; never an AS-IS item for differing from the
TO-BE), and one at odds goes to the next extraction as a candidate conflict. When a run renames a sticky, the knowledge about it is linked to the new name. The
card shows what was found, fixed and left (見直し), and 見直しを頼む while something is left. `agent.run.review: false`
turns it off.

**The agent's reply** is structured (Claude Code's structured output, `--json-schema`): a short summary, a line per
request (✓ done, ◐ partly, – not done, ? a question, with a note for the last ones), the assumptions it made where a
request left a choice open (with the alternatives it saw), and for a question up to 3 questions, each with up to 5
options (the page always adds "other"). The chat shows what the AI says — its summary, an answer given instead of an
edit, a question asked without the form — as Markdown, the way it shows the AI's answers (lists, **bold**, `code`,
code blocks and tables; every heading level one heading; links and images as text, never HTML), its short texts (a
request's note, an assumption, a question and its options) as plain text, then the files the run changed on a small
line of their own (a file-diff icon, `billing.dt、tax.dt`: a link comparing the revisions before and after the run);
nothing when no file changed. The AI names elements by identifier (`@{Sales.Order}`, `@{es:Returns/ReturnRequested}`); the page shows each by its own name in the
name display setting (a state or a command without its aggregate, a storming element without its storming; the whole
name in its tooltip), as a link to the element. Whether a run succeeded is
never taken from the reply. A reply that does not fit its shape or limits is shown as far as it can be read (its
summary or question), never failing the run. The limits live in one module (`domain/reply.ts`). An answer chosen in the
card is frozen into the next run as `answerTo` and `answer` (the question and the options as they were shown); another
alternative picked is frozen as `pick` (the run, the assumption and the alternative as they were shown), with a note
asking for it; the agent is given the run it assumed in, and the card shows the pick with ◉.

**Clef, stage 2 of the triage (opt-in).** With `classifier.enabled`, the session server asks Cloudflare
Workers AI's Clef (`@cf/cloudflare/clef-flash`, or `clef`) three questions about each message **addressed to the AI**
(only those): is it a question about the model, a request to change it, or does it need no answer. One answer at or
above `threshold` decides; anything else — none or several, a failure, a timeout — leaves the message to stage 3. Talk
between people is never sent. **The text of each addressed message is sent to Cloudflare** under your account (the token is read from the environment variable named by `apiTokenEnv`, never from
the file); Cloudflare states that it does not use customer content processed by Workers AI to train models
([Workers AI data usage](https://developers.cloudflare.com/workers-ai/platform/data-usage/)). Disabled (the default),
nothing is sent: the triage's record says Clef is not configured, and stage 3 decides.

**Presence** is never stored: each page tells the others where it is (this page, the same view, another view,
offline) and its cursor, at most about 20 times a second. A cursor is drawn only on the same view — the same `.dt`
view with the same layout, or the same storming, level and timeline (Big Picture and Design Level, or two timelines, are
different views). An occurrence is only told apart in a timeline's view.

**Privacy.** Pages show participants by name only: the name picked on the join form (`dev`), or the Access identity's
name, else the part of the e-mail before `@` (`access`). The e-mail is never sent to any page, not even your own, and
never logged; an avatar is shown only from the hosts in `collab.access.avatarHosts`, else initials. The server's log
has no token, cookie, link code or e-mail. A run's prompt carries the requests' text and their authors' names to the
agent.

**What is stored where.** Everything of the session is outside the workspace, in its state directory
(`~/.local/state/domaintrail/<workspace>/` by default; `dt guide config`, Where dt keeps its files): `session.db`
(SQLite: the session, requests, runs, revisions, the event outbox, sign-ins and facilitator links as hashes, the log of
restores), `blobs/` (the revisions' file contents, by SHA-256), and `server.json` (the page's and the agent API's
addresses, no secret, mode 0600, removed when the server stops; for `dt open link`, `dt collab link`, `dt collab
agent-link` and `dt agent`). Nothing is written into the workspace, so there is nothing to ignore in git. The agent
API's credential is never written to disk: the agent in process is handed it in memory, and a standalone `dt agent`
exchanges the one-time code of `dt collab agent-link` (or `dt open agent-link`; single use, 10 minutes, revoked when the
server stops) for it and keeps it in memory. The `.domaintrail/` of an older version is moved there on the first run,
without its credentials: everyone signs in again (`dt guide config`). `dt session prune` removes the state of workspaces that are gone. Drafts are in each
browser; presence only in memory.

**Limitations.** The log of restores is in `session.db` only, not served over HTTP. In the `access` mode, leaving the
session sends the page to Access's logout, but the server cannot see a sign-out made elsewhere: the person's other
pages stay until their token expires. Comparisons are bounded (below). Claude Code is the only agent, and there is
one open session per workspace.

<!-- topic: session-config -->
### Session configuration

The sections `open`, `collab`, `agent` and `classifier` of `domaintrail.jsonc`; every key is optional, and the defaults
are shown. The old sections `session` and `view` are refused when the file is loaded, with where each key went.

```jsonc
{
  // dt open (one person, the Live View with the chat)
  "open": {
    "port": 4321,
    "host": "127.0.0.1"        // a non-loopback address serves the Live View read-only (no chat, no agent)
  },
  // dt collab and dt collab link
  "collab": {
    "port": 4321,              // the page and its API
    "host": "127.0.0.1",       // the dev identity refuses a non-loopback address
    "identity": "dev",         // "dev", "access" or "link" (dt collab --tunnel sets "link")
    // only with "identity": "link" and your own tunnel (not with --tunnel); see docs/session-link.md
    // "link": { "publicUrl": "https://dt.example.com" }, // https, no path: the only host and origin answered
    // only with "identity": "access" (then teamDomain and audience are required); see docs/session-access.md
    "access": {
      "teamDomain": "myteam.cloudflareaccess.com", // your team domain
      "audience": "<the Access application's AUD tag>",
      "publicUrl": "https://session.example.com", // optional; must be https, in allowedHosts and allowedOrigins
      "allowedHosts": ["session.example.com"],    // default: none (loopback names only)
      "allowedOrigins": ["https://session.example.com"], // default: none
      "acceptCookie": false,   // also accept the CF_Authorization cookie when the header is missing
      "avatarHosts": []        // hosts an https avatar may come from; default: none, initials
    },
    "maxParticipants": 50,
    // the emoji ☺+ offers first in the chat (1 to 8, each one emoji, distinct); any other can be typed there
    "quickReactions": ["👍", "👀", "🤔", "🎉", "❤️", "🙏"]
  },
  // the agent (dt agent, or the one dt open and dt collab start in process), in both modes
  "agent": {
    "port": 0,                 // the agent API, on 127.0.0.1 only; 0 = any free port (written to server.json)
    // the runner: the runs that edit the workspace
    "run": {
      // Claude Code permission rules; this is the default
      "allowedTools": ["Read", "Edit", "Write", "Glob", "Grep", "Bash(dt fmt:*)", "Bash(dt check:*)", "Bash(dt guide:*)"],
      "warm": true,            // one Claude Code process across runs (each run a turn); false: one process per run
      "restartAfter": 20,      // runs of one warm process before a fresh one replaces it
      "idleTimeout": 30        // minutes without a run before the warm process ends (its memory freed); 0 = never
      // "review": false,      // no review at a run's end (default: a run that changed stormings is reviewed in one more turn)
      // "model": "sonnet",    // claude --model; default: your Claude Code settings' model
      // "effort": "medium",   // claude --effort (low, medium, high, xhigh, max); default: your settings'
      // the dt the agent runs (and dt fmt / dt check after it); default: the running dt itself.
      // ["node" | "bun" | "deno", "<script>"] or ["<dt executable>"], relative to this file, outside the workspace:
      // "dt": ["node", "../domaintrail/dist/dt.js"],
      // the most characters of diff given to the agent of the runs a run replies to or answers, all together;
      // past it, only their changed files (default 20480)
      // "maxPreviousRunDiff": 20480
      // what the runner also reads outside the workspace, besides agent.read (never writes there);
      // in domaintrail.local.jsonc only (git-ignored): "read": { "paths": ["../tools/notes.md"] }
    },
    // the answerer: read-only answers to questions and change proposals (its tools are Read, Grep and Glob, not configurable)
    "answer": {
      "warm": true,
      "restartAfter": 50,      // answers of one warm process before a fresh one replaces it
      "idleTimeout": 30,
      "timeout": 120           // the most seconds an answer may take
      // "model": "sonnet",    // default: your Claude Code settings' model (never the runner's)
      // "effort": "low"
      // what the answerer also reads outside the workspace, besides agent.read;
      // in domaintrail.local.jsonc only (git-ignored): "read": { "paths": ["~/notes/glossary.md"] }
    },
    // the light model that sorts the messages addressed to the AI (question, change request or neither)
    "triage": {
      "model": "haiku",
      "warm": false            // true: one long-lived process; false: a fresh claude -p per message
    },
    // the extractor of knowledge (the knowledge section, dt guide config), no tools at all, a fresh process per extraction
    "extract": {
      "timeout": 180,          // the most seconds an extraction may take
      "gateModel": "haiku"     // the light model that decides first whether to extract; default: triage.model, else haiku
      // "model": "sonnet",    // default: answer.model, else your Claude Code settings' model
      // "effort": "low"       // default: answer.effort
    },
    // what both roles may read outside the workspace, read-only: directories or files, absolute, ~/… or relative to
    // this file (see dt guide session-agent); in domaintrail.local.jsonc only (git-ignored), never in this file
    // "read": { "paths": ["../specs", "~/notes/glossary.md"] }
  },
  // opt-in, stage 2 of the triage: the messages addressed to the AI classified by Cloudflare Workers AI (their text is sent to Cloudflare)
  "classifier": {
    "enabled": false,
    "provider": "cloudflare-clef",
    "model": "clef-flash",     // or "clef"
    // "accountId": "<your Cloudflare account ID, 32 hex digits>", // required when enabled
    "apiTokenEnv": "CLOUDFLARE_API_TOKEN",       // the NAME of the variable holding a Workers AI token
    "threshold": 0.9           // from this probability one of Clef's answers decides; below it, stage 3
  }
}
```

**Identity modes.** `dev` is for a session on one machine: the first visit gets a join form asking for a name, and an
HttpOnly cookie keeps the sign-in (the collab menu's 退出 signs out). Another cookie, `dt_name`, remembers the name for
a year, so the next join form (of any session on that host) starts with it. The join form and the server's other pages
are in Japanese when the browser prefers Japanese, else in English. `access` puts the session behind Cloudflare Access
and a Cloudflare Tunnel: each request's Access token is verified (signature with the team's keys, issuer, audience,
expiry), the name comes from Access's Identity API, a page's WebSocket closes when its token expires, and only the
configured hosts and origins are answered; `docs/session-access.md` in the repository sets it up and checks it by
hand. `link` puts the session on the internet without an account: `dt collab --tunnel` starts a Cloudflare quick
tunnel (`cloudflared`, a temporary public `https://….trycloudflare.com` address, stopped with the session), the
facilitator shares an invite link (the collab menu's 招待, or `dt collab invite`; 60 minutes, a new one stops the
previous), each person who opens it gives a name and waits, and the facilitator lets them in or not from the page.
Only the public URL's host and origin are answered, every change needs that Origin, the cookies are Secure and
SameSite=Strict, and every sign-in ends with the server; `docs/session-link.md` in the repository tells the security
model and its limits. With your own tunnel, set `link.publicUrl` instead of `--tunnel`. `--port` and `--host` win
over the file.

<!-- topic: session-revisions -->
### Revisions, comparison and restore

A **revision** is every `.dt` and `.dtes` source of the workspace at one moment, with the validation per DSL (`.dt`
errors; `.dtes` errors and warnings; the warnings of `ref`s into the model). One is taken when the session starts,
before and after each run, when the facilitator records the current state (*Record the current state*), and around a
restore; saves while a run is in progress make none. They are numbered in the order taken; the chat words them by the
work (a card's result, the state before it) and keeps their numbers in tooltips, and a run's card reaches the two
around it (its ⋯ → 変更を見る).

- **Changes**: a card (⋯ → 変更を見る, or 変更を見る on its line) lists the model's elements its revisions differ by —
  `.dt` elements, states and commands by their IDs, storming elements by their storming and local IDs — as added,
  changed or removed. Under it, folded, the source diff: the files added, removed or changed, `.dt` and `.dtes`
  together, each with a line diff, and both validations side by side when either has an error or a warning. When a side
  does not parse, the model is not compared and the source diff is open. The work is bounded: a file over
  1 MiB, or of more than 10,000 lines or 1,000 edits, gets no diff; lines are cut at 1,000 characters; a comparison
  stops its diffs after 512 KiB (and a file's after 2,000 lines), and the files after that get none.
- **Restore** (the collab menu's 以前の状態に復元): the facilitator writes a past revision back: every source becomes
  that revision's, on everyone's page at once, later work's changes included — to take back one piece of work, revert it
  from its card instead. The current state is kept first as a *before a restore* revision, so a restore can itself be taken back by
  restoring that one. A restore is refused, and nothing is written, when:
  - a run is in progress (a revert the server is trying too): wait for it, or stop it from the restore dialog, then
    restore again (files the agent changed before it stopped count as external changes, below);
  - the workspace changed since the last revision (an edit by hand, a `git checkout`): the dialog lists the files and
    offers *Record the current state, then restore*, which keeps the current state as a revision first;
  - a source is a symbolic link or outside the root.

  If writing fails halfway, nothing is recorded as restored and the page says that manual recovery is needed: check
  the files, then restore the *before a restore* revision it names (through *Record the current state, then restore*,
  since the workspace now differs from the last revision).

**People's edits of the stickies** ([ADR 0033](adr/0033-people-edit-stickies.md)). Anyone in the session can change a
sticky's label and name, put a hotspot on any sticky and write a hotspot's resolution on the canvas; dt writes it into
the `.dtes` at once, without an AI run, changing only the label string, or for a new name the declaration's name and
every reference to it in the storming (relations — `by`, `reads`, `handledBy`, `emits`, `on`, `issues`, `from` —, timelines and groups, an exception's `then`, a stage's `after`) —
the rest of the file stays as it was (no `dt fmt`). An edit is refused, with nothing written, when the sticky is no
longer as the page showed it, when the name is not an ID of `.dtes` or is taken in the storming, or when the file would
not parse. Each edit is a unit of work with its revisions before and after: it shows in AI の作業 as 「◯◯が編集しました」
with old → new, and the facilitator reverts it as any work. Edits are allowed while the AI works, even on what it is
changing: when its run ends, an edit its result dropped (the old label or name left in the file) is written again, and
a label the run changed to something else is kept as the run's, with both wordings offered to people in AI の作業. The
next run is told what people edited, old → new, and to keep their wording.

<!-- topic: session-agent -->
### The agent and its security

The agent (`dt agent`, or in process) runs `claude` from the `PATH` in the workspace's root, for each run, as
`claude --print --output-format stream-json --no-session-persistence --strict-mcp-config --setting-sources ""
--permission-mode dontAsk --tools … --disallowedTools … --allowedTools …`, with the rules of `agent.run.allowedTools`
only (any other tool is refused without asking, and no MCP server is loaded). The prompt tells it to read the related files, edit only
the `.dt` and `.dtes` sources, keep a storming exploratory, and change no `.dt` when the requests are only about
stormings, and lets it answer instead (status `answered`) a request that turns out to be a question. It also gives the
ways of working of the languages the requests are about, as `dt guide storming-practice` and `dt guide
modeling-practice` print them (both for a request about the whole workspace), with the syntax by example of `dt guide
dtes-quick` after the storming's and of `dt guide dsl-quick` after the modeling's; the answerer's prompts give them too
(its interviews without the syntax). Its rules say to write a storming's relations in Event Storming's grammar and to
mark a relation nobody knows with a hotspot on the element, never to fill it by guessing.
Then `dt fmt` and `dt check` run when the run changed files (else both are skipped), and the server records the
result.

- **The agent's `dt`.** The agent may run `dt fmt`, `dt check` and `dt guide` (the default `allowedTools`), whatever
  is installed: for each run the subscriber puts a `dt` first on the agent's `PATH`, in a private temporary directory
  (0700) outside the workspace. It runs `agent.run.dt` — `["node" | "bun" | "deno", "<script>"]` or
  `["<dt executable>"]`, e.g. a clone of DomainTrail next to the workspace while developing it — or, unset, the very
  `dt` running the subscriber. That command is read once when the subscriber starts (never again from the config file,
  which is in the workspace), pinned to absolute real paths (the runtime found on the `PATH`), refused when the script
  or executable is inside the workspace (symbolic links followed), and fingerprinted: a run does not start once either
  file changed. The agent's `dt` takes `fmt` or `check` and then `.dt` / `.dtes` files of the workspace only, or
  `guide` alone, with one topic or rule name, or with `--all` (it only prints); any other option or argument is
  refused with a message to the agent, and `-r <workspace>` is always added by the shim. Both the agent's `dt` and the
  `dt fmt` / `dt check` after the agent run with a private working directory, never the workspace.

- **Request text is untrusted.** Any participant writes it, and the agent reads it: the prompt puts the requests (and,
  for replies and answers, the earlier run's messages, reply and diff) in a delimited block of JSON marked as data, but admit only people you trust, and keep `allowedTools` narrow (never a
  plain `Bash`).
- **What the agents can read: the workspace, minus what git ignores.** Both roles may read any file inside the
  workspace's root — the model, READMEs, notes, code — and nothing else: no path outside the root (your home, `..`,
  absolute paths) unless `agent.read.paths` names it (below), never the sessions' state (outside the workspace) nor an older version's `.domaintrail/` nor `.git/`, and no file `.gitignore` ignores (`.env`,
  build outputs, `node_modules`). **Keeping secrets out of the repository is your responsibility**: a secret committed
  or merely not ignored can be read by the agents and quoted in the chat to every participant. `claude` is started
  without any settings file (`--setting-sources ""`): neither the workspace's `.claude/` (the agent could write it) nor
  your `~/.claude/settings.json` (its allow rules could let it read anywhere) is loaded; only its `model` and
  `effortLevel` are taken as the agents' when they have none of their own. Your hooks and `apiKeyHelper` do not run
  for the agents (sign in to Claude Code, or set `ANTHROPIC_API_KEY`). The answerer reads a private copy of the
  readable files (refreshed before each job, outside the workspace); the runner, which edits the workspace, has deny
  rules for `.domaintrail/`, `.git/` and the ignored files and directories present when its run starts. "Ignored" is
  git's own answer (your global excludes file and `.git/info/exclude` included). A nested repository or a submodule
  is left out as a whole: the answerer never sees its files and the runner is denied its directory. More than 500
  ignored entries and nested repositories make a run fail (`ReadScopeTooLarge`, shown on the page): ignore whole
  directories (e.g. `dist/` rather than its files) or move nested repositories out. As defense in depth, the server
  refuses an answer, a proposal or a run's reply that contains the agent API's credential.
- **Reading outside the workspace: `agent.read.paths`.** You may let the AI read directories or files outside the
  workspace, read-only: `agent.read.paths` for both roles, `agent.answer.read.paths` and `agent.run.read.paths` added
  for one (absolute, `~/…`, or relative to the config file). They are yours to choose: honoured only from
  `domaintrail.local.jsonc` when git ignores it (or outside any repository), an error in the project's file, and asked
  about when they change (see the approval in `dt guide config`). A path inside the workspace, one holding it, one in a
  `.git` or `.domaintrail` directory, `/`, your home directory, and a path that is or holds `~/.ssh`, `~/.gnupg`,
  `~/.aws`, `~/.azure`, `~/.config`, `~/.kube`, `~/.docker`, `~/.netrc`, `~/Library`, `/etc`, `/private/etc`, `/var`
  or `/private/var` (or is inside one of them, but `~/Library`, `/var` and `/private/var`), or is inside or holds dt's
  state or cache directory (`~/.local/state/domaintrail`, `~/.cache/domaintrail` or where `DOMAINTRAIL_STATE_DIR`,
  `XDG_STATE_HOME` and `XDG_CACHE_HOME` put them: every workspace's session) is a config error naming its key. Each path is taken by its real path (symbolic links followed, the file system's case) when the agent starts,
  and one that is missing is skipped (its log says so); before each answer and each run it must still be the same
  directory or file (else that turn or run fails: restart the agent). In each, the workspace's rules apply: in a git
  work tree the files git does not ignore there, elsewhere every file; never `.git` nor `.domaintrail` at any depth; a
  nested repository inside it denied as a whole (the path itself may be one). The answerer reads private copies of
  them, as of the workspace (200 MiB at most, all together; copies an agent that was killed left behind are removed
  when the next starts); the Claude Code runner reads them in place (`--add-dir` for a directory, a `Read(//…)` rule for a file)
  and may never edit, write or remove anything there (`Edit(//…)` deny rules, which win over every allow rule); what
  git ignores there, the nested repositories and the symbolic links are denied to it as a whole, counted with the
  workspace's against the 500 entries; a name no permission rule can express (a line break in it) makes the run fail
  rather than go without its rule. With Codex, both roles read private copies refreshed before each turn (200 MiB
  total per role); its Hook allows reads of those copies and edits only in the workspace. `dt open`, `dt collab` and
  `dt agent` print what each role reads beyond the workspace when they start (`AI answers read outside the workspace: …`,
  `AI runs read (never write) outside the workspace: …`). **In a collab session, any participant can make the AI quote these files in the chat**: name only
  what every participant may read.
- **The configuration files are never written by the agents.** Deny rules keep them from editing
  `domaintrail.jsonc`, `domaintrail.json`, `domaintrail.local.jsonc` and `domaintrail.local.json` at any depth and in any
  case, and a `-c` file and its local override by every path they may be reached by; a configuration-like file
  created or changed beside a `-c` file outside the workspace fails the run as a change outside the DSL does.
- **A change outside the DSL stops the subscriber.** The workspace is scanned before and after the agent; if any file
  other than a `.dt` or `.dtes` source was added, changed or removed (`.claude/` included, and files that `.gitignore`
  ignores), the run fails (`AgentError`) and the subscriber claims no further run. Its log names the files (`not
  claiming further runs: review … then restart the subscriber`). Review them and undo what you do not want, then start
  `dt agent` (or `dt open` / `dt collab`) again and queue the requests in a new run. A scan that fails stops it the same
  way.
- **The agent API** listens on 127.0.0.1 only, on its own port, with a bearer token held in memory only (paired for
  with a one-time code by a standalone `dt agent`); it refuses a request with an `Origin` or a `Host` other than loopback, and is never reachable through the page's port.
- **Two roles, two entry points.** The runner follows `GET /agent/events` and claims runs; the answerer follows `GET
  /agent/answers/events`, where the server hands each job (stage 3 of a triage, an answer, a proposal) to one connected
  answerer with none in hand — no claim, no lease, never waiting for the runs — and takes its result at `POST
  /agent/answers/:job`; a job not answered within its timeout (120 s) is withdrawn (a triage's stage 3 is then a
  question; an answer or a proposal is handed out again, twice at most), and the jobs of an answerer that disconnects go
  to another or wait. The answerer's Claude Code has the reading tools only (`--tools Read,Grep,Glob`; stage 3: none),
  whatever the message says; it is warm (one process across answers) by default, stage 3 a fresh `claude -p` per
  message. Every prompt carries the session so far (the chat, the AI's turns and what is open), whole for a fresh
  process and only what was added since for a warm one. The page's state and `agent.presence` say how many of each role
  are connected and how much work waits for one.
- **One run at a time.** Each run is claimed with a lease kept alive by heartbeats. If the subscriber dies, the run's
  lease expires and a running run fails (`LeaseExpired`) rather than run twice; a run only claimed goes back to the
  queue. Ctrl+C fails the running run as `Interrupted`.
- **What the agent is doing** reaches the pages as it goes: the subscriber runs `claude` with `--output-format
  stream-json --verbose` and maps its tool calls onto four phases (reading, editing, checking, finishing) with the file
  or the `dt` command; a path outside the workspace is never sent. Nothing of the agent's output itself reaches the
  pages, and the activity is not stored.
