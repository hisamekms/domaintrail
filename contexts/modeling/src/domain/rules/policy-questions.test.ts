import { expect, test } from 'bun:test';
import { check, checkSales } from '../../test-helpers.js';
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

test('groups state pairs by policy and competing command and reports its issuing policies', async () => {
    const { model, diagnostics } = await checkSales(SHIPMENT);
    expect(diagnostics).toEqual([]);
    expect(policyQuestions(model!).filter(({ policy }) => policy === 'Sales.CancelShipment')).toMatchObject([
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
    for (const { paths } of question!.findings) {
        expect(paths[0].initiator.id).toBe(`Sales.${aggregate}:${command}`);
        expect(new Set(paths.map(({ initiator }) => initiator.id)).size).toBe(paths.length);
        if (aggregate === 'Shipment') expect(paths.map(({ kind, edges }) => [kind, edges.length])).toEqual([['direct', 0]]);
    }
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
    const question = policyQuestions(model!).find(({ policy }) => policy === 'Sales.CancelShipment')!;
    expect(question.emittedBy).toEqual([
        { aggregate: 'Orders.Order', command: 'cancel', file: 'orders.dt', line: 7 },
        { aggregate: 'Support.Ticket', command: 'close', file: 'support.dt', line: 7 },
        { aggregate: 'Support.Ticket', command: 'abandon', file: 'support.dt', line: 15 },
    ]);
    expect(question.findings.filter(({ competing }) => competing.from === 'Requested').map(({ edge }) => edge.emissions)).toMatchObject([
        [{ id: 'Orders.Order:cancel' }],
        [{ id: 'Support.Ticket:close', outcome: 'cancelled', from: 'Open', to: 'Closed', kind: 'Web' }],
        [{ id: 'Support.Ticket:abandon', outcome: 'abandoned', from: 'Open', to: 'Closed', kind: 'Phone' }],
    ]);
    expect(new Set(question.findings.map(({ id }) => id)).size).toBe(6);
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
    const findings = questions[0].findings;
    expect(findings).toHaveLength(2);
    expect(findings[0].transitions.map(({ kind }) => kind)).toEqual(['Local', 'Remote']);
    expect(findings[0].paths).toHaveLength(1);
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
      policy AbortOnTimeout when Timeout -> Job.abort
    `);
    expect(diagnostics).toEqual([]);
    expect(policyQuestions(model!)).toEqual([
        expect.objectContaining({
            after: 'pick',
            pairs: [{ kind: 'Local', from: 'Queued', to: 'Picked', acceptedStates: ['Queued'] }],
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

test('rejects a policy body', async () => {
    const { diagnostics } = await checkSales(SHIPMENT.replace('Shipment.cancel\n', 'Shipment.cancel { after dispatch: accept "OK" }\n'));
    expect(diagnostics).toContainEqual(expect.objectContaining({ code: 'SYNTAX' }));
});
