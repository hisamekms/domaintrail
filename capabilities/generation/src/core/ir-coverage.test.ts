import { expect, test } from 'bun:test';
import { semanticIROf } from '@domaintrail/modeling';
import { analyzeForGeneration, check, exampleSources, generateFromAnalysis } from '../test-helpers.js';
import { irMisses, irSymbolMisses, resetIrMisses } from './checks.js';
import { generateTypeScript } from './typescript.js';

test('every expression compiled from examples/shop has a Semantic IR node', async () => {
    const analysis = await analyzeForGeneration(await exampleSources());
    expect(analysis.ok).toBe(true);
    const ir = semanticIROf(analysis);
    resetIrMisses();
    generateTypeScript(analysis.model!, {}, undefined, {}, {}, { ir });
    expect(irMisses).toBe(0);
    expect(irSymbolMisses).toBe(0);
});

test('every expression of changes x = e and ensures, before and after included, has a Semantic IR node and symbol', async () => {
    const analysis = await check({
        'r.dt': `context R {
  id RotaId: UUID
  value Shift { hours: Int }
  event ShiftAdded { hours: Int }
  aggregate Rota {
    id: RotaId
    revision: Int
    shifts: Shift[0..*]
    initial Draft
    state Draft
    state Published { publishedAt: Timestamp }
    create command open(id: RotaId) {
      outcome opened: -> Draft
        changes id = id, revision = 0, shifts = []
    }
    command addShift(shift: Shift) {
      outcome added: Draft -> Draft
        changes shifts = [...before.shifts, shift], revision
        emits ShiftAdded
        ensures { emitted.ShiftAdded.hours == shift.hours && after.revision > before.revision && after.shifts.every(s => s.hours > 0) }
    }
    command publish(at: Timestamp) Draft -> Published
      changes publishedAt = at, revision = before.revision + 1
      ensures { after.shifts.length == before.shifts.length }
  }
}`,
    });
    expect(analysis.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message)).toEqual([]);
    const ir = semanticIROf(analysis);
    resetIrMisses();
    const code = generateFromAnalysis(analysis).find((f) => f.path === 'R.ts')!.content;
    expect(code).toContain('export function checkAddShiftRotaEnsures(');
    expect(code).toContain('export function checkPublishRotaEnsures(');
    const nodes = ir.expressions.flatMap(function flatten(node): typeof ir.expressions {
        return [node, ...node.children.flatMap(flatten)];
    });
    expect(nodes.find((node) => node.source === 'emitted')?.symbol).toEqual({ id: 'emitted', kind: 'frame', name: 'emitted' });
    expect(irMisses).toBe(0);
    expect(irSymbolMisses).toBe(0);
});

test('emitted context qualifiers use context symbols and event members use event type symbols', async () => {
    const analysis = await check({
        'billing.dt': `context Billing {
  id InvoiceId: UUID
  event Paid { invoiceId: InvoiceId amount: Int }
}
context Shop {
  id OrderId: UUID
  aggregate Order {
    id: OrderId
    command pay(i: Billing.InvoiceId)
      emits Billing.Paid
      ensures { emitted.Billing.Paid.invoiceId == i }
  }
}`,
    });
    expect(analysis.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const ir = semanticIROf(analysis);
    const nodes = ir.expressions.flatMap(function flatten(node): typeof ir.expressions {
        return [node, ...node.children.flatMap(flatten)];
    });
    expect(nodes.find((node) => node.source === 'emitted.Billing')?.symbol).toEqual({ id: 'Billing', kind: 'context', name: 'Billing' });
    expect(nodes.find((node) => node.source === 'emitted.Billing.Paid')?.symbol).toEqual({ id: 'Billing.Paid', kind: 'type', name: 'Paid' });
    resetIrMisses();
    generateFromAnalysis(analysis);
    expect(irMisses).toBe(0);
    expect(irSymbolMisses).toBe(0);
});
