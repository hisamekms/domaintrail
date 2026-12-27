// The generator's check of the `.dt` sources (M011), as the project analysis runs it.
import { describe, expect, test } from 'bun:test';
import { checkSales, only } from '../test-helpers.js';

const ORDER = `
  id OrderId: UUID
  id LineId: UUID
  aggregate Order {
    id: OrderId
    owns lines: Line[0..*]
    state Draft
    state Done { doneAt: Timestamp }
    command finish(at: Timestamp) Draft -> Done changes doneAt
  }
  entity Line { id: LineId  quantity: Int }
`;

describe('generated TypeScript names (M011)', () => {
    test('enum value lists and guards collide with model elements and generated functions', async () => {
        const a = await checkSales('enum Action { A } value ActionValues function isAction(): Bool { true }');
        expect(only(a, 'M011').map((d) => d.message)).toEqual([
            "Generated TypeScript name 'ActionValues' for value object 'ActionValues' collides with the value list of enum 'Action'.",
            "Generated TypeScript name 'isAction' for function 'isAction' collides with the type guard of enum 'Action'.",
        ]);
    });

    test('an enum guard collides with an aggregate kind guard', async () => {
        const a = await checkSales(`
            enum StoreSite { A }
            id SiteId: UUID
            aggregate Site {
                id: SiteId
                state Open
                kind Store { initial Open capacity: Int }
            }
        `);
        expect(only(a, 'M011').map((d) => d.message)).toContain(
            "Generated TypeScript name 'isStoreSite' for the guard of kind 'Site.Store' collides with the type guard of enum 'StoreSite'.",
        );
    });

    test('collision with the command error catalog', async () => {
        const a = await checkSales(`${ORDER} value commandErrors`);
        expect(only(a, 'M011').map((d) => d.message)).toEqual([
            "Generated TypeScript name 'commandErrors' for the command error catalog collides with value object 'commandErrors'.",
        ]);
    });
    test('collisions with the rule refusal and reaction exports', async () => {
        const names = ['RuleRefused', 'commandRuleRefusals', 'ruleRefused', 'reactionCommands'];
        const a = await checkSales(`${ORDER} value FinishOrderRuleRefusal ${names.map((name) => `value ${name}`).join(' ')}`);
        expect(only(a, 'M011').map((d) => /Generated TypeScript name '([^']+)'/.exec(d.message)?.[1])).toEqual(expect.arrayContaining(names));
        expect(only(a, 'M011')).toHaveLength(names.length);
    });
    test('a refusal alias collides when the command can violate a rule', async () => {
        const a = await checkSales(`${ORDER}
            id ReceiptId: UUID
            aggregate Receipt { id: ReceiptId references order: OrderId -> Order unique }
            rule NoFinishWithReceipt "A finished order has no receipt" {
                for o: Order, r: Receipt? by order
                never (o is Done && r != null)
            }
            value FinishOrderRuleRefusal
        `);
        expect(a.diagnostics).toEqual([
            expect.objectContaining({
                code: 'M011',
                message: expect.stringContaining("Generated TypeScript name 'FinishOrderRuleRefusal'"),
            }),
        ]);
    });
    test('collision with the check of the postconditions of a command', async () => {
        const a = await checkSales(`${ORDER} value checkFinishOrderEnsures`);
        expect(only(a, 'M011').map((d) => d.message)).toEqual([
            "Generated TypeScript name 'checkFinishOrderEnsures' for value object 'checkFinishOrderEnsures' collides with the check of the postconditions of 'Order.finish'.",
        ]);
    });
    test('the command type name has its own suffix', async () => {
        const a = await checkSales(`${ORDER} value FinishOrder`);
        expect(only(a, 'M011')).toEqual([]);
    });

    test('Verify and ChoiceVerifier are no longer reserved runtime names', async () => {
        const a = await checkSales(`${ORDER} value Verify value ChoiceVerifier`);
        expect(only(a, 'M011')).toEqual([]);
    });

    test('the internal match failure helper is a reserved runtime name', async () => {
        const a = await checkSales('value unexpectedMatch');
        expect(only(a, 'M011').map((d) => d.message)).toEqual([
            "Generated TypeScript name 'unexpectedMatch' for value object 'unexpectedMatch' collides with the domaintrail runtime.",
        ]);
    });

    test('a command may share its name with a state and with a kind', async () => {
        // `draft` → `DraftRotation` (the stem) is the state type, `pilot` → `PilotRotation` the kind type
        const a = await checkSales(`
  id RotationId: UUID
  aggregate Rotation {
    id: RotationId
    state Draft
    state Open
    kind Pilot {
      create command start(id: RotationId) { outcome started: -> Open changes id = id }
      command pilot() { outcome piloted: Open -> Draft }
    }
    command draft() { outcome drafted: Open -> Draft }
  }
`);
        expect(a.diagnostics).toEqual([]);
    });

    test('collision with the decision of a command, and with the shape of an aggregate', async () => {
        const a = await checkSales(`${ORDER} value FinishOrderDecision value OrderShape`);
        expect(only(a, 'M011').map((d) => d.message)).toEqual([
            "Generated TypeScript name 'FinishOrderDecision' for value object 'FinishOrderDecision' collides with the decision of 'Order.finish'.",
            "Generated TypeScript name 'OrderShape' for value object 'OrderShape' collides with the shape of 'Order'.",
        ]);
    });

    test('collision with the parameters object of a command; a command without parameters has none', async () => {
        const a = await checkSales(
            `${ORDER.replace('Draft -> Done', 'Draft -> Done\n    command archive() Done -> Done')} value FinishOrderParams value ArchiveOrderParams`,
        );
        expect(only(a, 'M011').map((d) => d.message)).toEqual([
            "Generated TypeScript name 'FinishOrderParams' for value object 'FinishOrderParams' collides with the parameters of 'Order.finish'.",
        ]);
    });

    test('reserved discriminant and parameter names', async () => {
        const a = await checkSales(`${ORDER.replace('finish(at: Timestamp)', 'finish(order: Timestamp, default: Int)')} event E { type: String }`);
        expect(only(a, 'M011').map((d) => d.message)).toEqual([
            "Parameter 'order' of FinishOrderCommand collides with the aggregate parameter 'order'.",
            "Parameter name 'default' is a reserved word in TypeScript.",
            "Field 'type' is reserved for the discriminant of generated event types.",
        ]);
    });
});
