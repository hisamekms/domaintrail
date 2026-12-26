--------------------------- MODULE CancelOrPay ---------------------------
EXTENDS Naturals, Sequences, FiniteSets

CONSTANTS Mode, TrackDirection, WitnessPlan
VARIABLES orders, invoices, billQueue, voidQueue, cancelApproved, payApproved,
          last, progress

OrderIds == {"o1", "o2"}
InvoiceIds == {"i1", "i2"}
Missing == ""
OrderStates == {"Absent", "Draft", "DraftWithItem", "Confirmed", "Cancelled"}
InvoiceStates == {"Absent", "Open", "Paid", "Voided"}

Init ==
    /\ orders = [o \in OrderIds |-> "Absent"]
    /\ invoices = [i \in InvoiceIds |-> [state |-> "Absent", order |-> Missing]]
    /\ billQueue = {} /\ voidQueue = {}
    /\ cancelApproved = {} /\ payApproved = {}
    /\ last = <<Missing, Missing>>
    /\ progress = 0

\* Trace observers. Neither one participates in application decisions.
Step(action, o, i) == <<action, o, i>>
Observe(action, o, i) ==
    /\ last' = IF TrackDirection /\ action \in {"Cancel", "Pay"}
               THEN <<action, o>> ELSE <<Missing, Missing>>
    /\ progress' = IF progress < Len(WitnessPlan)
                   THEN IF Step(action, o, i) = WitnessPlan[progress + 1]
                        THEN progress + 1 ELSE progress
                   ELSE progress

\* Sales.Order commands and event emission (sales/order.dt).
Place(o) ==
    /\ orders[o] = "Absent"
    /\ orders' = [orders EXCEPT ![o] = "Draft"]
    /\ UNCHANGED <<invoices, billQueue, voidQueue, cancelApproved, payApproved>>
    /\ Observe("Place", o, Missing)

AddItem(o) ==
    /\ orders[o] = "Draft"
    /\ orders' = [orders EXCEPT ![o] = "DraftWithItem"]
    /\ UNCHANGED <<invoices, billQueue, voidQueue, cancelApproved, payApproved>>
    /\ Observe("AddItem", o, Missing)

Confirm(o) ==
    /\ orders[o] = "DraftWithItem"
    /\ orders' = [orders EXCEPT ![o] = "Confirmed"]
    /\ billQueue' = billQueue \cup {o}
    /\ UNCHANGED <<invoices, voidQueue, cancelApproved, payApproved>>
    /\ Observe("Confirm", o, Missing)

CanCancel(o) == orders[o] \in {"Draft", "DraftWithItem", "Confirmed"}

CommitCancel(o) ==
    /\ CanCancel(o)
    /\ orders' = [orders EXCEPT ![o] = "Cancelled"]
    /\ voidQueue' = voidQueue \cup {o}
    /\ cancelApproved' = cancelApproved \ {o}
    /\ UNCHANGED <<invoices, billQueue, payApproved>>
    /\ Observe("Cancel", o, Missing)

\* Billing.Invoice commands and policy delivery (billing/invoice.dt, context.dt).
\* Routing uses the stored reference even when a repeated issue breaks unique.
Matches(o) == {i \in InvoiceIds : invoices[i].order = o}

Issue(o, i, viaBill) ==
    /\ invoices[i].state = "Absent"
    /\ invoices' = [invoices EXCEPT ![i] = [state |-> "Open", order |-> o]]
    /\ billQueue' = IF viaBill THEN billQueue \ {o} ELSE billQueue
    /\ UNCHANGED <<orders, voidQueue, cancelApproved, payApproved>>
    /\ Observe(IF viaBill THEN "DeliverBill" ELSE "Issue", o, i)

DirectIssue(o, i) == Issue(o, i, FALSE)

DeliverBill(o, i) ==
    /\ o \in billQueue
    /\ IF invoices[i].state = "Absent"
       THEN Issue(o, i, TRUE)
       ELSE /\ billQueue' = billQueue \ {o}
            /\ UNCHANGED <<orders, invoices, voidQueue, cancelApproved, payApproved>>
            /\ Observe("RejectIssueIdTaken", o, i)

CanPay(i) == invoices[i].state = "Open"

CommitPay(i) ==
    /\ CanPay(i)
    /\ invoices' = [invoices EXCEPT ![i].state = "Paid"]
    /\ payApproved' = payApproved \ {i}
    /\ UNCHANGED <<orders, billQueue, voidQueue, cancelApproved>>
    /\ Observe("Pay", invoices[i].order, i)

Void(i, viaPolicy) ==
    /\ invoices[i].state = "Open"
    /\ invoices' = [invoices EXCEPT ![i].state = "Voided"]
    /\ voidQueue' = IF viaPolicy THEN voidQueue \ {invoices[i].order} ELSE voidQueue
    /\ UNCHANGED <<orders, billQueue, cancelApproved, payApproved>>
    /\ Observe(IF viaPolicy THEN "DeliverVoid" ELSE "Void", invoices[i].order, i)

DirectVoid(i) == Void(i, FALSE)

RejectVoid(o, i, reason) ==
    /\ voidQueue' = voidQueue \ {o}
    /\ UNCHANGED <<orders, invoices, billQueue, cancelApproved, payApproved>>
    /\ Observe(reason, o, i)

DeliverVoid(o) ==
    /\ o \in voidQueue
    /\ CASE Matches(o) = {} -> RejectVoid(o, Missing, "RejectVoidNoMatch")
         [] Cardinality(Matches(o)) > 1 -> RejectVoid(o, Missing, "RejectVoidAmbiguous")
         [] OTHER -> \E i \in Matches(o) :
             CASE invoices[i].state = "Open" -> Void(i, TRUE)
               [] invoices[i].state = "Paid" -> RejectVoid(o, i, "RejectVoidPaid")
               [] OTHER -> RejectVoid(o, i, "RejectVoidVoided")

\* Application enforcement. The split approval remembers the decision and
\* rechecks only the target aggregate's own guard at commit.
AppAllowsCancel(o) == \A i \in Matches(o) : invoices[i].state # "Paid"
AppAllowsPay(i) == orders[invoices[i].order] # "Cancelled"

Refuse(action, o, i) ==
    /\ UNCHANGED <<orders, invoices, billQueue, voidQueue, cancelApproved, payApproved>>
    /\ Observe(action, o, i)

ReadCancel(o) ==
    /\ CanCancel(o)
    /\ o \notin cancelApproved
    /\ IF AppAllowsCancel(o)
       THEN /\ cancelApproved' = cancelApproved \cup {o}
            /\ UNCHANGED <<orders, invoices, billQueue, voidQueue, payApproved>>
            /\ Observe("ReadCancel", o, Missing)
       ELSE Refuse("RefuseCancel", o, Missing)

ReadPay(i) ==
    /\ CanPay(i)
    /\ i \notin payApproved
    /\ IF AppAllowsPay(i)
       THEN /\ payApproved' = payApproved \cup {i}
            /\ UNCHANGED <<orders, invoices, billQueue, voidQueue, cancelApproved>>
            /\ Observe("ReadPay", invoices[i].order, i)
       ELSE Refuse("RefusePay", invoices[i].order, i)

FinishCancel(o) ==
    /\ o \in cancelApproved
    /\ CommitCancel(o)

FinishPay(i) ==
    /\ i \in payApproved
    /\ IF CanPay(i)
       THEN CommitPay(i)
       ELSE /\ payApproved' = payApproved \ {i}
            /\ UNCHANGED <<orders, invoices, billQueue, voidQueue, cancelApproved>>
            /\ Observe("RejectPayAtCommit", invoices[i].order, i)

AtomicCancel(o) ==
    /\ CanCancel(o)
    /\ IF AppAllowsCancel(o) THEN CommitCancel(o) ELSE Refuse("RefuseCancel", o, Missing)

AtomicPay(i) ==
    /\ CanPay(i)
    /\ IF AppAllowsPay(i) THEN CommitPay(i) ELSE Refuse("RefusePay", invoices[i].order, i)

Next ==
    \/ \E o \in OrderIds : Place(o) \/ AddItem(o) \/ Confirm(o) \/ DeliverVoid(o)
    \/ \E o \in OrderIds, i \in InvoiceIds : DirectIssue(o, i) \/ DeliverBill(o, i)
    \/ \E i \in InvoiceIds : DirectVoid(i)
    \/ /\ Mode = "None"
       /\ \/ \E o \in OrderIds : CommitCancel(o)
          \/ \E i \in InvoiceIds : CommitPay(i)
    \/ /\ Mode = "Atomic"
       /\ \/ \E o \in OrderIds : AtomicCancel(o)
          \/ \E i \in InvoiceIds : AtomicPay(i)
    \/ /\ Mode = "Split"
       /\ \/ \E o \in OrderIds : ReadCancel(o) \/ FinishCancel(o)
          \/ \E i \in InvoiceIds : ReadPay(i) \/ FinishPay(i)

TypeOK ==
    /\ orders \in [OrderIds -> OrderStates]
    /\ invoices \in [InvoiceIds -> [state : InvoiceStates, order : OrderIds \cup {Missing}]]
    /\ \A i \in InvoiceIds : (invoices[i].state = "Absent") = (invoices[i].order = Missing)
    /\ billQueue \subseteq OrderIds /\ voidQueue \subseteq OrderIds
    /\ cancelApproved \subseteq OrderIds /\ payApproved \subseteq InvoiceIds
    /\ last \in {Missing, "Cancel", "Pay"} \X (OrderIds \cup {Missing})
    /\ progress \in 0..Len(WitnessPlan)

\* Checked properties (billing/context.dt:13-16 and billing/invoice.dt:6).
Safe(o) == ~(orders[o] = "Cancelled" /\ (\E i \in Matches(o) : invoices[i].state = "Paid"))
CancelOrPay == \A o \in OrderIds : Safe(o)
UniqueInvoiceOrder == \A o \in OrderIds : Cardinality(Matches(o)) <= 1

NoCancelAfterPayO1 == last = <<"Cancel", "o1">> => Safe("o1")
NoPayAfterCancelO1 == last = <<"Pay", "o1">> => Safe("o1")
NoCancelAfterPayO2 == last = <<"Cancel", "o2">> => Safe("o2")
NoPayAfterCancelO2 == last = <<"Pay", "o2">> => Safe("o2")

\* A violation of the negated goal is the witness.
EmptyPlan == <<>>
CoveragePlan ==
    <<Step("Confirm", "o1", Missing),
      Step("Place", "o2", Missing),
      Step("Issue", "o2", "i2"),
      Step("Pay", "o2", "i2"),
      Step("Cancel", "o1", Missing),
      Step("DeliverBill", "o1", "i1"),
      Step("DeliverVoid", "o1", "i1")>>
RefuseCancelPlanO1 == <<Step("RefuseCancel", "o1", Missing)>>
RefuseCancelPlanO2 == <<Step("RefuseCancel", "o2", Missing)>>
RefusePayPlanO1 == <<Step("RefusePay", "o1", "i1")>>
RefusePayPlanO2 == <<Step("RefusePay", "o2", "i1")>>
PaidVoidPlan == <<Step("RejectVoidPaid", "o1", "i1")>>
NoWitness == progress < Len(WitnessPlan)
NoCoverage ==
    ~(progress = Len(WitnessPlan) /\ Safe("o1") /\ Safe("o2")
      /\ orders["o1"] = "Cancelled" /\ invoices["i1"].order = "o1"
      /\ invoices["i1"].state = "Voided" /\ invoices["i2"].order = "o2"
      /\ invoices["i2"].state = "Paid")

=============================================================================
