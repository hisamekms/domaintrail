import { describe, expect, test } from 'bun:test';
import { check, checkSales, codes, only } from '../../test-helpers.js';
import { generationGateDiagnostics } from './generation-gate.js';
import { applicableOutcomes, commandKinds, hasExternalObligations, validStatesFor } from '../model.js';
import { formatDomain } from '../../infrastructure/syntax/format.js';

/** A request with two kinds (ADR 0037): `complete` is common, its outcomes are in each kind's `on complete`. */
const BASE = `
  id RequestId: UUID
  event Collected { requestId: RequestId }
  event Received { requestId: RequestId }
  event Delivered { requestId: RequestId }
  error Invalid
  aggregate Request {
    id: RequestId
    state Unassigned
    state Assigned
    state CollectDone
    state Holding
    state Delivered
    command assign() {
      outcome assigned: Unassigned -> Assigned
    }
    command complete()
    kind COLLECT {
      create command openCollect(id: RequestId) {
        outcome opened: -> Unassigned changes id = id
      }
      on complete { outcome collected: Assigned -> CollectDone emits Collected }
    }
    kind DROP_OFF {
      create command openDropOff(id: RequestId) {
        outcome opened: -> Unassigned changes id = id
      }
      on complete {
        outcome received: Assigned -> Holding emits Received
        outcome delivered: Holding -> Delivered emits Delivered
      }
    }
  }
`;

describe('lifecycle paths', () => {
    const order = `
      id OrderId: UUID
      error Denied
      aggregate Order {
        id: OrderId
        state Draft
        state Authorized
        state Committed
        state Holding
        state Review
        state Unreachable
        initial Unreachable
        create command open(id: OrderId) -> Draft changes id = id
        command authorize() Draft -> Authorized
        command commit() Authorized -> Committed
        command annotate() Committed -> Committed
        command hold() Holding -> Review
        command revisit() Review -> Holding
        command stayApart() Unreachable -> Holding
        rule AuthorizedCommit "Authorize before committing" {
          requires Committed: open, authorize, commit
        }
      }
    `;

    test('M052 accepts an exit to a state with updates and ignores cycles outside creation paths', async () => {
        const a = await checkSales(order);
        expect(a.diagnostics).toEqual([]);
    });

    test('M052 reports each reachable state in a cycle without an exit', async () => {
        const a = await checkSales(order.replace('command hold()', 'command pause() Draft -> Holding command hold()'));
        expect(only(a, 'M052').map(({ message, severity }) => [message, severity])).toEqual([
            ["State 'Holding' of aggregate 'Sales.Order' has no graph path to a terminal state.", 'warning'],
            ["State 'Review' of aggregate 'Sales.Order' has no graph path to a terminal state.", 'warning'],
        ]);
    });

    test('M053 checks each required command and traces the shortest bypass through a guarded shorthand branch', async () => {
        const a = await checkSales(
            order.replace('command annotate()', 'command forceCommit() Draft -> Holding | Committed requires blocked { false } else Denied command annotate()'),
        );
        expect(only(a, 'M053').map(({ severity, message }) => [severity, message])).toEqual([
            [
                'error',
                expect.stringContaining("requires 'authorize' before reaching 'Committed'. Graph path without it (guards ignored): open -> forceCommit."),
            ],
            ['error', expect.stringContaining("requires 'commit' before reaching 'Committed'. Graph path without it (guards ignored): open -> forceCommit.")],
        ]);
    });

    test('M053 labels a create outcome with its command even when it ends outside the declared initials', async () => {
        const shortcut = order
            .replace('initial Unreachable', 'initial Draft')
            .replace('create command open', 'create command importOrder(id: OrderId) { outcome imported: -> Committed changes id = id } create command open');
        const a = await checkSales(shortcut);
        expect(only(a, 'M028').map(({ message }) => message)).toContain("Create outcome 'imported' must end at an initial state for kind '*'.");
        const findings = only(a, 'M053');
        expect(findings).toHaveLength(3);
        for (const d of findings) expect(d.message).toEndWith('Graph path without it (guards ignored): importOrder.');
    });

    test('M053 starts from the declared initial when creation is outside the model', async () => {
        const a = await checkSales(
            order
                .replace('create command open(id: OrderId) -> Draft changes id = id', 'initial Draft')
                .replace('open, authorize', 'authorize')
                .replace('Authorized -> Committed', 'Draft -> Committed'),
        );
        expect(only(a, 'M053').map(({ message }) => message)).toEqual([
            expect.stringContaining("Graph path without it (guards ignored): initial state 'Draft' -> commit."),
        ]);
    });

    test('checks each kind using its own create commands and command cases', async () => {
        const a = await checkSales(`
          id OrderId: UUID
          aggregate Order {
            id: OrderId
            state Draft
            state Authorized
            state Holding
            state Committed
            initial Draft
            command commit()
            command authorize() { outcome authorized: Draft -> Authorized }
            kind Regular {
              create command open(id: OrderId) { outcome made: -> Draft changes id = id }
              on commit { outcome committed: Authorized -> Committed }
            }
            kind Imported {
              create command importOrder(id: OrderId) { outcome made: -> Committed changes id = id }
              on commit { outcome committed: Authorized -> Holding }
              command reopen() { outcome reopened: Committed -> Holding }
              command finish() { outcome finished: Holding -> Committed }
            }
            rule AuthorizedCommit { requires Committed: authorize }
          }
        `);
        expect(only(a, 'M052').map(({ message }) => message)).toEqual([
            "State 'Holding' of aggregate 'Sales.Order' (kind 'Imported') has no graph path to a terminal state.",
            "State 'Committed' of aggregate 'Sales.Order' (kind 'Imported') has no graph path to a terminal state.",
        ]);
        expect(only(a, 'M053').map(({ message }) => message)).toEqual([
            expect.stringContaining("(kind 'Imported') requires 'authorize' before reaching 'Committed'. Graph path without it (guards ignored): importOrder."),
        ]);
    });

    test('resolves rule references within the aggregate and round-trips the declaration through dt fmt', async () => {
        const formatted = formatDomain(`context Sales { ${order.replace(/\s*\n\s*/g, ' ')} }`);
        expect(formatted).toContain('    rule AuthorizedCommit "Authorize before committing" {\n      requires Committed: open, authorize, commit\n    }');
        expect(formatDomain(formatted)).toBe(formatted);
        expect((await check({ 'sales.dt': formatted })).diagnostics).toEqual([]);
        const unresolved = await check({
            'sales.dt': formatted.replace('requires Committed: open, authorize, commit', 'requires Missing: misspelled, authorize'),
        });
        expect(codes(unresolved)).toEqual(['M001', 'M001']);
    });
});

describe('unreachable transition sources', () => {
    test('reports just the unreachable sources in shorthand transitions and named outcomes', async () => {
        const a = await checkSales(`id DocId: UUID error Denied aggregate Doc {
          id: DocId
          state Draft state Review state Ready state Done state Shipped state Archived
          initial Draft
          command submit() Draft -> Review requires blocked { false } else Denied
          command approve() { outcome approved: Review -> Ready }
          command next() Ready | Shipped -> Done
          command finish() { outcome finished: Done | Shipped -> Done }
        }`);
        expect(only(a, 'M028').map(({ message, severity }) => [severity, message])).toEqual([
            [
                'error',
                "Source state 'Shipped' of command 'next' is unreachable. No create command, initial state, or transition from a reachable state leads there.",
            ],
            [
                'error',
                "Source state 'Shipped' of outcome 'finished' in command 'finish' is unreachable. No create command, initial state, or transition from a reachable state leads there.",
            ],
        ]);
    });

    test('ignores disconnected cycles and chains when finding reachable states from create targets', async () => {
        const a = await checkSales(`id DocId: UUID aggregate Doc {
          id: DocId
          state Draft state Parked state Queued state Shipped state Done
          create command open(id: DocId) -> Draft changes id = id
          command go() Draft -> Done
          command park() Queued -> Parked
          command queue() Parked -> Queued
          command ship() Queued -> Shipped
          command finish() Shipped -> Done
        }`);
        expect(only(a, 'M028').map(({ message }) => message)).toEqual([
            expect.stringContaining("Source state 'Queued' of command 'park'"),
            expect.stringContaining("Source state 'Parked' of command 'queue'"),
            expect.stringContaining("Source state 'Queued' of command 'ship'"),
            expect.stringContaining("Source state 'Shipped' of command 'finish'"),
        ]);
    });

    test('skips source reachability for either form when there is no known start', async () => {
        const a = await checkSales(`id DocId: UUID
          aggregate Short { id: DocId state Draft state Done command finish() Draft -> Done }
          aggregate Named { id: DocId state Draft state Done command finish() { outcome finished: Draft -> Done } }
        `);
        expect(only(a, 'M028').map(({ message }) => message)).toEqual(["Lifecycle kind '*' of 'Named' has no initial state."]);
    });

    test('uses kind-specific initials and create targets and reports a common source once', async () => {
        const a = await checkSales(`id DocId: UUID aggregate Doc {
          id: DocId
          state Draft state Ready state Done
          command finish() { outcome finished: Ready -> Done }
          command publish()
          kind Local {
            initial Ready
            create command open(id: DocId) { outcome opened: -> Draft changes id = id }
            on publish { outcome published: Draft -> Done }
          }
          kind Imported {
            initial Draft
            on publish { outcome published: Ready -> Done }
          }
          kind Reviewed {
            create command review(id: DocId) { outcome reviewed: -> Draft changes id = id }
            on publish { outcome published: Draft -> Done }
          }
          kind External {
            on publish { outcome published: Ready -> Done }
          }
        }`);
        expect(only(a, 'M028').map(({ message }) => message)).toEqual([
            expect.stringContaining("Source state 'Ready' of outcome 'finished' in command 'finish' is unreachable for kinds 'Imported', 'Reviewed'."),
            expect.stringContaining("Source state 'Ready' of outcome 'published' in command 'publish' is unreachable for kind 'Imported'."),
        ]);
    });
});

describe('kind-specific lifecycle', () => {
    test('preserves diagnostics for a kind without declared states', async () => {
        const a = await checkSales(`id XId: UUID aggregate X {
          id: XId
          n: Int
          kind K { on go { outcome o: -> X } }
          command go() changes n
        }`);
        expect(a.diagnostics.map(({ code, message }) => [code, message])).toEqual([
            ['M030', expect.any(String)],
            ['M028', "Outcome 'o' needs a source state."],
            ['M006', expect.any(String)],
        ]);
        expect(a.diagnostics.some(({ message }) => message.includes('mixes named outcomes'))).toBe(false);
    });

    test('reaches sources from a create outcome even when its target is missing a required initial declaration', async () => {
        const a = await checkSales(`id ItemId: UUID aggregate Item {
          id: ItemId state Draft state Done
          create command open(id: ItemId) { outcome made: -> Draft changes id = id }
          command finish() { outcome finished: Draft -> Done }
        }`);
        expect(a.diagnostics.filter((d) => d.code === 'M028').map((d) => d.message)).toEqual([
            "Lifecycle kind '*' of 'Item' has no initial state.",
            "Create outcome 'made' must end at an initial state for kind '*'.",
        ]);
    });

    test('a factory target does not replace a declared initial for M028', async () => {
        const a = await checkSales(`id ItemId: UUID aggregate Item {
          id: ItemId state Draft state Done initial Draft
          create command open(id: ItemId) { outcome made: -> Done changes id = id }
        }`);
        expect(a.diagnostics.filter((d) => d.code === 'M028').map((d) => d.message)).toEqual([
            "Create outcome 'made' must end at an initial state for kind '*'.",
        ]);
    });

    test('keeps a stateless create command in the legacy command model', async () => {
        const a = await checkSales('id TokenId: UUID aggregate Token { id: TokenId create command make(id: TokenId) changes id = id }');
        expect(codes(a)).toEqual([]);
        const aggregate = a.model!.elements.find((e) => e.kind === 'aggregate')!;
        if (aggregate.kind !== 'aggregate') throw new Error('aggregate missing');
        expect(aggregate.commands[0]?.legacy).toBe(true);
    });

    test('parses, resolves and derives valid states and applicable outcomes', async () => {
        const a = await checkSales(BASE);
        expect(codes(a)).toEqual([]);
        const agg = a.model!.elements.find((e) => e.kind === 'aggregate')!;
        if (agg.kind !== 'aggregate') throw new Error('aggregate missing');
        expect(agg.kinds.map((k) => k.name)).toEqual(['COLLECT', 'DROP_OFF']);
        expect(validStatesFor(agg, 'COLLECT')).toEqual(['Unassigned', 'Assigned', 'CollectDone']);
        expect(validStatesFor(agg, 'DROP_OFF')).toEqual(['Unassigned', 'Assigned', 'Holding', 'Delivered']);
        const complete = agg.commands.find((c) => c.name === 'complete')!;
        expect(applicableOutcomes(agg, complete, 'COLLECT').map((o) => o.name)).toEqual(['collected']);
        const openCollect = agg.commands.find((c) => c.name === 'openCollect')!;
        expect(openCollect.kind).toBe('COLLECT');
        expect(commandKinds(agg, openCollect)).toEqual(['COLLECT']);
        expect(applicableOutcomes(agg, openCollect, 'DROP_OFF')).toEqual([]);
        expect(commandKinds(agg, complete)).toEqual(['COLLECT', 'DROP_OFF']);
    });

    test('detects duplicate outcome names and missing choice rules', async () => {
        const a = await checkSales(
            BASE.replace('outcome delivered: Holding -> Delivered emits Delivered', 'outcome received: Assigned -> Delivered emits Delivered'),
        );
        expect(codes(a)).toContain('M028');
        expect(a.diagnostics.some((d) => d.message.includes('needs a select rule'))).toBe(true);
    });

    test("an event emitted by a named outcome cannot have a 'when' pattern", async () => {
        const a = await checkSales(
            BASE.replace(
                'outcome collected: Assigned -> CollectDone emits Collected',
                'outcome collected: Assigned -> CollectDone emits Collected when Assigned ->',
            ),
        );
        expect(a.diagnostics.filter((d) => d.code === 'M028').map((d) => d.message)).toContain(
            "Event 'Collected' is already scoped to outcome 'collected'; remove 'when'.",
        );
    });

    test('generation gate rejects declared-only choice and accepts reasoned external obligation', async () => {
        const text = BASE.replace(
            'outcome collected: Assigned -> CollectDone emits Collected',
            'outcome collected: Assigned -> CollectDone select "approved" emits Collected',
        );
        const a = await checkSales(text);
        expect(a.syntaxOk).toBe(true);
        expect(generationGateDiagnostics(a.sourceModel!).some((d) => d.code === 'M029' && d.severity === 'error')).toBe(true);
        const annotated = await checkSales(text.replace('select "approved"', 'select "approved" @externalCheck("requires human review")'));
        expect(annotated.syntaxOk).toBe(true);
        expect(generationGateDiagnostics(annotated.sourceModel!).some((d) => d.code === 'M029' && d.severity === 'info')).toBe(true);
        expect(hasExternalObligations(annotated.model!)).toBe(true);
        expect(hasExternalObligations(a.model!)).toBe(false);
    });

    test('a kind starts where its create commands end; an initial state of a kind adds to them', async () => {
        const text = BASE.replace('kind COLLECT {', 'kind COLLECT {\n      initial Assigned');
        const a = await checkSales(text);
        expect(codes(a)).toEqual([]);
        const agg = a.model!.elements.find((e) => e.kind === 'aggregate')!;
        if (agg.kind !== 'aggregate') throw new Error('aggregate missing');
        expect(agg.initials).toContainEqual({ state: 'Assigned', kinds: ['COLLECT'] });
        expect(validStatesFor(agg, 'COLLECT')).toContain('Assigned');
    });

    test('a kind field changed by a common outcome, and a readonly kind field changed, are errors', async () => {
        const text = BASE.replace('kind COLLECT {', 'kind COLLECT {\n      readonly route: String\n      depot: String')
            .replace('outcome assigned: Unassigned -> Assigned', 'outcome assigned: Unassigned -> Assigned changes depot')
            .replace(
                'on complete { outcome collected: Assigned -> CollectDone emits Collected }',
                'on complete { outcome collected: Assigned -> CollectDone changes route emits Collected }',
            );
        const a = await checkSales(text);
        expect(a.diagnostics.some((d) => d.code === 'M028' && d.message.includes("Field 'depot' exists only in kind 'COLLECT'"))).toBe(true);
        expect(a.diagnostics.some((d) => d.message.includes("Readonly field 'route'"))).toBe(true);
    });

    test('formats kinds and keeps their clauses', async () => {
        const source = `context Sales {
          id RId: UUID
          aggregate R { id: RId state S command go()
            kind A { create command makeA(id: RId) { outcome made: -> S changes id = id } on go { outcome same: S -> S select "human" @externalCheck("external policy") } }
          }
        }`;
        const a = await check({ 'model.dt': source });
        expect(codes(a)).toEqual([]);
        const formatted = formatDomain(source);
        expect(formatted).toContain('    kind A {\n');
        expect(formatted).toContain('@externalCheck("external policy")');
        expect(formatDomain(formatted)).toBe(formatted);
    });

    test('choice expressions are Boolean and annotated external rules need non-empty reasons', async () => {
        const typed = await checkSales(
            BASE.replace(
                'outcome collected: Assigned -> CollectDone emits Collected',
                'outcome collected: Assigned -> CollectDone select { 1 } emits Collected',
            ),
        );
        expect(codes(typed)).toContain('M008');
        const annotated = await checkSales(
            BASE.replace(
                'outcome collected: Assigned -> CollectDone emits Collected',
                'outcome collected: Assigned -> CollectDone select "human" @externalCheck("") emits Collected',
            ),
        );
        expect(annotated.diagnostics.some((d) => d.code === 'M028' && d.message.includes('needs a reason'))).toBe(true);
    });

    test('common requirements see fields of every named outcome source state', async () => {
        const text = BASE.replace('state Assigned', 'state Assigned { ready: Bool }')
            .replace('command complete()', 'command complete() { requires readyToFinish { ready } else Invalid }')
            .replace('outcome delivered: Holding -> Delivered emits Delivered', 'outcome delivered: Assigned -> Delivered emits Delivered');
        const a = await checkSales(text);
        expect(a.diagnostics.some((d) => d.code === 'M010' && d.message.includes("'ready'"))).toBe(false);
    });

    test('primitive external obligations survive in the typed model', async () => {
        const a = await checkSales('primitive P: Int { invariant approved "approved externally" @externalCheck("policy service") }');
        expect(codes(a)).toEqual([]);
        expect(hasExternalObligations(a.model!)).toBe(true);
    });
});
