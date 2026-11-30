import { expect, test } from 'bun:test';
import { formatDomain } from '../../infrastructure/syntax/format.js';
import { check, checkSales } from '../../test-helpers.js';
import { qualifiedName } from '../ids.js';
import { policyList } from '../model.js';
import { policyQuestions } from './policy-questions.js';

const SHIPMENT = `
  id ShipmentId: UUID
  event OrderCancelled
  event CarrierReady
  aggregate Shipment {
    id: ShipmentId
    state Requested
    state Ready
    state Dispatched
    state Cancelled
    create command request(id: ShipmentId) -> Requested changes id = id
    command ready() Requested -> Ready
    command dispatch() Requested | Ready -> Dispatched
    command cancel() Requested | Ready -> Cancelled
  }
  policy CancelShipment when OrderCancelled -> Shipment.cancel
  policy DispatchShipment when CarrierReady -> Shipment.dispatch
`;

const withAnswers = (answers: string): string => SHIPMENT.replace('Shipment.cancel\n', `Shipment.cancel {\n    ${answers}\n  }\n`);

test.each(['after', 'accept', 'prevent', 'compensate'])('%s remains an identifier in declarations, calls and references', async (word) => {
    const input = `
      context ${word} {
        value ${word} { amount: Int }
        event Trigger
      }
      context Tags { enum ${word} { ${word} } }
      context Choices { union ${word} { ${word} { amount: Int } Other } }
      context Dispatch {
        function ${word}(s: Decimal(1)): Decimal(1) { s }
        function call(s: Decimal(1)): Decimal(1) { ${word}(s) }
        value View { item: ${word}.${word} tag: Tags.${word} choice: Choices.${word} }
      }
      context Job {
        id JobId: UUID
        aggregate ${word} {
          id: JobId
          state ${word}
          create command open(id: JobId) -> ${word} changes id = id
          command ${word}() ${word} -> ${word}
        }
        policy Run when ${word}.Trigger -> ${word}.${word}
      }
    `;
    const formatted = formatDomain(input);
    expect(formatDomain(formatted)).toBe(formatted);
    expect((await check({ 'identifiers.dt': formatted })).diagnostics).toEqual([]);
});

test('groups state pairs by policy and competing command and reports its issuing policies', async () => {
    const { model, diagnostics } = await checkSales(SHIPMENT);
    expect(diagnostics).toEqual([]);
    expect(policyQuestions(model!).filter(({ policy }) => policy === 'Sales.CancelShipment')).toEqual([
        {
            policy: 'Sales.CancelShipment',
            event: 'Sales.OrderCancelled',
            aggregate: 'Sales.Shipment',
            command: 'cancel',
            after: 'dispatch',
            pairs: [
                { from: 'Requested', to: 'Dispatched', acceptedStates: ['Requested', 'Ready'] },
                { from: 'Ready', to: 'Dispatched', acceptedStates: ['Requested', 'Ready'] },
            ],
            emittedBy: [],
            runByPolicies: ['Sales.DispatchShipment'],
            initiator: { aggregate: 'Sales.Shipment', command: 'dispatch' },
            initiatorHasSeveralTriggers: false,
            initiatorPolicies: ['Sales.DispatchShipment'],
            topics: [{ id: 'Sales.OrderCancelled~Sales.Shipment.dispatch' }],
            file: 'sales.dt',
            line: 17,
        },
    ]);
});

const ROUTES = `
  id OrderId: UUID
  event Submitted { orderId: OrderId }
  event Approved { shipmentId: ShipmentId }
  event Override
  aggregate Order {
    id: OrderId
    create command open(id: OrderId) changes id = id
    command submit() emits Submitted
    command approve() emits CarrierReady
    command cancel() emits OrderCancelled
  }
`;
const approve = 'policy ApproveOrder when Submitted -> Order.approve';

test.each([
    ['direct', '', 'Shipment', 'dispatch'],
    ['one hop', 'policy DispatchShipment when CarrierReady -> Shipment.dispatch', 'Order', 'approve'],
    ['two hops', `policy DispatchShipment when CarrierReady -> Shipment.dispatch\n${approve}`, 'Order', 'submit'],
    [
        'two policies',
        'policy DispatchShipment when CarrierReady -> Shipment.dispatch\npolicy OverrideDispatch when Override -> Shipment.dispatch',
        'Shipment',
        'dispatch',
    ],
    ['two emitters', 'policy DispatchShipment when CarrierReady -> Shipment.dispatch\n', 'Shipment', 'dispatch'],
    ['cycle', 'policy DispatchShipment when CarrierReady -> Shipment.dispatch\npolicy ApproveOnDispatch when Approved -> Order.approve', 'Order', 'approve'],
])('traces the competing command through %s', async (route, policies, aggregate, command) => {
    let source = SHIPMENT.replace('  policy DispatchShipment when CarrierReady -> Shipment.dispatch', policies)
        .replace('event OrderCancelled', 'event OrderCancelled { orderId: OrderId }')
        .replace('event CarrierReady', 'event CarrierReady { orderId: OrderId }');
    let routes = ROUTES;
    if (route === 'two emitters') routes = routes.replace('command submit() emits Submitted', 'command submit() emits CarrierReady');
    if (route === 'cycle') source = source.replace('-> Dispatched\n', '-> Dispatched emits Approved\n');
    const { model, diagnostics } = await checkSales(source + routes);
    expect(diagnostics).toEqual([]);
    const question = policyQuestions(model!).find(({ policy }) => policy === 'Sales.CancelShipment');
    expect(question?.initiator).toEqual({ aggregate: `Sales.${aggregate}`, command });
    expect(question?.topics.map(({ id }) => id)).toEqual([[`Sales.${aggregate}.${command}`, 'Sales.Order.cancel'].sort().join('~')]);
    expect(question?.initiatorHasSeveralTriggers).toBe(route === 'two policies');
    if (route === 'two hops') expect(question?.initiatorPolicies).toEqual(['Sales.DispatchShipment', 'Sales.ApproveOrder']);
    if (route === 'two policies') expect(question?.runByPolicies).toEqual(['Sales.DispatchShipment', 'Sales.OverrideDispatch']);
});

test('traces emitters in kind cases and keeps the same topic ID after moving and reordering declarations', async () => {
    const target = `context Sales { ${SHIPMENT} ${ROUTES} }`;
    const source = `context Carrier {
        id TicketId: UUID
        aggregate Ticket {
            id: TicketId
            state Open
            state Approved
            command approve()
            kind Local {
                create command open(id: TicketId) { outcome opened: -> Open changes id = id }
                on approve { outcome approved: Open -> Approved emits Sales.CarrierReady }
            }
        }
    }`;
    const modelWithKinds = target
        .replace('command approve() emits CarrierReady', 'command approve()')
        .replace('event OrderCancelled', 'event OrderCancelled { orderId: OrderId }')
        .replace('event CarrierReady', 'event CarrierReady { ticketId: Carrier.TicketId }');
    const policy = 'policy CancelShipment when OrderCancelled -> Shipment.cancel';
    const [first, moved] = await Promise.all([
        check({ 'sales.dt': modelWithKinds, 'carrier.dt': source }),
        check({ 'moved-carrier.dt': source, 'moved-sales.dt': modelWithKinds.replace(policy, '').replace('context Sales {', `context Sales { ${policy}\n`) }),
    ]);
    for (const { model, diagnostics } of [first, moved]) {
        expect(diagnostics).toEqual([]);
        const question = policyQuestions(model!).find(({ policy }) => policy === 'Sales.CancelShipment');
        expect(question?.initiator).toEqual({ aggregate: 'Carrier.Ticket', command: 'approve' });
        expect(question?.topics.map(({ id }) => id)).toEqual(['Carrier.Ticket.approve~Sales.Order.cancel']);
    }
});

test('finds emitters across contexts, including named outcomes and kind cases', async () => {
    const { model, diagnostics } = await check({
        'dispatch.dt': `context Sales { ${SHIPMENT.replace('event OrderCancelled', '').replace('when OrderCancelled', 'when Orders.OrderCancelled')} }`,
        'orders.dt': `context Orders {
  id OrderId: UUID
  event OrderCancelled { orderId: OrderId ticketId: Support.TicketId }
  aggregate Order {
    id: OrderId
    create command open(id: OrderId) changes id = id
    command cancel() emits OrderCancelled
  }
}
`,
        'support.dt': `context Support {
  id TicketId: UUID
  aggregate Ticket {
    id: TicketId
    state Open
    state Closed
    command close()
    kind Web {
      create command open(id: TicketId) { outcome opened: -> Open changes id = id }
      on close { outcome cancelled: Open -> Closed emits Orders.OrderCancelled }
    }
    kind Phone {
      create command call(id: TicketId) { outcome opened: -> Open changes id = id }
      on close { outcome closed: Open -> Closed }
      command abandon() { outcome abandoned: Open -> Closed emits Orders.OrderCancelled }
    }
  }
}
`,
    });
    expect(diagnostics).toEqual([]);
    expect(policyQuestions(model!).find(({ policy }) => policy === 'Sales.CancelShipment')?.emittedBy).toEqual([
        { aggregate: 'Orders.Order', command: 'cancel', file: 'orders.dt', line: 7 },
        { aggregate: 'Support.Ticket', command: 'close', file: 'support.dt', line: 7 },
        { aggregate: 'Support.Ticket', command: 'abandon', file: 'support.dt', line: 15 },
    ]);
});

test('uses named outcomes and on cases, including duplicate pairs across kinds', async () => {
    const input = `
      id JobId: UUID
      event Timeout
      aggregate Job {
        id: JobId
        state Queued
        state Held
        state Started
        state Aborted
        command abort()
        command start()
        kind Local {
          create command enqueue(id: JobId) {
            outcome queued: -> Queued changes id = id
          }
          on abort { outcome aborted: Queued -> Aborted }
          on start { outcome started: Queued -> Started }
        }
        kind Remote {
          create command receive(id: JobId) {
            outcome queued: -> Queued changes id = id
          }
          command hold() { outcome held: Queued -> Held }
          on abort {
            outcome aborted: Queued -> Aborted
            outcome abandoned: Held -> Aborted
          }
          on start {
            outcome started: Queued -> Started
            outcome resumed: Held -> Started
          }
        }
      }
      policy AbortOnTimeout when Timeout -> Job.abort
    `;
    const { model, diagnostics } = await checkSales(input);
    expect(diagnostics).toEqual([]);
    const questions = policyQuestions(model!);
    expect(questions).toHaveLength(1);
    expect(questions[0]).toMatchObject({
        after: 'start',
        pairs: [
            { kind: 'Local', from: 'Queued', to: 'Started', acceptedStates: ['Queued'] },
            { kind: 'Remote', from: 'Queued', to: 'Started', acceptedStates: ['Queued', 'Held'] },
            { kind: 'Remote', from: 'Held', to: 'Started', acceptedStates: ['Queued', 'Held'] },
        ],
        runByPolicies: [],
    });
});

const JOB = `
  id JobId: UUID
  event Timeout
  aggregate Job {
    id: JobId
    state Queued
    state Picked
    state Aborted
    command abort()
    kind Local {
      create command enqueue(id: JobId) { outcome queued: -> Queued changes id = id }
      command pick() { outcome picked: Queued -> Picked }
      on abort { outcome aborted: Queued -> Aborted }
    }
    kind Remote {
      create command receive(id: JobId) { outcome queued: -> Queued changes id = id }
      command take() { outcome taken: Queued -> Picked }
      on abort { outcome aborted: Queued | Picked -> Aborted }
    }
  }
`;

test('a state accepted in Remote does not hide an ordering question in Local', async () => {
    const { model, diagnostics } = await checkSales(`${JOB}
      policy AbortOnTimeout when Timeout -> Job.abort {
        after pick: accept "Picked local jobs finish"
      }
    `);
    expect(diagnostics).toEqual([]);
    expect(policyQuestions(model!)).toEqual([
        expect.objectContaining({
            after: 'pick',
            pairs: [{ kind: 'Local', from: 'Queued', to: 'Picked', acceptedStates: ['Queued'] }],
            answer: { kind: 'accept', reason: 'Picked local jobs finish' },
        }),
    ]);
});

test('commands on disjoint kinds cannot compete even when their transitions have the same source', async () => {
    const { model, diagnostics } = await checkSales(`${JOB}
      policy PickOnTimeout when Timeout -> Job.pick
    `);
    expect(diagnostics).toEqual([]);
    expect(policyQuestions(model!).map(({ after }) => after)).toEqual(['abort']);
});

test('skips factories and stateless aggregates', async () => {
    const { model, diagnostics } = await checkSales(`
      id TicketId: UUID
      event Reminder
      aggregate Ticket {
        id: TicketId
        create command open(id: TicketId) changes id = id
        command remind()
      }
      policy Remind when Reminder -> Ticket.remind
      policy Request when Reminder -> Shipment.request
      ${SHIPMENT}
    `);
    expect(diagnostics).toEqual([]);
    expect(policyQuestions(model!).map(({ policy, after }) => [policy, after])).toEqual([
        ['Sales.CancelShipment', 'dispatch'],
        ['Sales.DispatchShipment', 'cancel'],
    ]);
});

test('reads existing answers and leaves other questions unanswered', async () => {
    const { model, diagnostics } = await checkSales(withAnswers('after dispatch: accept "Returns handles this"'));
    expect(diagnostics).toEqual([]);
    const [cancel, dispatch] = policyQuestions(model!);
    expect(cancel?.answer).toEqual({ kind: 'accept', reason: 'Returns handles this' });
    expect(dispatch?.answer).toBeUndefined();
});

test('formats and round-trips a body with all answer forms and keyword commands', async () => {
    const source = `context Sales { policy P when E -> Shipment.cancel{after accept:accept "A" after after :prevent "B" after compensate: compensate by Returns.Handle} }`;
    const formatted = formatDomain(source);
    expect(formatted).toBe(`context Sales {
  policy P when E -> Shipment.cancel {
    after accept: accept "A"
    after after: prevent "B"
    after compensate: compensate by Returns.Handle
  }
}
`);
    expect(formatDomain(formatted)).toBe(formatted);
    const { model } = await check({ 'answers.dt': formatted! });
    expect(policyList(model!)[0]!.policy.answers).toEqual([
        { command: 'accept', resolution: { kind: 'accept', reason: 'A' } },
        { command: 'after', resolution: { kind: 'prevent', reason: 'B' } },
        { command: 'compensate', resolution: { kind: 'compensate', policy: qualifiedName('Returns.Handle') } },
    ]);
});

test('resolves compensation in the same context and across contexts', async () => {
    const local = await checkSales(withAnswers('after dispatch: compensate by DispatchShipment'));
    expect(local.diagnostics).toEqual([]);
    expect(policyQuestions(local.model!)[0]?.answer).toEqual({ kind: 'compensate', policy: qualifiedName('Sales.DispatchShipment') });
    const cross = await check({
        'sales.dt': `context Sales { ${withAnswers('after dispatch: compensate by Returns.Handle')} }`,
        'returns.dt': `context Returns {
          id RecoveryId: UUID
          aggregate Recovery { id: RecoveryId create command open(id: RecoveryId) changes id = id }
          policy Handle when Sales.OrderCancelled -> Recovery.open
        }`,
    });
    expect(cross.diagnostics).toEqual([]);
    expect(policyQuestions(cross.model!)[0]?.answer).toEqual({ kind: 'compensate', policy: qualifiedName('Returns.Handle') });
});

test.each([
    ['after missing: accept "OK"', 'M033', 'error', 'request, ready, dispatch, cancel'],
    ['after dispatch: accept "A" after dispatch: prevent "B"', 'M034', 'error', undefined],
    ['after dispatch: compensate by Missing', 'M035', 'error', 'CancelShipment, DispatchShipment'],
    ['after dispatch: compensate by CancelShipment', 'M035', 'error', 'name another policy'],
    ['after dispatch: accept ""', 'M036', 'error', undefined],
    ['after dispatch: prevent "  "', 'M036', 'error', undefined],
    ['after ready: accept "Still cancellable"', 'M037', 'warning', 'no transition that leaves'],
    ['after cancel: accept "Already cancelled"', 'M037', 'warning', 'delivery concern'],
    ['after request: accept "It is new"', 'M037', 'warning', 'competing command is a create command'],
])('%s reports %s', async (answer, code, severity, hint) => {
    const { diagnostics } = await checkSales(withAnswers(answer));
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ code, severity });
    if (hint) expect(diagnostics[0]?.hint).toContain(hint);
});

test('M037 explains a stateless target', async () => {
    const { diagnostics } = await checkSales(`
      id TicketId: UUID
      event Reminder
      aggregate Ticket {
        id: TicketId
        create command open(id: TicketId) changes id = id
        command remind()
        command close()
      }
      policy Remind when Reminder -> Ticket.remind {
        after close: accept "It is closed"
      }
    `);
    expect(diagnostics).toEqual([expect.objectContaining({ code: 'M037', hint: expect.stringContaining('target aggregate has no states') })]);
});

test('M037 explains an unresolved triggering event', async () => {
    const { diagnostics } = await checkSales(withAnswers('after dispatch: accept "Returns handles this"').replace('when OrderCancelled', 'when Missing'));
    expect(diagnostics.map(({ code }) => code)).toEqual(['M023', 'M037']);
    expect(diagnostics.find(({ code }) => code === 'M037')?.hint).toContain('triggering event does not resolve');
});
