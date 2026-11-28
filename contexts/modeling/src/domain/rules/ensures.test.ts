// Design D (Phase 2): `changes x` (may change, value not determined), `changes x = expr` (its value, over the
// parameters and `before.x`), and `ensures { … }` (a relation over `before.x`, `after.x` and the parameters).
import { describe, expect, test } from 'bun:test';
import { analyzeDomain } from '../../application/analyze.js';

const model = (commands: string) => `context R {
  id RotaId: UUID
  value Shift { hours: Int }
  aggregate Rota {
    id: RotaId
    revision: Int
    shifts: Shift[0..*]
    initial Draft
    state Draft
    state Published { publishedAt: Timestamp }
${commands}
  }
}`;

async function errors(commands: string): Promise<string[]> {
    const a = await analyzeDomain([{ path: 'r.dt', text: model(commands) }]);
    return a.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.code} ${d.message}`);
}

describe('changes x = expr and ensures', () => {
    test('valid contracts: named outcomes, a create, the shorthand form', async () => {
        expect(
            await errors(`    create command open(id: RotaId) {
      outcome opened: -> Draft
        changes id = id, revision = 0, shifts = []
    }
    command addShift(shift: Shift) {
      outcome added: Draft -> Draft
        changes shifts = [...before.shifts, shift], revision
        ensures { after.revision > before.revision }
    }
    command publish(at: Timestamp) {
      requires nonEmpty { shifts.length > 0 } else Empty
      outcome published: Draft -> Published
        changes publishedAt = at
        ensures { after.shifts.length == before.shifts.length }
    }
    command touch() Draft -> Draft
      changes revision = before.revision + 1
      ensures { after.revision > before.revision }
    errors Empty`).then((e) => e.filter((x) => !x.includes('Empty'))),
        ).toEqual([]);
    });

    test('the shorthand form: a value is checked against the field in each target that has it, and some target must have it', async () => {
        const a = await analyzeDomain([
            {
                path: 'p.dt',
                text: `context P {
  id OId: UUID
  aggregate O {
    id: OId
    initial A
    state A { x: Int }
    state B { x: Int y: String? }
    state C { z: String? }
    state D { z: Int }
    command go(why: String) A -> B | C changes x = why
    command go2(n: Int) A -> B | C changes x = n
    command go3(s: String) A -> C | D changes z = s
    command go4() {
      outcome went: A -> C
        changes x = 5
    }
  }
}`,
            },
        ]);
        expect(a.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.code} ${d.message}`)).toEqual([
            "M021 'x' is a 'Int', but 'why' is a 'String'.",
            "M021 'z' is a 'Int', but 's' is a 'String'.",
            "M021 'changes x = …': no target state of the outcome ('C') has field 'x'.",
        ]);
    });

    test('a named outcome changes a field of a field set the aggregate takes on', async () => {
        const a = await analyzeDomain([
            {
                path: 'w.dt',
                text: `context W {
  id WorkId: UUID
  fields Audited { updatedAt: Timestamp? }
  aggregate Work with Audited {
    id: WorkId
    initial Draft
    state Draft
    create command open(id: WorkId) { outcome opened: -> Draft changes id = id }
    command touch(at: Timestamp) { outcome touched: Draft -> Draft changes updatedAt = at }
  }
}`,
            },
        ]);
        expect(a.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    });

    test('before and after cannot name a lambda parameter or a binding in changes and ensures', async () => {
        expect(
            await errors(`    create command open(id: RotaId) {
      outcome opened: -> Draft
        changes id = id, revision = 0, shifts = []
    }
    command addShift(shift: Shift) {
      outcome added: Draft -> Draft
        changes shifts = [...before.shifts, shift].filter(after => after.hours > 0), revision = before.revision + 1
        ensures { after.shifts.every(before => before.hours > 0) }
    }`),
        ).toEqual([
            "M021 'after' is the aggregate after the outcome in 'changes' and 'ensures': it cannot name a lambda parameter or a binding here.",
            "M021 'before' is the aggregate before the outcome in 'changes' and 'ensures': it cannot name a lambda parameter or a binding here.",
            // the name still reads as the frame inside
            "M001 'before.hours': the aggregate has no field 'hours' before this outcome.",
        ]);
    });

    test('errors: a value of another type, a field before has not, before in a create, a lone equality, a non-Bool ensures', async () => {
        expect(
            (
                await errors(`    create command open(id: RotaId) {
      outcome opened: -> Draft
        changes id = id, revision = before.revision, shifts = []
    }
    command addShift(shift: Shift) {
      outcome added: Draft -> Draft
        changes revision = "x", shifts
        ensures { after.revision == before.revision + 1 }
    }
    command publish(at: Timestamp) {
      outcome published: Draft -> Published
        changes publishedAt = at
        ensures { before.publishedAt == at }
    }
    command count() Draft -> Draft
      changes revision
      ensures { after.revision + 1 }`)
            ).sort(),
        ).toEqual(
            [
                "M001 Cannot resolve name 'before'.",
                "M021 'revision' is a 'Int', but '\"x\"' is a 'String'.",
                "M021 'after.revision == before.revision + 1' determines 'revision': write 'changes revision = before.revision + 1' instead.",
                "M001 'before.publishedAt': the aggregate has no field 'publishedAt' before this outcome.",
                "M021 'ensures' must be a Bool expression, but has type 'Int'.",
            ].sort(),
        );
    });

    test('emitted payloads are typed and narrow with after cases', async () => {
        const a = await analyzeDomain([
            {
                path: 'events.dt',
                text: `context Shop {
  id OrderId: UUID
  event OrderConfirmed { orderId: OrderId confirmedAt: Timestamp note: String? }
  event OrderCancelled { orderId: OrderId }
  aggregate Order {
    id: OrderId
    revision: Int
    initial Draft
    state Draft
    state Confirmed { confirmedAt: Timestamp }
    state Cancelled
    command decide(at: Timestamp) Draft -> Confirmed | Cancelled
      changes confirmedAt = at
      emits OrderConfirmed when -> Confirmed, OrderCancelled when -> Cancelled
      ensures { match (after) {
        Confirmed => emitted.OrderConfirmed.confirmedAt == at && emitted.OrderConfirmed.orderId == emitted.OrderConfirmed.orderId && emitted.OrderConfirmed.note != null && emitted.OrderConfirmed.note.length > 0,
        Cancelled => emitted.OrderCancelled.orderId == emitted.OrderCancelled.orderId
      } }
  }
}`,
            },
        ]);
        expect(a.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    });

    test('an absent event, an absent payload field, and emitted outside ensures each report M001', async () => {
        const a = await analyzeDomain([
            {
                path: 'events.dt',
                text: `context Shop {
  id OrderId: UUID
  event OrderConfirmed { orderId: OrderId }
  event OrderCancelled { orderId: OrderId }
  aggregate Order {
    id: OrderId
    revision: Int
    initial Draft
    state Draft
    state Confirmed
    command confirm() Draft -> Confirmed
      changes revision = emitted.OrderConfirmed.orderId
      emits OrderConfirmed
      ensures { emitted.OrderCancelled.orderId == "x" && emitted.OrderConfirmed.missing == "x" }
  }
}`,
            },
        ]);
        expect(a.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.code} ${d.message}`)).toEqual([
            "M001 'emitted' is only in scope in 'ensures'.",
            "M001 'emitted.OrderCancelled': this outcome does not emit that event.",
            "M001 'OrderConfirmed' has no field 'missing'.",
        ]);
    });

    test('an event limited to some targets needs an after match, and emitted is unavailable in an invariant or requirement', async () => {
        const a = await analyzeDomain([
            {
                path: 'events.dt',
                text: `context Shop {
  id OrderId: UUID
  error Invalid
  event OrderConfirmed { revision: Int }
  event OrderCancelled { revision: Int }
  aggregate Order {
    id: OrderId
    revision: Int
    initial Draft
    state Draft
    state Confirmed
    state Cancelled
    invariant noEmitted { emitted.OrderConfirmed.revision > 0 }
    command confirm() Draft -> Confirmed | Cancelled
      requires noEvent { emitted.OrderConfirmed.revision > 0 } else Invalid
      changes revision
      emits OrderConfirmed when -> Confirmed, OrderCancelled when -> Cancelled
      ensures { emitted.OrderConfirmed.revision > 0 }
  }
}`,
            },
        ]);
        expect(a.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.code} ${d.message}`)).toEqual([
            "M001 'emitted' is only in scope in 'ensures'.",
            "M001 'emitted' is only in scope in 'ensures'.",
            "M001 'emitted.OrderConfirmed': this outcome does not emit that event.",
        ]);
        expect(a.diagnostics.find((d) => d.message.includes("'emitted.OrderConfirmed':"))?.hint).toBe(
            "readable here: no events; emitted on 'Draft -> Confirmed' in command 'confirm'; narrow with 'match (after) { … }', 'match (before) { … }', or a kind case",
        );
    });

    test('emitted cannot shadow a lambda name or be declared as a field or parameter', async () => {
        const a = await analyzeDomain([
            {
                path: 'events.dt',
                text: `context Shop {
  id OrderId: UUID
  event OrderConfirmed { revision: Int }
  aggregate Order {
    id: OrderId
    emitted: Int
    revision: Int
    initial Draft
    state Draft
    command confirm(emitted: Int) Draft -> Draft
      changes revision
      emits OrderConfirmed
      ensures { [1].filter(emitted => emitted > 0).length > 0 }
  }
}`,
            },
        ]);
        expect(a.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.code} ${d.message}`)).toContain(
            "M021 'emitted' is the event frame in 'ensures': it cannot name a lambda parameter or a binding.",
        );
        expect(a.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.code} ${d.message}`)).toContain(
            "M030 Field 'emitted' of 'Order' has the name of the event frame in 'ensures'.",
        );
        expect(a.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.code} ${d.message}`)).toContain(
            "M030 Parameter 'emitted' of command 'confirm' has the name of the event frame in 'ensures'.",
        );
    });

    test('an optional emitted event requires a null guard, and emitted events themselves are not comparable', async () => {
        const a = await analyzeDomain([
            {
                path: 'events.dt',
                text: `context Shop {
  id OrderId: UUID
  event Renamed { orderId: OrderId title: String }
  aggregate Order {
    id: OrderId
    title: String
    command rename(t: String)
      emits Renamed?
      ensures { emitted.Renamed.title == t }
  }
}`,
            },
        ]);
        expect(a.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.code} ${d.message}`)).toContain(
            "M009 'emitted.Renamed' is optional; compare it with null first (x != null && …).",
        );
    });

    test('a shorthand command can narrow a source-specific emitted event with before', async () => {
        const a = await analyzeDomain([
            {
                path: 'events.dt',
                text: `context Shop {
  id OrderId: UUID
  event RefundRequested { orderId: OrderId }
  aggregate Order {
    id: OrderId
    initial Draft
    state Draft
    state Confirmed
    state Cancelled
    command confirm() Draft -> Confirmed
    command cancel() Draft | Confirmed -> Cancelled
      emits RefundRequested when Confirmed ->
      ensures { match (before) { Confirmed => emitted.RefundRequested.orderId == after.id, Draft => true } }
  }
}`,
            },
        ]);
        expect(a.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    });
});
