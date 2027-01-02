import { expect, test } from 'bun:test';
import { checkSales } from '../../test-helpers.js';

const model = (body: string, declarations = '') => `
    id InventoryId: UUID
    error Refused
    ${declarations}
    aggregate Inventory {
        id: InventoryId
        quantity: Int
        ${body}
    }
`;
const findings = async (body: string, declarations?: string) =>
    (await checkSales(model(body, declarations))).diagnostics.map(({ code, severity, message, start }) => ({ code, severity, message, start }));

test('locates a contradiction at the requirement that completes it and cites only needed rules', async () => {
    const source = `
        command set(score: Int, enabled: Bool)
            requires unrelated { enabled } else Refused
            requires high { score >= 80 } else Refused
            requires low { score < 80 } else Refused
            changes quantity = score
    `;
    const diagnostics = await findings(source);
    expect(diagnostics).toEqual([
        expect.objectContaining({
            code: 'M064',
            severity: 'error',
            start: { line: 13, column: 28 },
            message: expect.stringContaining("requirement 'low' ('score < 80') because it conflicts with requirement 'high' ('score >= 80')"),
        }),
    ]);
    expect(diagnostics[0]?.message).not.toContain('unrelated');
    expect(diagnostics[0]?.message).toContain("score = 80, enabled = true reaches 'low'");
    expect(diagnostics[0]?.message).not.toContain('before.');
    expect(await findings(source.replace('score < 80', 'score <= 80'))).toEqual([]);
});

test('uses the valid source state and reports only the affected state', async () => {
    const source = `
        initial High
        initial Low
        state High { invariant above { quantity > 10 } }
        state Low
        command set()
            High | Low -> Low
            requires small { quantity <= 10 } else Refused
    `;
    expect(await findings(source)).toEqual([
        expect.objectContaining({
            code: 'M064',
            message: expect.stringContaining("source state 'High' because it conflicts with invariant 'above' of state 'High' ('quantity > 10')"),
        }),
    ]);
    expect(await findings(source.replace('quantity <= 10', 'quantity <= 11'))).toEqual([]);

    expect(
        await findings(`
        initial Low
        initial High
        state Low { reserved: Int }
        state High { reserved: Int invariant above { reserved > 10 } }
        command reset()
            Low | High -> Low
            requires small { reserved <= 10 } else Refused
    `),
    ).toEqual([expect.objectContaining({ code: 'M064', message: expect.stringContaining("source state 'High'") })]);
});

const resume = (merge: string, invariant = '') => `
    hold: String
    initial Plan
    initial Check
    initial Merge
    state Plan
    state Check
    state Merge { ${invariant} }
    command resume() Plan -> Plan, Check -> Check, Merge -> Merge
        requires ordinary {
            match (this) { Plan => true, Check => true, Merge => ${merge} }
        } else Refused
`;

test('leaves a shared requirement alone when it can refuse in one source state', async () => {
    expect(await findings(resume('hold != "stale"'))).toEqual([]);
});

test('reports one warning when a requirement never refuses in any source state', async () => {
    const diagnostics = await findings(resume('hold != "stale"', 'invariant current { hold != "stale" }'));
    expect(diagnostics).toEqual([expect.objectContaining({ code: 'M067', message: expect.stringContaining("never refuses at requirement 'ordinary'") })]);
    expect(diagnostics[0]?.message).not.toContain('in source state');
});

test('leaves a shared requirement alone when a source state is undecidable', async () => {
    expect(await findings(resume('hold.matches("[a-z]+")', 'invariant current { hold == "fresh" }'))).toEqual([]);
});

test('checks common requirements before an on case and includes kind invariants', async () => {
    const source = `
        initial Open
        state Open
        command set(value: Int)
            requires positive { value > 0 } else Refused
        kind Retail {
            invariant small { quantity < 5 }
            on set {
                requires stillPositive { value >= 0 } else Refused
                requires over { quantity >= 5 } else Refused
                outcome kept: Open -> Open
            }
        }
        kind Wholesale {
            on set { outcome kept: Open -> Open }
        }
    `;
    const diagnostics = await findings(source);
    expect(diagnostics.map(({ code }) => code)).toEqual(['M067', 'M064']);
    expect(diagnostics[0]?.message).toContain("never refuses at requirement 'stillPositive' ('value >= 0') because it is ensured by requirement 'positive'");
    expect(diagnostics[1]?.message).toContain("invariant 'small' of kind 'Retail' ('quantity < 5')");
    expect(diagnostics[1]?.message).toContain("value = 1, before.quantity = 0, before.kind = 'Retail'");
    expect(diagnostics[1]?.message).not.toContain('before.state');
    expect(await findings(source.replace('value >= 0', 'value > 5').replace('quantity >= 5', 'quantity >= 4'))).toEqual([]);
});

test('checks a common requirement across kinds and an on requirement across its states', async () => {
    const source = `
        initial Open
        initial Closed
        state Open
        state Closed
        command set()
            requires ordinary { quantity > 0 } else Refused
        kind Retail {
            invariant stock { quantity > 1 }
            on set {
                requires local { match (this) { Open => true, Closed => quantity > 10 } } else Refused
                outcome kept: Open | Closed -> Open
            }
        }
        kind Wholesale {
            on set { outcome kept: Open | Closed -> Open }
        }
    `;
    expect(await findings(source)).toEqual([]);
    const local = await findings(source.replace('quantity > 10', 'quantity > 0'));
    expect(local).toEqual([expect.objectContaining({ code: 'M067', message: expect.stringContaining("never refuses at requirement 'local'") })]);
    const common = await findings(source.replace('kind Wholesale {', 'kind Wholesale { invariant reserve { quantity > 1 }'));
    expect(common).toEqual([expect.objectContaining({ code: 'M067', message: expect.stringContaining("never refuses at requirement 'ordinary'") })]);
});

test('checks create results against aggregate invariants', async () => {
    const source = `
        invariant positive { quantity > 0 }
        create command open(id: InventoryId)
            changes id = id, quantity = 0
    `;
    expect(await findings(source)).toEqual([
        expect.objectContaining({
            code: 'M065',
            severity: 'error',
            message: expect.stringContaining("invariant 'positive' ('quantity > 0') because it conflicts with changes 'quantity = 0'"),
        }),
    ]);
    expect(await findings(source.replace('quantity = 0', 'quantity = 1'))).toEqual([]);
    expect(await findings(source.replace('quantity = 0', 'quantity'))).toEqual([]);
});

test.each([
    ['M065', 'invariant positive { quantity > 0 }', ''],
    ['M066', '', 'ensures { after.quantity > 0 }'],
])('reports %s once across shorthand targets when the same assignment breaks the rule', async (code, invariant, ensures) => {
    const diagnostics = await findings(`
        initial Issued
        initial Paid
        state Issued
        state Paid
        ${invariant}
        command reset() Issued -> Issued, Paid -> Paid
            changes quantity = 0
            ${ensures}
    `);
    expect(diagnostics).toEqual([expect.objectContaining({ code, message: expect.stringContaining("changes 'quantity = 0'") })]);
    expect(diagnostics[0]?.message).not.toMatch(/Issued|Paid/);
});

test('reports a postcondition that requires a field the command clears', async () => {
    const body = `
        note: String?
        command clear() changes note = null
            ensures { after.note != null }
    `;
    expect(await findings(body)).toEqual([
        expect.objectContaining({
            code: 'M066',
            severity: 'error',
            message: expect.stringContaining("conflicts with changes 'note = null'"),
        }),
    ]);
    expect(await findings(body.replace('note = null', 'note'))).toEqual([]);
});

test('reports an aggregate invariant once for a create with several shorthand targets', async () => {
    const diagnostics = await findings(`
        state A
        state B
        invariant positive { quantity > 0 }
        create command open(id: InventoryId) -> A | B changes id = id, quantity = 0
    `);
    expect(diagnostics).toEqual([expect.objectContaining({ code: 'M065', message: expect.stringContaining("invariant 'positive'") })]);
    expect(diagnostics[0]?.message).not.toMatch(/state|\b[AB]\b/);
});

test('names only the failing shorthand source and adds the target when the source is ambiguous', async () => {
    const model = `
        initial Issued
        initial Paid
        initial Deferred
        state Issued { invariant depleted { quantity <= 0 } }
        state Paid
        state Deferred
        state Done { invariant positive { quantity > 0 } }
        command close() Issued -> Done, Paid -> Done, Deferred -> Done
    `;
    const single = await findings(model);
    expect(single).toEqual([expect.objectContaining({ code: 'M065', message: expect.stringContaining("in source state 'Issued' because") })]);
    expect(single[0]?.message).not.toMatch(/Paid|Deferred|target state/);
    const ambiguous = await findings(model.replace('Issued -> Done,', 'Issued -> Done | Paid,'));
    expect(ambiguous).toEqual([
        expect.objectContaining({ code: 'M065', message: expect.stringContaining("in source state 'Issued' and target state 'Done'") }),
    ]);
});

test('reports each independently broken invariant in one result', async () => {
    expect(
        await findings(`
        invariant positive { quantity > 0 }
        invariant atLeastTwo { quantity >= 2 }
        invariant nonnegative { quantity >= 0 }
        command reset() changes quantity = 0
    `),
    ).toEqual([
        expect.objectContaining({ code: 'M065', message: expect.stringContaining("invariant 'positive'") }),
        expect.objectContaining({ code: 'M065', message: expect.stringContaining("invariant 'atLeastTwo'") }),
    ]);
});

test('groups a shared ensures broken by unchanged fields', async () => {
    const diagnostics = await findings(`
        initial Issued
        initial Paid
        state Issued
        state Paid
        invariant empty { quantity <= 0 }
        command reset() Issued -> Issued, Paid -> Paid
            ensures { after.quantity > 0 }
    `);
    expect(diagnostics).toEqual([expect.objectContaining({ code: 'M066', message: expect.stringContaining("'quantity' staying unchanged") })]);
    expect(diagnostics[0]?.message).not.toMatch(/Issued|Paid/);
});

test.each([
    ['M065', 'invariant positive { quantity > 0 }', ''],
    ['M066', '', 'ensures { after.quantity > 0 }'],
])('reports %s once for named outcomes sharing the rule and assignment', async (code, invariant, ensures) => {
    const model = `
        initial Issued
        initial Paid
        state Issued
        state Paid
        ${invariant}
        command reset() {
            outcome resetIssued: Issued -> Issued changes quantity = 0 ${ensures}
            outcome resetPaid: Paid -> Paid changes quantity = 0 ${ensures}
        }
    `;
    const shared = await findings(model);
    expect(shared).toEqual([expect.objectContaining({ code, message: expect.stringContaining("has outcomes 'resetIssued' and 'resetPaid'") })]);
    expect(shared[0]?.message).not.toContain('source state');
    const distinct = await findings(model.replace('Paid -> Paid changes quantity = 0', 'Paid -> Paid changes quantity = -1'));
    expect(distinct).toEqual([
        expect.objectContaining({ code, message: expect.stringContaining("outcome 'resetIssued'") }),
        expect.objectContaining({ code, message: expect.stringContaining("outcome 'resetPaid'") }),
    ]);
});

test('carries fields across transitions and distinguishes kinds and target-only fields', async () => {
    const source = `
        initial Draft
        state Draft
        state Done { invariant positive { quantity > 0 } }
        command finish()
            requires depleted { quantity <= 0 } else Refused
        kind Retail {
            on finish { outcome finished: Draft -> Done }
        }
        kind Wholesale {
            on finish { outcome kept: Draft -> Draft }
        }
    `;
    expect(await findings(source)).toEqual([
        expect.objectContaining({
            code: 'M065',
            message: expect.stringContaining(
                "outcome 'finished' that can never satisfy invariant 'positive' of state 'Done' ('quantity > 0') in kind 'Retail' and source state 'Draft' because it conflicts with 'quantity' staying unchanged and requirement 'depleted'",
            ),
        }),
    ]);
    expect(await findings(source.replace('outcome finished: Draft -> Done', 'outcome finished: Draft -> Done changes quantity'))).toEqual([]);
    expect(
        await findings(
            source.replace('state Done { invariant positive { quantity > 0 } }', 'state Done { reserved: Int? invariant positive { reserved == null } }'),
        ),
    ).toEqual([]);

    expect(
        await findings(`
        initial Draft
        state Draft { reserved: Int invariant start { reserved <= 0 } }
        state Done { reserved: Int invariant finish { reserved > 0 } }
        command finish() Draft -> Done
    `),
    ).toEqual([expect.objectContaining({ code: 'M065', message: expect.stringContaining("'reserved' staying unchanged") })]);
});

test('checks a named create result against the invariant of its own kind', async () => {
    const source = `
        state Draft
        kind Retail {
            invariant positive { quantity > 0 }
            create command open(id: InventoryId) {
                outcome opened: -> Draft
                    changes id = id, quantity = 0
            }
        }
    `;
    expect(await findings(source)).toEqual([
        expect.objectContaining({ code: 'M065', message: expect.stringContaining("invariant 'positive' of kind 'Retail' ('quantity > 0')") }),
    ]);
    expect(await findings(source.replace('quantity = 0', 'quantity = 1'))).toEqual([]);
});

test('checks ensures with computed changes and before, while ignoring an unspecified value', async () => {
    const source = `
        command decrement(step: Int)
            requires positive { step > 0 } else Refused
            requires empty { quantity <= 0 } else Refused
            changes quantity = before.quantity - 1
            ensures { after.quantity >= step }
    `;
    expect(await findings(source)).toEqual([
        expect.objectContaining({
            code: 'M066',
            severity: 'error',
            message: expect.stringContaining(
                "ensures 'after.quantity >= step' because it conflicts with changes 'quantity = before.quantity - 1' and requirement 'positive' ('step > 0') and requirement 'empty' ('quantity <= 0')",
            ),
        }),
    ]);
    expect(await findings(source.replace('quantity = before.quantity - 1', 'quantity'))).toEqual([]);
    expect(await findings(source.replace('after.quantity >= step', 'after.quantity < step'))).toEqual([]);
    expect(
        await findings(`
        command set(step: Int)
            requires positive { step > 0 } else Refused
            changes quantity = step + 1
            ensures { after.quantity <= 1 }
    `),
    ).toEqual([expect.objectContaining({ code: 'M066' })]);
});

test('keeps the contents of emitted events unknown', async () => {
    expect(
        await findings(
            `
        command set(step: Int)
            changes quantity = step
            emits Updated
            ensures { emitted.Updated.value > after.quantity }
    `,
            'event Updated { id: InventoryId value: Int }',
        ),
    ).toEqual([]);
});

test('uses primitive constraints and optional values jointly with earlier rules', async () => {
    const source = `
        command set(value: Natural?)
            requires supplied { value != null } else Refused
            requires decreasing { value == null || value < 0 } else Refused
    `;
    const diagnostics = await findings(source, 'primitive Natural: Int { value >= 0 }');
    expect(diagnostics.filter(({ code }) => code === 'M064')).toEqual([
        expect.objectContaining({ message: expect.stringContaining("constraint 'value >= 0' of 'Natural' and requirement 'supplied' ('value != null')") }),
    ]);
    expect((await findings(source.replace('value < 0', 'value > 0'), 'primitive Natural: Int { value >= 0 }')).filter(({ code }) => code === 'M064')).toEqual(
        [],
    );
});

test('passes the actual frame to functions and handles first and match', async () => {
    const source = `
        initial Draft
        initial Ready
        state Draft { reserve: Int invariant full { reserve >= 10 } }
        state Ready
        command finish(limit: Int)
            Draft | Ready -> Ready
            requires small { limit <= 10 } else Refused
            requires qualifies { qualify(this, limit) } else Refused
    `;
    const fn = `
        function qualify(inventory: Inventory, limit: Int): Bool {
            match (inventory) {
                Draft { reserve } => first { reserve >= limit => false, else => true },
                Ready => limit != 0
            }
        }
    `;
    expect(await findings(source, fn)).toEqual([
        expect.objectContaining({
            code: 'M064',
            message: expect.stringContaining(
                "source state 'Draft' because it conflicts with invariant 'full' of state 'Draft' ('reserve >= 10') and requirement 'small'",
            ),
        }),
    ]);
    expect(await findings(source.replace('limit <= 10', 'limit <= 11'), fn)).toEqual([]);
});

const choices = (accept: string, reject: string, req = '') => `
    initial Open
    state Open
    state Done
    command rate(score: Int) {
        ${req}
        outcome accept: Open -> Done select { ${accept} }
        outcome reject: Open -> Open ${reject}
    }
`;

test('reports a verified overlap or gap at the boundary only when requirements admit it', async () => {
    const overlap = choices('score >= 80', 'select { score <= 80 }');
    const gap = choices('score > 80', 'select { score < 80 }');
    expect(await findings(overlap)).toEqual([expect.objectContaining({ code: 'M068', severity: 'warning', message: expect.stringContaining('score = 80') })]);
    expect(await findings(gap)).toEqual([
        expect.objectContaining({ code: 'M069', severity: 'warning', message: expect.stringContaining('selects no outcome') }),
    ]);
    for (const source of [overlap, gap]) {
        expect(
            await findings(source.replace('command rate(score: Int) {', 'command rate(score: Int) { requires outside { score != 80 } else Refused')),
        ).toEqual([]);
    }
    expect(await findings(choices('score >= 80', 'select { score < 80 }'))).toEqual([]);
});

test.each([
    ['M068', 'score >= 80', 'score <= 80'],
    ['M069', 'score > 80', 'score < 80'],
])('reports %s with unrelated temporal and value-object inputs', async (code, accepts, rejects) => {
    const source = `
        createdAt: Timestamp
        openedOn: Date
        window: Period
        ${choices(accepts, `select { ${rejects} }`).replace('score: Int', 'score: Int, ratedAt: Timestamp, period: Period')}
    `;
    const diagnostics = await findings(source, 'value Period { start: Int end: Int invariant positive { start > 0 } invariant ordered { start <= end } }');
    expect(diagnostics).toEqual([expect.objectContaining({ code })]);
    const message = diagnostics[0]?.message;
    expect(message).toContain('score = 80');
    for (const unused of ['ratedAt', 'before.id', 'before.state', 'before.createdAt', 'before.openedOn', 'period.', 'before.window']) {
        expect(message).not.toContain(unused);
    }
});

test('shows the read inputs in order and distinguishes the source only when it varies', async () => {
    const source = `
        window: Period
        initial Open
        initial Closed
        state Open
        state Closed
        state Done
        command rate(score: Int, cap: Period) {
            outcome accept: Open -> Done select { score >= cap.end && quantity >= window.start }
            outcome reject: Open -> Open select { score <= cap.end && quantity <= window.start }
            outcome resume: Closed -> Open
        }
    `;
    const diagnostics = await findings(source, 'value Period { start: Int end: Int }');
    expect(diagnostics).toContainEqual(
        expect.objectContaining({
            code: 'M068',
            message: expect.stringContaining("score = 0, cap.end = 0, before.quantity = 0, before.window.start = 0, before.state = 'Open'"),
        }),
    );
    const witness = diagnostics.find(({ code }) => code === 'M068')?.message;
    expect(witness).not.toContain('cap.start =');
    expect(witness).not.toContain('before.window.end =');
});

test('uses invariants of input value objects when they are present', async () => {
    const period = 'value Period { start: Int end: Int invariant ordered { start <= end } }';
    const source = `
        window: Period
        command submit(period: Period)
            requires ordered { window.start <= window.end } else Refused
            requires reversed { period.start > period.end } else Refused
    `;
    expect(await findings(source, period)).toEqual([
        expect.objectContaining({ code: 'M067', message: expect.stringContaining("invariant 'ordered' of 'Period' ('start <= end')") }),
        expect.objectContaining({ code: 'M064', message: expect.stringContaining("invariant 'ordered' of 'Period' ('start <= end')") }),
    ]);
    expect(
        await findings(
            source.replace('window.start <= window.end', 'window.start < window.end').replace('period.start > period.end', 'period.start < period.end'),
            period,
        ),
    ).toEqual([]);
    const optional = `
        command submit(period: Period?)
            requires missingOrReversed { period == null || period.start > period.end } else Refused
    `;
    expect(await findings(optional, period)).toEqual([]);
    expect(await findings(optional.replace('period == null ||', 'period != null &&'), period)).toEqual([expect.objectContaining({ code: 'M064' })]);
});

test('omits a witness when lowering an input type constraint is cut short', async () => {
    const source = choices('score >= 80', 'select { score <= 80 }').replace('score: Int', 'score: Int, code: RatingCode');
    expect(await findings(source, 'primitive RatingCode: String { value == "AAA" }')).toEqual([
        expect.objectContaining({ code: 'M068', message: expect.stringContaining('score = 80') }),
    ]);
    const constraint = Array.from({ length: 270 }, (_, i) => `value == "Code${i}"`).join(' || ');
    expect(await findings(source, `primitive RatingCode: String { ${constraint} }`)).toEqual([]);
});

test('reports a dead outcome only when it cannot be selected from any of its source states', async () => {
    const source = `
        initial Open
        initial Closed
        initial Waiting
        state Open { invariant small { quantity <= 80 } }
        state Closed { invariant capped { quantity <= 81 } }
        state Waiting
        state Done
        command rate() {
            outcome accept: Open | Closed -> Done select { quantity > 80 }
            outcome reject: Open | Closed -> Done select { quantity <= 80 }
            outcome resume: Waiting -> Done
        }
    `;
    expect(await findings(source)).toEqual([]);
    const dead = await findings(source.replace('quantity <= 81', 'quantity <= 80'));
    expect(dead).toEqual([expect.objectContaining({ code: 'M067', message: expect.stringContaining("can never select outcome 'accept'") })]);
    expect(dead[0]?.message).not.toContain('in source state');
});

test('reports a selector that no admitted input can satisfy', async () => {
    const source = choices('score > 80', 'select { score <= 80 }', 'requires capped { score <= 80 } else Refused');
    expect(await findings(source)).toEqual([
        expect.objectContaining({
            code: 'M067',
            message: expect.stringContaining(
                "can never select outcome 'accept' with select of 'accept' ('score > 80') because it conflicts with requirement 'capped'",
            ),
        }),
    ]);
    expect(await findings(source.replace('requires capped { score <= 80 }', 'requires capped { score <= 81 }'))).toEqual([]);
});

test('uses selection as a premise for result contracts and keeps different source states separate', async () => {
    const source = `
        initial Open
        initial Closed
        state Open
        state Closed
        state Done { invariant positive { quantity > 0 } }
        command finish(score: Int) {
            outcome stop: Open -> Done select { score <= 0 } changes quantity = score
            outcome keep: Open -> Open select { score > 0 }
            outcome resume: Closed -> Open
        }
    `;
    expect(await findings(source)).toEqual([expect.objectContaining({ code: 'M065', message: expect.stringContaining("select of 'stop' ('score <= 0')") })]);
    expect(await findings(source.replace('quantity = score', 'quantity = 1'))).toEqual([]);
});

test('uses the exclusive choice path when checking a result', async () => {
    const source = `
        initial Open
        state Open
        state Done
        command finish(score: Int) {
            outcome stop: Open -> Done select { score >= 0 }
                changes quantity = score
                ensures { after.quantity < 2 }
            outcome keep: Open -> Open select { score < 2 }
        }
    `;
    expect(await findings(source)).toEqual([
        expect.objectContaining({ code: 'M066', message: expect.stringContaining("select of 'keep' ('score < 2') being false") }),
        expect.objectContaining({ code: 'M068' }),
    ]);
    expect(await findings(source.replace('after.quantity < 2', 'after.quantity < 3'))).toEqual([expect.objectContaining({ code: 'M068' })]);
});

test('uses collection bounds as premises and verifies an empty list in a witness', async () => {
    const bounded = `
        command restock(additions: Int[1..2])
            requires large { additions.length > 2 } else Refused
    `;
    expect(await findings(bounded)).toEqual([expect.objectContaining({ code: 'M064', message: expect.stringContaining("multiplicity of 'additions'") })]);
    expect(await findings(bounded.replace('length > 2', 'length >= 2'))).toEqual([]);
    expect(
        await findings(`
        reserved: Int[0..*]
        ${choices('score >= 80 && reserved.length == 0', 'select { score <= 80 }', 'requires empty { reserved.length == 0 } else Refused')}
    `),
    ).toEqual([expect.objectContaining({ code: 'M068', message: expect.stringContaining('before.reserved = []') })]);
});

test('does not assume unexpressed requirements, invariants, or selectors for witnesses', async () => {
    const openChoice = 'select "external" @externalCheck("evaluated by the caller")';
    expect(
        await findings(choices('score >= 80', 'select { score <= 80 }', 'requires permission "allow" @externalCheck("caller decides") else Refused')),
    ).toEqual([]);
    expect(await findings(choices('score > 80', openChoice))).toEqual([]);
    expect(await findings(`invariant certified "valid" @externalCheck("caller decides") ${choices('score > 80', 'select { score < 80 }')}`)).toEqual([]);
    const declared = await findings(choices('score >= 80', 'select { score <= 80 }', 'requires permission "allow" else Refused'));
    expect(declared.some(({ code }) => code === 'M068')).toBe(false);
    const refused = await findings(`
        command set(value: Int)
            requires permission "allow" @externalCheck("caller decides") else Refused
            requires positive { value > 0 } else Refused
            requires negative { value < 0 } else Refused
    `);
    expect(refused).toEqual([expect.objectContaining({ code: 'M064' })]);
    expect(refused[0]?.message).not.toContain('reaches');
});

test('keeps the original expression and type diagnostics without a command duplicate', async () => {
    expect(
        await findings(`
        command set(value: Int)
            requires either { value >= 0 || value < 0 } else Refused
            requires impossible { value > 1 && value <= 1 } else Refused
    `),
    ).toEqual([expect.objectContaining({ code: 'M062' }), expect.objectContaining({ code: 'M062' })]);
    expect(
        await findings(`
        invariant positive { quantity > 0 }
        invariant negative { quantity < 0 }
        create command open(id: InventoryId) changes id = id, quantity = 1
    `),
    ).toEqual([expect.objectContaining({ code: 'M061' })]);
});
