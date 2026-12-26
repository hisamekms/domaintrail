#!/usr/bin/env python3
"""Independently enumerate the unenforced profile with observers disabled."""

from dataclasses import dataclass, replace
from typing import Iterator, Tuple

IDS = range(2)
Invoice = Tuple[str, int]


@dataclass(frozen=True)
class State:
    orders: Tuple[str, str] = ("Absent", "Absent")
    invoices: Tuple[Invoice, Invoice] = (("Absent", -1), ("Absent", -1))
    bills: frozenset = frozenset()
    voids: frozenset = frozenset()


def set_slot(slots, index, value):
    return slots[:index] + (value,) + slots[index + 1 :]


def successors(state: State) -> Iterator[State]:
    for order_id, phase in enumerate(state.orders):
        next_phase = {"Absent": "Draft", "Draft": "DraftWithItem", "DraftWithItem": "Confirmed"}
        if phase in next_phase:
            orders = set_slot(state.orders, order_id, next_phase[phase])
            bills = state.bills | {order_id} if phase == "DraftWithItem" else state.bills
            yield replace(state, orders=orders, bills=bills)
        if phase in ("Draft", "DraftWithItem", "Confirmed"):
            orders = set_slot(state.orders, order_id, "Cancelled")
            yield replace(state, orders=orders, voids=state.voids | {order_id})

    for invoice_id, (phase, order_id) in enumerate(state.invoices):
        if phase == "Absent":
            for key in IDS:
                invoices = set_slot(state.invoices, invoice_id, ("Open", key))
                yield replace(state, invoices=invoices)
        if phase == "Open":
            for terminal in ("Paid", "Voided"):
                invoices = set_slot(state.invoices, invoice_id, (terminal, order_id))
                yield replace(state, invoices=invoices)

    for key in state.bills:
        for invoice_id, (phase, _) in enumerate(state.invoices):
            invoices = state.invoices
            if phase == "Absent":
                invoices = set_slot(invoices, invoice_id, ("Open", key))
            yield replace(state, invoices=invoices, bills=state.bills - {key})

    for key in state.voids:
        matching = [index for index, (_, order_id) in enumerate(state.invoices) if key == order_id]
        invoices = state.invoices
        if len(matching) == 1 and invoices[matching[0]][0] == "Open":
            invoices = set_slot(invoices, matching[0], ("Voided", key))
        yield replace(state, invoices=invoices, voids=state.voids - {key})


def main():
    pending = [State()]
    seen = set(pending)
    while pending:
        for successor in successors(pending.pop()):
            if successor not in seen:
                seen.add(successor)
                pending.append(successor)
    print(len(seen))


if __name__ == "__main__":
    main()
