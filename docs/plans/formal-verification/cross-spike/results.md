# Cross-aggregate CancelOrPay spike results

The unenforced model reaches both forbidden commit orders for both order IDs. Atomic enforcement excludes both
orders and still reaches the eligible attempts that it refuses. Split enforcement refuses the same serial attempts
but permits both commit orders when the reads overlap. All three variants admit duplicate invoice references.

## Setup and reproduction

The capture ran on 2026-12-26 on Apple Silicon (Darwin 27.3.0 arm64, eight cores) with Temurin 27.0.1.1+4 and
TLC2 `2026.11.26.020825` (revision `1138302`). The independent enumeration ran on Python 3.9.6.

| Tool artifact | SHA-256 |
|---|---|
| TLC 1.8.0 pre-release `tla2tools.jar` | `67f9575c3b9ef7a0787b1bded34812862ffe79d711298e5a75b1a77720b19928` |
| Temurin `bin/java` launcher | `ada1336af63b5fdd1f71d6257cc3cd197e77d40b66722c213c8e97b7cc23701f` |

This is the pre-release jar used by the single-aggregate spike. The final TLC 1.8.0 release is a different jar.
Repeat the matrix with the final release before pinning a version.

Run `./docs/plans/formal-verification/cross-spike/run-checks.sh` from the repository root with
`DT_FV_JAVA_HOME` and `DT_FV_TLC180` set to the installed JDK and jar. The runner uses the three variant
configs in this directory as bases and writes the effective configs, logs, JSON traces, exit codes and metadirs
under `XDG_CACHE_HOME` (or the temporary directory if the cache is unset). It runs one TLC process at a time with
two workers and a 2 GiB heap. It checks the expected finding or completion message as well as the exit code.
Successful graph runs exhaust the queue. Stops at the first violation can have different partial counts or
equivalent traces on a re-run with two workers.

## Model and simplifications

The profile starts with two absent `Sales.Order` slots (`o1`, `o2`) and two absent `Billing.Invoice` slots
(`i1`, `i2`). The names stand for distinct UUIDs within each type. There is no delete, ID reuse or history of
aggregate versions. The join uses the stored `Invoice.order` reference. For an order with no matching invoice,
the optional participant cannot be Paid. If two invoices match, the rule considers both and the independent
`unique` check reports the cardinality breach. Both properties are checked as invariants.
[Billing rules and binding](../../../../examples/shop/billing/context.dt#L13),
[Invoice reference](../../../../examples/shop/billing/invoice.dt#L6),
[ADR 0048](../../../adr/0048-correlation-and-cross-aggregate-rules.md)

| Source | Finite representation |
|---|---|
| [Order fields and invariants](../../../../examples/shop/sales/order.dt#L13-L24), [place](../../../../examples/shop/sales/order.dt#L26-L29) | Keep slot identity and lifecycle. `place` stores an empty list abstractly and uses one fixed customer `c1`. Customer data, existence checks and behavior are outside the model. Notes are always absent and `changeNote` is omitted. |
| [OrderItem](../../../../examples/shop/sales/order.dt#L78-L83), [Quantity and Sku](../../../../examples/shop/sales/order.dt#L7-L10), [addItem](../../../../examples/shop/sales/order.dt#L44-L50) | Keep the distinction between an empty Draft and a Draft with one item. The fixed item has ID `item1`, SKU `ABC-0001`, quantity `1` and unit price JPY 100. The initial append passes the declared SKU and currency guards. A second call with this same SKU fails. Valid additional SKUs, larger lists and other item values are outside the profile. The three item invariants hold on this fixture. |
| [confirm](../../../../examples/shop/sales/order.dt#L33-L36), [confirm guard and effects](../../../../examples/shop/sales/order.dt#L52-L57) | Require a nonempty Draft. Use one timestamp `t = 2026-01-01T00:00:00Z`. Store neither the timestamp nor the item data after confirmation, and construct the `OrderConfirmed.orderId` role from the order being committed. |
| [cancel](../../../../examples/shop/sales/order.dt#L59-L67), [CancelReason](../../../../examples/shop/sales/order.dt#L5), [Cancelled invariant](../../../../examples/shop/sales/order.dt#L38-L42) | Retain both Draft and Confirmed sources. Use `Requested`, which satisfies the note guard with an absent note. The `Other` path and note-dependent branches are outside the profile. The fixed reason is implicit and the `OrderCancelled.orderId` role is the committed order's ID. The contents of the former item list are no longer distinguished after cancellation. |
| [Invoice fields and commands](../../../../examples/shop/billing/invoice.dt#L2-L24), [Money](../../../../examples/shop/common/context.dt#L8-L18) | Keep invoice lifecycle and `order` and encode creation by slot. Fix `billedAmount` to JPY 100 and `paidAt` to `t`, leaving both implicit in state. `issue` takes any in-scope `OrderId`, even before that order is placed, since the command has no declared existence or state guard for the reference. `pay` and `void` have the declared Open source. |
| [Policies](../../../../examples/shop/billing/context.dt#L8-L11), [event roles](../../../../examples/shop/sales/order.dt#L89-L97) | Keep the triggering event's order ID and represent each policy event by one pending delivery per order. Delivery is separate from the emitter transition. Store no event payload beyond the join key and no event history or persistence metadata. `OrderPlaced`, `RefundRequested`, `NoteChanged` and `InvoicePaid` have no modeled delivery. |
| Local outcomes and wider shop | Ordinary ineligible direct calls have no modeled outcome edge. Domain error payloads, unobserved event fields, refund processing, other aggregates and other application workflows are omitted. Command effects irrelevant to lifecycle, correlation or these deliveries are represented by the fixture. |

The three modes share the declared command transitions and delivery model.

- **None** uses only the modeled local guards and slot creation preconditions. The state `never` is checked outside
  `Next`. There is no assumption or state constraint implementing it.
- **Atomic** refuses a locally eligible `cancel` when any matching invoice is Paid and refuses a locally eligible
  `pay` when its order is Cancelled. Each read and its successful commit are one step.
- **Split** reads the same predicates and records an approval per command target. At most one attempt of each
  relevant command per target can be pending. The later commit checks local lifecycle eligibility, with no fresh
  read of the other aggregate. A pending `pay` loses its local eligibility if `void` wins. Other commands are
  single-step. This models a specific stale-read implementation, including its simplified local validity check.
  The shop application re-reads under a family write lock and uses repository versions, so these races are
  evidence about the hypothetical split implementation. [Shop commit boundary](../../../../examples/shop/src/app/use-cases.ts#L99-L120)

Repeated `issue` can allocate a new invoice ID for the same order in every mode. A used invoice ID cannot create
another record. The mode switch controls enforcement of the state `never`. The `unique` invariant checks all
three graphs independently.

### Delivery assumptions

`Order.confirm` queues `BillConfirmedOrder` and `Order.cancel` queues `VoidCancelledInvoice` in the same transition
as their commits. There is at most one occurrence of each event per order because neither command can succeed
twice. Any pending delivery can be selected independently of any other action. This permits delay and reordering
within and across keys. The model has no spontaneous message loss, delivery guarantee or redelivery. A finite
prefix may leave any message pending. An attempted delivery consumes the event even when it fails.

`BillConfirmedOrder` routes by the emitted order ID and chooses an in-scope invoice ID, with JPY 100 as its
application-provided amount. An already used invoice ID rejects the delivery. The modeled handler can build the
input from the event and fixed fixture after cancellation. The actual shop handler requires a live Confirmed
order when it constructs the input. A delayed issue after cancellation in this spike therefore describes the
modeled handler and declared route. [Shop policy handler](../../../../examples/shop/src/app/policies.ts#L24-L42)

`VoidCancelledInvoice` resolves the stored reference at delivery time. Zero matches consume the delivery without
a command. Multiple matches consume it as a routing rejection. With one matching invoice it attempts
`Invoice.void()`. Open succeeds. Paid or Voided rejects on the command's source state and leaves the invoice
unchanged. Resolution, command invocation and consumption of one delivery are a single step. The two policies
specify the route. The composition supplies these scheduling, failure and input-construction assumptions.
[Policy declarations](../../../../examples/shop/billing/context.dt#L8-L11),
[Invoice.void](../../../../examples/shop/billing/invoice.dt#L19)

## Measured runs

Counts are generated / distinct / left on queue. Wall seconds are the `real` values from `/usr/bin/time -p`.
Exit 12 on a negated reachability goal is a successful witness only after reading the trace and confirming the goal.
Graph runs have both observers disabled. The order-specific checks record the last committing command and its
order ID. Each order and direction has its own invariant and run. Other witness configs observe selected actions
with a progress variable. Neither observer controls which domain transition can run.

| Run | TLC state counts | Wall s | Exit |
|---|---:|---:|---:|
| `none-graph` | 19921 / 3952 / 0 | 0.57 | 0 |
| `atomic-safety` | 16189 / 3048 / 0 | 0.57 | 0 |
| `split-graph` | 112991 / 19785 / 0 | 0.69 | 0 |
| `none-cancel-after-pay-O1` | 357 / 239 / 181 | 0.42 | 12 |
| `none-pay-after-cancel-O1` | 376 / 247 / 185 | 0.41 | 12 |
| `split-cancel-after-pay-O1` | 4098 / 1606 / 959 | 0.46 | 12 |
| `split-pay-after-cancel-O1` | 3951 / 1570 / 949 | 0.45 | 12 |
| `none-cancel-after-pay-O2` | 614 / 374 / 275 | 0.41 | 12 |
| `none-pay-after-cancel-O2` | 540 / 325 / 236 | 0.41 | 12 |
| `split-cancel-after-pay-O2` | 5404 / 2086 / 1233 | 0.46 | 12 |
| `split-pay-after-cancel-O2` | 4955 / 1879 / 1081 | 0.47 | 12 |
| `None-unique` | 42 / 35 / 26 | 0.37 | 12 |
| `None-coverage` | 12745 / 3766 / 1437 | 0.61 | 12 |
| `Atomic-unique` | 42 / 35 / 26 | 0.38 | 12 |
| `Atomic-coverage` | 11711 / 3220 / 1146 | 0.57 | 12 |
| `Split-unique` | 42 / 36 / 27 | 0.38 | 12 |
| `Split-coverage` | 73998 / 17907 / 5921 | 0.97 | 12 |
| `Atomic-refuse-cancel-O1` | 514 / 238 / 153 | 0.86 | 12 |
| `Atomic-refuse-pay-O1` | 454 / 223 / 150 | 0.42 | 12 |
| `Atomic-refuse-cancel-O2` | 575 / 273 / 180 | 0.42 | 12 |
| `Atomic-refuse-pay-O2` | 782 / 355 / 229 | 0.41 | 12 |
| `Split-refuse-cancel-O1` | 1344 / 572 / 365 | 0.42 | 12 |
| `Split-refuse-pay-O1` | 1939 / 808 / 512 | 0.44 | 12 |
| `Split-refuse-cancel-O2` | 1927 / 804 / 509 | 0.43 | 12 |
| `Split-refuse-pay-O2` | 2255 / 924 / 582 | 0.45 | 12 |
| `none-paid-void` | 1823 / 702 / 397 | 0.42 | 12 |
| `atomic-paid-void` | 16189 / 3048 / 0 | 0.53 | 0 |
| `split-paid-void` | 9248 / 2903 / 1426 | 0.52 | 12 |

The 28 TLC runs took **13.92 s** in total (sum of recorded wall seconds). The independent
[Python enumeration](enumerate.py) traverses all successors of the same unenforced initial state, with identical
IDs, queues, lifecycle and delivery outcomes. It reached **3,952** distinct states, matching TLC's `none-graph`
count of **3,952**. TLC measured the atomic and split graph counts. The separate witness checks establish the
reachability goals.

## JSON traces in model terms

Each line below starts from the empty profile (state 1). The table gives the ordered transitions after that state.
The command names use the following DSL declarations and arguments. An `o` or `i` in the command signature
identifies the target instance, and the trace supplies its value. Fixed arguments come from the fixture above.
The JSON supplies the variable IDs from action context or state changes. Several steps are labeled `Next` in
the JSON. They are decoded from the lifecycle deltas, approval deltas and the particular refusal witness.

| Trace step | Model declaration and inputs |
|---|---|
| `place(o)` | [Sales.Order.place](../../../../examples/shop/sales/order.dt#L26-L29), `id=o, customer=c1` |
| `addItem(o)` | [Sales.Order.addItem](../../../../examples/shop/sales/order.dt#L44-L50) on `o`, `item={id: item1, sku: ABC-0001, quantity: 1, unitPrice: JPY 100}` |
| `confirm(o)` | [Sales.Order.confirm](../../../../examples/shop/sales/order.dt#L52-L57) on `o`, `at=t`. Emits [Sales.OrderConfirmed](../../../../examples/shop/sales/order.dt#L89-L92) with `orderId=o, confirmedAt=t`. |
| `issue(i,o)` | [Billing.Invoice.issue](../../../../examples/shop/billing/invoice.dt#L15-L17), `id=i, order=o, billedAmount=JPY 100` |
| `pay(i)` | [Billing.Invoice.pay](../../../../examples/shop/billing/invoice.dt#L21-L24) on `i`, `paidAt=t` |
| `cancel(o)` | [Sales.Order.cancel](../../../../examples/shop/sales/order.dt#L59-L67) on `o`, `reason=Requested`. Emits [Sales.OrderCancelled](../../../../examples/shop/sales/order.dt#L94-L97) with `orderId=o, reason=Requested`. |
| `BillConfirmedOrder(o) / issue(i,o)` | [Billing.BillConfirmedOrder](../../../../examples/shop/billing/context.dt#L9) receives `OrderConfirmed(orderId=o, confirmedAt=t)` and invokes `issue` with the inputs above |
| `VoidCancelledInvoice(o) / void(i)` | [Billing.VoidCancelledInvoice](../../../../examples/shop/billing/context.dt#L11) receives `OrderCancelled(orderId=o, reason=Requested)` and invokes [Billing.Invoice.void()](../../../../examples/shop/billing/invoice.dt#L19) on `i`, with no arguments |
| `read cancel(o)`, `read pay(i)` | Prepare the indicated command with the same target and arguments and read the correlated state for [Billing.CancelOrPay](../../../../examples/shop/billing/context.dt#L13-L16). `cancel` or `pay` later in the same trace is its commit. |
| `refuse cancel(o)`, `refuse pay(i)` | An attempt with the same target and arguments fails [Billing.CancelOrPay](../../../../examples/shop/billing/context.dt#L13-L16) while locally eligible. A refusal changes no domain record. |
| `VoidCancelledInvoice(o) / reject void(i)` | The indicated delivery invokes `Invoice.void()` on `i`, but the [Open source state](../../../../examples/shop/billing/invoice.dt#L19) excludes Paid. |

### Rule and uniqueness violations

The bare `issue` in these traces is a direct factory call. It needs neither a confirmation nor an event, and
`Order.cancel` accepts a Draft order. The preparation therefore consists of placing the order and issuing the
invoice. In each rule violation, the cancelled order is the one named by the paid invoice's `order` field.

| Run | JSON trace rendered as commands and observations |
|---|---|
| `none-cancel-after-pay-O1` | `place(o1) → issue(i1,o1) → pay(i1) → cancel(o1)` |
| `none-pay-after-cancel-O1` | `place(o1) → issue(i1,o1) → cancel(o1) → pay(i1)` |
| `none-cancel-after-pay-O2` | `place(o2) → issue(i1,o2) → pay(i1) → cancel(o2)` |
| `none-pay-after-cancel-O2` | `place(o2) → issue(i1,o2) → cancel(o2) → pay(i1)` |
| `split-cancel-after-pay-O1` | `place(o1) → issue(i1,o1) → read cancel(o1) → read pay(i1) → pay(i1) → cancel(o1)` |
| `split-pay-after-cancel-O1` | `place(o1) → issue(i1,o1) → read cancel(o1) → read pay(i1) → cancel(o1) → pay(i1)` |
| `split-cancel-after-pay-O2` | `place(o2) → issue(i1,o2) → read pay(i1) → read cancel(o2) → pay(i1) → cancel(o2)` |
| `split-pay-after-cancel-O2` | `place(o2) → issue(i1,o2) → read cancel(o2) → read pay(i1) → cancel(o2) → pay(i1)` |
| `None-unique`, `Atomic-unique`, `Split-unique` | `issue(i1,o1) → issue(i2,o1)`. Both existing invoices store the same present key, violating [Invoice.order unique](../../../../examples/shop/billing/invoice.dt#L6), even though order `o1` is still absent. |

In the split traces, both decisions read a Draft order and an Open invoice before either commit. The first
commit changes the peer aggregate that the second decision had read. The second still has an eligible local
state, so it commits using the stale approval.

### Reachability and unrelated-order control

| Run | JSON witness |
|---|---|
| `None-coverage`, `Atomic-coverage` | `place(o1) → addItem(o1) → confirm(o1) → place(o2) → issue(i2,o2) → pay(i2) → cancel(o1) → BillConfirmedOrder(o1) / issue(i1,o1) → VoidCancelledInvoice(o1) / void(i1)` |
| `Split-coverage` | `place(o1) → addItem(o1) → confirm(o1) → place(o2) → issue(i2,o2) → read cancel(o1) → read pay(i2) → pay(i2) → cancel(o1) → BillConfirmedOrder(o1) / issue(i1,o1) → VoidCancelledInvoice(o1) / void(i1)` |
| `Atomic-refuse-cancel-O1` | `place(o1) → issue(i1,o1) → pay(i1) → refuse cancel(o1)` |
| `Atomic-refuse-pay-O1` | `place(o1) → issue(i1,o1) → cancel(o1) → refuse pay(i1)` |
| `Atomic-refuse-cancel-O2` | `place(o2) → issue(i1,o2) → pay(i1) → refuse cancel(o2)` |
| `Atomic-refuse-pay-O2` | `place(o2) → issue(i1,o2) → cancel(o2) → refuse pay(i1)` |
| `Split-refuse-cancel-O1` | `place(o1) → issue(i1,o1) → read pay(i1) → pay(i1) → refuse cancel(o1)` |
| `Split-refuse-pay-O1` | `place(o1) → issue(i1,o1) → read cancel(o1) → cancel(o1) → refuse pay(i1)` |
| `Split-refuse-cancel-O2` | `place(o2) → issue(i1,o2) → read pay(i1) → pay(i1) → refuse cancel(o2)` |
| `Split-refuse-pay-O2` | `place(o2) → issue(i1,o2) → read cancel(o2) → cancel(o2) → refuse pay(i1)` |
| `none-paid-void` | `place(o1) → issue(i1,o1) → cancel(o1) → pay(i1) → VoidCancelledInvoice(o1) / reject void(i1)` |
| `split-paid-void` | `place(o1) → issue(i1,o1) → read cancel(o1) → read pay(i1) → cancel(o1) → pay(i1) → VoidCancelledInvoice(o1) / reject void(i1)` |

The three coverage traces witness every command, both policies and both stored joins. They reach a Cancelled
`o1` and a Paid `i2` for the distinct existing order `o2`. This passes the same-key rule even while the
bill delivery for `o1` is pending. The bill event waits from confirmation until after cancellation. The void
event waits through invoice issuance and successfully voids the invoice joined to `o1`.

In None, each eligible second attempt commits in the rule-violation traces. In Atomic and Split, the serial
refusal traces reach both orders with a binding and show the eligible second command being refused. Refusal
of the serial attempts is compatible with Split's race. `atomic-safety` is an exhaustive, witnessed pass for
`CancelOrPay` in the finite atomic profile. The passing negated reachability check `atomic-paid-void` has no
positive witness and is vacuous as evidence for exercising that rejection path. The path requires the very
same-key combination the atomic invariant excludes. The two actual paid-void traces end with the event
consumed and the correlated invoice still Paid.

## Estimated growth and reductions

The counts above are measurements for fixed data. As an estimate, restoring only the declared quantity range
`1..999` gives `999² = 998,001` possible assignments to a single fixed snapshot with one item in each of two
orders. With two items per order it gives `999⁴ = 996,005,996,001` assignments to a fixed four-item snapshot.
These estimates count data variations of selected snapshots. The measured graph counts and runtimes above use
the fixed fixture.

The SKU pattern permits `26³ × 10⁴ = 175,760,000` values. Distinctness bounds an order by that vocabulary
when the invariant holds, but `OrderItem[0..*]` gives no small list bound. UUID identities, the two declared
currencies, nonnegative Decimal amounts with no declared upper bound, timestamps, optional notes and larger
delivery and in-flight bounds add further dimensions. [Quantity and SKU](../../../../examples/shop/sales/order.dt#L7-L10),
[Order items and note](../../../../examples/shop/sales/order.dt#L13-L24),
[Currency and Amount](../../../../examples/shop/common/context.dt#L8-L18)

A generator would need rule- and guard-directed data projection (here, preserve empty versus nonempty and the
note condition if both cancellation reasons are in scope), finite representatives for input values and equality,
explicit ID and collection bounds, and occurrence and in-flight bounds for event delivery. It must preserve
distinct roots, possible duplicate references and the interleaving of separate commits. Any symmetry reduction
would need to preserve or recover the identities in per-key witnesses, and any abstract result must expose its
scope and assumptions.

## Assessment and recommendation

`dt check` on the shop reported four answered decisions, zero open decisions and no M049. The generated
decision metadata already identifies the binding and the relevant refusals in both serial orders and describes
positive controls and overlap observations. Those decisions express the declared intent. M049 already diagnoses
a proven static policy delivery conflict, including a witness without the rules when a viable delivery path is
blocked by enforcement. Here there is a successful void delivery in every variant. A particular delayed
delivery can still hit the local Open guard after a stale or unprotected commit. The spike supplies the concrete
read/commit interleaving, the queue state and the observed rejection. It shows how a same-key refusal in a serial
schedule can coexist with a race in an overlapping schedule. It also exposes repeated issuance independently of
command-order decisions. The shop scenario suite passed 23 tests, including both overlap orders against the
application and an expected post-drain `CommandUnavailable` refusal after successful voiding.
[ADR 0048](../../../adr/0048-correlation-and-cross-aggregate-rules.md#consequences),
[ADR 0049](../../../adr/0049-rule-decisions-and-verification.md#decision),
[M049 implementation](../../../../contexts/modeling/src/domain/rules/reaction-conflicts.ts#L662-L686)

| Stop criterion | Assessment and evidence |
|---|---|
| Every placement yields only an always-violated or always-satisfied result with nothing learned | Not triggered. None exposes the missing enforcement expected from the declarations, and Atomic's invariant follows from the supplied boundary. Split reaches each serial refusal and also permits two approvals that enable both forbidden commit orders. Delay can turn the resulting bad state into a rejected void delivery. |
| A known violation is missed or an unreachable case is called verified | Not triggered in this profile. Four separate None checks recover both known violations for both order IDs, with the same four also reachable in Split. Every variant has a command and binding control. Both directions of atomic refusal are witnessed for both keys. The absent atomic paid-void witness is explicitly vacuous. |
| TLC runs miss the five-minute total target | Not triggered. The 28 measured runs took 13.92 s, including all witness searches. The estimate above makes a full declared-data expansion unsuitable as a default. |
| A counterexample cannot be explained with model names alone | Not triggered for this capture. Every JSON trace is mapped to source commands, arguments, IDs, policies and properties. Several JSON actions are named `Next`. Automated attribution will need metadata for read, commit and refusal steps as well as source field and argument provenance. |

**Reduce the scope of further investigation.** Focus composed verification on cases where the application supplies a
distinct execution boundary or delivery model that can contribute information, with explicit finite scope,
per-order controls and trace provenance. An automatic run from the state rule alone mostly restates the
declared obligation. Inserting the derived atomic guard mostly confirms that construction. The split race
and rejected delivery justify targeted verification of application assumptions.
