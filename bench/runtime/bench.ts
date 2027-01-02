import * as Sales from '../../examples/shop/generated/domain/Sales.js';
import { decimalCompare, sameList, decide, ok } from '../../shared/kernel/src/generated/_runtime.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { check, generateFromAnalysis } from '../../capabilities/generation/src/test-helpers.js';

type Item = { id: string; sku: string; amount: string; quantity: number; unitPrice: { amount: string; currency: string } };
const itemEq = (a: Item, b: Item) =>
    a.id === b.id &&
    a.sku === b.sku &&
    a.quantity === b.quantity &&
    a.unitPrice.currency === b.unitPrice.currency &&
    decimalCompare(a.unitPrice.amount, b.unitPrice.amount) === 0;
const handSameList = <T>(a: readonly T[], b: readonly T[], eq: (x: T, y: T) => boolean) => a.length === b.length && a.every((x, i) => eq(x, b[i]!));
const handDistinct = <T>(xs: readonly T[], key: (x: T) => string) => new Set(xs.map(key)).size === xs.length;
const handOrderInvariants = (items: readonly Item[]) =>
    handDistinct(items, (item) => item.sku) && items.every((item) => item.unitPrice.currency === items[0]?.unitPrice.currency);
const unionAnalysis = await check({ 'union.dt': 'context UnionBench { union Payment { Card { last4: String } Cash } }' });
if (!unionAnalysis.ok) throw new Error('union benchmark model did not analyze');
const unionDir = await mkdtemp(path.join(tmpdir(), 'domaintrail-bench-union-'));
for (const file of generateFromAnalysis(unionAnalysis)) {
    const target = path.join(unionDir, file.path);
    await Bun.write(target, file.content);
}
const generatedUnion = await import(path.join(unionDir, 'UnionBench.ts'));
const choiceAnalysis = await check({
    'choice.dt': `context ChoiceBench {
  id PickId: UUID
  aggregate Pick {
    id: PickId
    score: Int
    initial Ready
    state Ready
    state Done
    command choose() {
      outcome accepted: Ready -> Done select { score > 0 }
      outcome rejected: Ready -> Ready select { score <= 0 }
    }
  }
}`,
});
if (!choiceAnalysis.ok) throw new Error('choice benchmark model did not analyze');
const choiceDir = await mkdtemp(path.join(tmpdir(), 'domaintrail-bench-choice-'));
for (const file of generateFromAnalysis(choiceAnalysis)) await Bun.write(path.join(choiceDir, file.path), file.content);
const generatedChoice = await import(path.join(choiceDir, 'ChoiceBench.ts'));
const scenarios: { name: string; n: number; generated: () => unknown; hand: () => unknown }[] = [];
for (const n of [10, 100, 1000]) {
    const xs: Item[] = Array.from({ length: n }, (_, i) => ({
        id: String(i),
        sku: `SKU-${i}`,
        amount: `${i}.00`,
        quantity: 1,
        unitPrice: { amount: `${i}.00`, currency: 'USD' },
    }));
    const rebuilt = xs.map((x) => ({ ...x, unitPrice: { ...x.unitPrice } }));
    const payments = Array.from({ length: n }, (_, i) => (i % 2 ? { kind: 'Card', last4: String(i).padStart(4, '0') } : { kind: 'Cash' }));
    const rebuiltPayments = payments.map((x) => ({ ...x }));
    const order: any = { state: 'Draft', id: 'order', customer: 'customer', items: xs, note: undefined };
    const item: any = { id: 'new', sku: 'SKU-new', unitPrice: { amount: '1.00', currency: 'USD' }, quantity: 1 };
    const carriedHandler = { Draft: (o: any, p: any) => ok<any>({ Draft: { set: { note: p.note }, events: {} } }) };
    const carriedDecision = Sales.decideChangeNoteOrder(carriedHandler);
    const rebuiltDecision = decide(
        Sales.OrderShape,
        (o: any, p: any) =>
            ok({
                Draft: {
                    set: { items: [...o.items.map((x: Item) => ({ ...x, unitPrice: { ...x.unitPrice } })), { ...p.item, unitPrice: { ...p.item.unitPrice } }] },
                    events: {},
                },
            }),
        {},
        { ensures: Sales.checkAddItemOrderEnsures },
    );
    const choiceSubject = { id: 'p', score: n, state: 'Ready' };
    const generatedChoiceCheck = generatedChoice.checkChoosePickChoice({});
    scenarios.push(
        {
            name: 'bound decision carrying list and checking invariants',
            n,
            generated: () => carriedDecision(order, { note: 'updated' }),
            hand: () => {
                const aggregate = { ...order, note: 'updated' };
                return (
                    aggregate.items === order.items &&
                    aggregate.id === order.id &&
                    aggregate.customer === order.customer &&
                    handOrderInvariants(aggregate.items)
                );
            },
        },
        {
            name: 'decide rebuilt Decimal value list ensures',
            n,
            generated: () => rebuiltDecision(order, { item }),
            hand: () => handSameList([...xs, item], [...rebuilt, item], itemEq),
        },
        {
            name: 'shop Order invariants distinct/unique',
            n,
            generated: () => Sales.checkOrder(order),
            hand: () => handOrderInvariants(xs),
        },
        {
            name: 'structural equality owned entities',
            n,
            generated: () => sameList(xs, rebuilt, Sales.equalOrderItem),
            hand: () => handSameList(xs, rebuilt, itemEq),
        },
        {
            name: 'union equality',
            n,
            generated: () => sameList(payments, rebuiltPayments, generatedUnion.equalPayment),
            hand: () => handSameList(payments, rebuiltPayments, (a, b) => a.kind === b.kind && (a.kind === 'Cash' || a.last4 === b.last4)),
        },
        {
            name: 'requires check',
            n,
            generated: () => Sales.checkAddItemOrderRequires(order, { item }),
            hand: () => (xs.some((x) => x.sku === item.sku) ? 'newSku' : undefined),
        },
        { name: 'carried by reference equality', n, generated: () => sameList(xs, xs, Sales.equalOrderItem), hand: () => xs === xs },
        { name: 'choice check', n, generated: () => generatedChoiceCheck(choiceSubject), hand: () => ({ accepted: n > 0, rejected: n <= 0 }) },
    );
}
await rm(unionDir, { recursive: true, force: true });
await rm(choiceDir, { recursive: true, force: true });
const runs = 7,
    samples = 150;
for (const s of scenarios) {
    for (const fn of [s.generated, s.hand]) for (let i = 0; i < 3; i++) for (let j = 0; j < samples; j++) fn();
    const measure = (fn: () => unknown) => {
        const out: number[] = [];
        for (let r = 0; r < runs; r++) {
            const t = Bun.nanoseconds();
            for (let j = 0; j < samples; j++) fn();
            out.push((Bun.nanoseconds() - t) / samples);
        }
        out.sort((a, b) => a - b);
        return out[Math.floor(out.length / 2)];
    };
    console.log(`${s.name}\tn=${s.n}\tgenerated=${measure(s.generated).toFixed(1)} ns\thand=${measure(s.hand).toFixed(1)} ns`);
}
