import * as posix from 'node:path/posix';
import type {
    AggregateModel,
    CommandModel,
    DomainModel,
    ElementModel,
    ExprModel,
    FieldModel,
    InvariantModel,
    OutcomeModel,
    PolicyElement,
    SemanticIR,
} from '@domaintrail/modeling';
import {
    exprModelIndex,
    ruleClauseId,
    fieldBounds,
    applicableOutcomes,
    BINARY_OP_TEXT,
    commandKinds,
    contextNames,
    elementOf,
    elementsIn,
    invariantsOf,
    hasExternalCheck,
    kindCase,
    outcomesOfCommand,
    validStatesFor,
} from '@domaintrail/modeling';
import { comparisonValues, inputComparisons, type InputPath } from './comparison-inputs.js';
import { hasEnsuresCheck, hasProposedFields, postconditionIds, postconditionIdsByOutcome, type DomainPrimitive } from './checks.js';
import { correlationLookups, factoryParameterNames, type CorrelationLookup } from './correlations.js';
import {
    aggregateInvariants,
    checkName,
    checkWithName,
    declaredChecksName,
    declaredRequiresName,
    hasDeclared,
    primitiveInvariantNames,
    primitiveInvariants,
    quote,
    requiresName,
    requiresWithName,
    unionInvariants,
} from './checks.js';
import {
    KIND_TAG,
    aggregateParamName,
    choiceCheckName,
    commandStem,
    commandTypeName,
    paramsTypeName,
    canName,
    requiresCheckName,
    ensuresName,
    commandsInterfaceName,
    kindTypeName,
    makeTypeName,
    pairTypeName,
    policyHandlersName,
    correlationsName,
    stateTypeName,
    ruleDescriptorName,
    proposedFieldName,
} from './naming.js';
import { emittedModule, type ModuleChunk } from './export-metadata.js';
import { allowCommand, generatedRules, scenarioCommandSources, type ruleGeneration } from './rules.js';
import type { PolicyMode, Runner } from './config.js';
import type { GeneratedFile } from './typescript.js';
// the version of domaintrail, which the generated tests state (outside the package: the root package is domaintrail)
import { version as VERSION } from '../../../../package.json' with { type: 'json' };

export interface TestsOptions {
    /** Directory of the test modules (`/`-separated, relative to the output root). */
    dir: string;
    runner?: Runner;
    /** Contexts opting into generated rule scenarios. */
    ruleContexts?: readonly string[] | undefined;
    /** The mode of each context's policies (absent: `optional`); `required` adds `policies` to `contract(impl)`. */
    policies?: Readonly<Record<string, PolicyMode>>;
    /** The directory of the test modules of the contexts written elsewhere than `dir` (into another package), by context. */
    dirs?: Readonly<Record<string, string>>;
    /**
     * The modules of the contexts written into another package (`generate.ts.contexts.<Ctx>.module`): the tests of
     * another directory import their tests from `<module>/tests` (ADR 0028).
     */
    modules?: Readonly<Record<string, string>>;
    /** How deep values of recursive types go (absent: `DEFAULT_MAX_RECURSION_DEPTH`). */
    maxRecursionDepth?: number;
    /** Per type, by qualified name: its own `maxRecursionDepth`. */
    types?: TypeTestsOptions;
}

/** The generic helpers of the tests, the same for every model: shipped with domaintrail (ADR 0028, decision 5). */
const TESTING = 'domaintrail/testing';

const hasReference = (text: string, name: string): boolean => new RegExp(`\\b${name}\\.`).test(text);
const runtimeOf = (module: string): string => module.replace(/[^/]+\.js$/, '_runtime.js');
const runtimeTypesIn = (text: string): string[] =>
    ['Decimal', 'Timestamp', 'PlainDate', 'PlainTime', 'PlainYearMonth', 'PlainDateTime', 'ZonedDateTime', 'TimeZone'].filter((t) => text.includes(`<${t}>`));

const RUNNER_MODULES: Record<Runner, string> = {
    bun: 'bun:test',
    vitest: 'vitest',
    jest: '@jest/globals',
    node: 'node:test',
};

function adapter(header: string, runner: Runner): string {
    const after = runner === 'node' ? 'after' : 'afterAll';
    const todo = runner === 'node' ? `test(c.name, { todo: true })` : `test.todo(c.name)`;
    // not at the start of a line of this file, which the architecture test would read as an import of this module
    const imports = [`import { ${after}, describe, test } from '${RUNNER_MODULES[runner]}';`, `import { isSuite, type Suite } from '${TESTING}';`];
    return `${header}
${imports.join('\n')}

/** Registers the cases of a generated suite with ${runner === 'node' ? 'node:test' : runner}: a \`describe\` per suite, a test per case. */
export function register(suite: Suite): void {
    registerSuite(suite, suite.name, new Set(), true);
}

function registerSuite(suite: Suite, name: string, reports: Set<() => void>, root = false): void {
    describe(suite.name, () => {
        for (const c of suite.children) {
            if (isSuite(c)) registerSuite(c, name + ' > ' + c.name, reports);
            else if (c.skip) {
                console.warn('[unsupported] ' + name + ' > ' + c.name + ': ' + c.skip.split('\\n', 1)[0]);
                test.skip(c.name, () => c.run());
            }
            else if (c.todo) ${todo};
            else if (c.unsupportedReason) test(c.name, async () => {
                await c.run();
                const reason = c.unsupportedReason?.();
                if (reason) console.warn('[unsupported] ' + name + ' > ' + c.name + ': ' + reason);
            });
            else test(c.name, () => {
                if (c.commandAcceptance) reports.add(c.commandAcceptance);
                return c.run();
            });
        }
        if (root) ${after}(() => {
            for (const report of reports) report();
        });
    });
}
`;
}

/** `generate.ts.tests.maxRecursionDepth` when not configured: a binary tree of depth 4 has at most 15 nodes. */
export const DEFAULT_MAX_RECURSION_DEPTH = 4;

/** The per-type settings of the contract tests (`generate.ts.tests.types`), by qualified type name. */
export type TypeTestsOptions = Readonly<Record<string, { readonly maxRecursionDepth?: number }>>;

/**
 * Types on one cycle of field types (M012 lets value objects and unions be recursive), whose arbitraries are defined
 * together (ADR 0028, decision 8).
 */
export interface Cycle {
    /** Its first type in declaration order (qualified), which names it. */
    readonly id: string;
    /** Its types, qualified, in declaration order (possibly of several contexts). */
    readonly members: readonly string[];
    /** The greatest depth its types ask for (`types.<T>.maxRecursionDepth`, else `maxRecursionDepth`). */
    readonly maxRecursionDepth: number;
    /** Per union of the cycle, the variant drawn once the depth is reached: one whose values end the cycle. */
    readonly ending: ReadonlyMap<string, string>;
}

/**
 * The cycles of the model's types, by each of their types (qualified names). A cycle uses the greatest of the depths
 * of its types: a per-type setting asks to reach at least that depth.
 */
export function recursiveCycles(
    model: DomainModel,
    ir: SemanticIR,
    maxRecursionDepth: number = DEFAULT_MAX_RECURSION_DEPTH,
    types: TypeTestsOptions = {},
): Map<string, Cycle> {
    const out = new Map<string, Cycle>();
    for (const source of ir.cycles) {
        const members = source.members.map((id) => elementOf(model, id)!.id);
        const ending = new Map(source.ending.map(({ union, variant }) => [elementOf(model, union)!.id, variant]));
        const depth = Math.max(...members.map((id) => types[id]?.maxRecursionDepth ?? maxRecursionDepth));
        const cycle: Cycle = { id: members[0], members, maxRecursionDepth: depth, ending };
        for (const id of members) out.set(id, cycle);
    }
    return out;
}

/**
 * The warnings of `dt generate ts` about the contract tests: a type in `generate.ts.tests.types` that is on no cycle,
 * whose `maxRecursionDepth` is then unused (a name that is no type of the model is a configuration error).
 */
export function testsWarnings(model: DomainModel, ir: SemanticIR, types: TypeTestsOptions = {}): string[] {
    const cycles = recursiveCycles(model, ir);
    const unused = Object.keys(types).filter((t) => elementOf(model, t) && !cycles.has(t));
    return unused.map((t) => `'generate.ts.tests.types' names '${t}', which is not a recursive type: its 'maxRecursionDepth' is not used.`);
}

/**
 * The contract tests (ADR 0020): per context a module with fast-check arbitraries of its types and `contract(impl)`,
 * the runner-agnostic suite, an index, and an adapter for the runner if one is configured. The generic helpers are
 * `domaintrail/testing`, which each module imports and, when loaded, checks to be compatible with the version of
 * domaintrail that generated it. `moduleOf(from, ctx)` is the import specifier of a context's module from directory
 * `from`.
 */
export function generateTests(
    model: DomainModel,
    ir: SemanticIR,
    header: string,
    opts: TestsOptions,
    moduleOf: (from: string, ctx: string) => string,
    rules: ReturnType<typeof ruleGeneration>,
): GeneratedFile[] {
    const irIndex = exprModelIndex(ir, model);
    const cycles = recursiveCycles(model, ir, opts.maxRecursionDepth, opts.types);
    const dirOf = (ctx: string): string => posix.normalize(opts.dirs?.[ctx] ?? opts.dir);
    // the tests of a context in another directory, by its package (`<module>/tests`) when configured
    const testsOf = (from: string, ctx: string): string => {
        if (opts.modules?.[ctx]) return `${opts.modules[ctx]}/tests`;
        const rel = posix.relative(from, dirOf(ctx));
        return `${rel === '..' || rel.startsWith('../') ? '' : './'}${rel}/${ctx}.js`;
    };
    const files: GeneratedFile[] = [];
    const names = contextNames(model);
    for (const dir of new Set(names.map(dirOf))) {
        const contexts: string[] = names.filter((c) => dirOf(c) === dir);
        const emitted = contexts.map((ctx) =>
            new TestsEmitter(
                model,
                irIndex,
                ctx,
                header,
                (c) => moduleOf(dir, c),
                opts.policies?.[ctx] === 'required',
                cycles,
                (c) => contexts.includes(c),
                opts.ruleContexts?.includes(ctx) ? ruleScenarios(model, ctx, rules.items, opts.policies) : [],
            ).emit(),
        );
        for (const { helper } of emitted) {
            files.push({ path: posix.join(dir, `${helper.context}.ts`), ...helper });
        }
        // Keep the option types and the lazy factories together. Factories in the same directory can call one
        // another (including for recursive types) without either context's public helper importing the other.
        const inputs = emitted.map(({ inputs }) => inputs).join('\n');
        const runtimeTypes = [...new Set(emitted.flatMap((entry) => entry.runtimeTypes))];
        const domainImports = names.flatMap((ctx) => {
            const own = emitted.find(({ helper }) => helper.context === ctx);
            const checked = emitted.some((entry) => entry.checked.includes(ctx));
            if (!own?.inputDomain && !checked) return [];
            return [
                `import ${own?.inputDomain === 'value' || checked ? '' : 'type '}* as ${ctx} from '${moduleOf(dir, ctx)}';`,
                ...(checked ? [`export { ${ctx} };`] : []),
            ];
        });
        const shared = [
            header,
            ...(inputs.includes('fc.') ? [`import * as fc from 'fast-check';`] : []),
            `import * as testing from '${TESTING}';`,
            ...(runtimeTypes.length ? [`import type { ${runtimeTypes.join(', ')} } from '${runtimeOf(moduleOf(dir, contexts[0]))}';`] : []),
            ...domainImports,
            ...names
                .filter((ctx) => emitted.some(({ external }) => external.includes(ctx)))
                .map((ctx) => `import * as $${ctx}Tests from '${testsOf(dir, ctx)}';`),
            ...names.filter((ctx) => emitted.some(({ contractExternal }) => contractExternal.includes(ctx))).map((ctx) => `export { $${ctx}Tests };`),
            '',
            `/** Overrides shared by the contexts in this directory. */`,
            `interface $LocalGeneration extends testing.RunOptions {`,
            `    /** Arbitraries replacing the generated ones, by context and type (still filtered by the invariants). */`,
            `    readonly arbitraries?: { ${contexts.map((ctx) => `readonly ${ctx}?: Partial<$${ctx}Arbitraries>`).join('; ')} };`,
            `    /** Checks of the constraints without an expression, by context; those not given are not tested. */`,
            `    readonly declared?: { ${contexts.map((ctx) => `readonly ${ctx}?: $${ctx}DeclaredChecks`).join('; ')} };`,
            `}`,
            '',
            inputs,
        ];
        files.push({ path: posix.join(dir, '_inputs.ts'), content: shared.join('\n'), module: 'tests' });
        if (opts.runner) files.push({ path: posix.join(dir, '_register.ts'), content: adapter(header, opts.runner), module: 'tests' });
        const index = [
            header,
            ...(opts.runner ? [`export { register } from './_register.js';`] : []),
            ...contexts.map((c) => `export * as ${c} from './${c}.js';`),
            '',
        ];
        files.push({ path: posix.join(dir, 'index.ts'), content: index.join('\n'), module: 'tests' });
    }
    return files;
}

/** Builds the context-specific adapter interface and wires the rule descriptors to the shared runner. */
function ruleScenarios(model: DomainModel, ctx: string, items: ReturnType<typeof ruleGeneration>['items'], policies: TestsOptions['policies']): string[] {
    const allRules = generatedRules(model);
    const rules = allRules.filter(({ rule }) => rule.context === ctx);
    if (!rules.length) return [];
    const context = (id: string) => id.slice(0, id.indexOf('.'));
    const reference = ({ rule, clause }: (typeof allRules)[number]) => `${context(rule.id)}.${ruleDescriptorName(rule, clause.form)}`;
    const descriptors = rules.map(reference);
    const familyRoots = new Set(rules.map(({ rule }) => rule.rule.participants[0]?.aggregate));
    const related = allRules.filter(({ rule, clause }) => clause.form !== 'settled' && familyRoots.has(rule.rule.participants[0]?.aggregate));
    const reachable = new Set<string>();
    const commands = new Set<string>();
    const aggregates = new Set(rules.flatMap(({ rule }) => rule.rule.participants.map(({ aggregate }) => String(aggregate))));
    for (const { rule } of related) rule.rule.participants.forEach(({ aggregate }) => aggregates.add(aggregate));
    const scenarioPolicies = new Set<string>();
    for (const { rule, clause } of rules) {
        for (const item of items.get(ruleClauseId(rule.id, clause.form)) ?? []) {
            for (const { command } of [item.first, item.second]) {
                commands.add(command);
            }
            for (const command of [
                item.first.command,
                item.second.command,
                item.targetCommand,
                ...item.pathCommands.slice(1),
                ...(item.repeatedEffect?.map(({ command }) => command) ?? []),
            ]) {
                reachable.add(command);
                aggregates.add(command.slice(0, command.lastIndexOf(':')));
            }
            [item.policy, ...item.pathPolicies, ...(item.repeatedEffect ?? []).flatMap(({ policies }) => policies)].forEach((policy) =>
                scenarioPolicies.add(policy),
            );
        }
    }
    const allows = new Set(related.map(({ rule, clause }) => allowCommand(rule, clause)));
    const policyTargets = Object.fromEntries(
        model.elements.flatMap((element) => {
            if (element.kind !== 'policy') return [];
            const target = `${element.policy.aggregate}:${element.policy.command}`;
            if (!allows.has(target)) return [];
            reachable.add(target);
            aggregates.add(element.policy.aggregate);
            return [[element.id, target]];
        }),
    );
    const catalog = [...reachable].flatMap((id) => {
        const aggregate = elementOf(model, id.slice(0, id.lastIndexOf(':')));
        if (aggregate?.kind !== 'aggregate') return [];
        const command = aggregate.commands.find((candidate) => candidate.id === id);
        return command ? [scenarioEligibility(aggregate, command, context(id))] : [];
    });
    const required = [...scenarioPolicies].filter((policy) => policies?.[policy.slice(0, policy.indexOf('.'))] === 'required');
    const union = (names: Set<string>) => [...names].map(quote).join(' | ') || 'never';
    return [
        `const $ruleScenarios = [${descriptors.join(', ')}] as const;`,
        `const $familyClauses = [${related.map(reference).join(', ')}] as const;`,
        'const $scenarioCommands = {',
        ...catalog,
        '} satisfies Readonly<Record<string, testing.RuleCommandEligibility>>;',
        `export type ScenarioItem = (typeof $ruleScenarios)[number]['items'][number];`,
        `export type ScenarioCommand = ${union(commands)};`,
        `export type ScenarioAggregate = ${union(aggregates)};`,
        '',
        `/** Application adapter for the rule scenarios of ${ctx}. See \`npx dt guide rule-scenarios\`. */`,
        `export interface ScenarioAdapter extends testing.RuleScenarioAdapter<ScenarioItem, ScenarioCommand, ScenarioAggregate> {}`,
        '',
        `/** Register this suite like a generated contract suite. See \`npx dt guide rule-scenarios\`. */`,
        `export function scenarios(adapter: ScenarioAdapter): testing.Suite {`,
        `    return testing.suite('${ctx} rule scenarios', $ruleScenarios.map((rule) => testing.ruleScenarioSuite<ScenarioItem, ScenarioCommand, ScenarioAggregate>(rule, adapter, ${JSON.stringify(required)}, { clauses: $familyClauses, commands: $scenarioCommands, policies: ${JSON.stringify(policyTargets)} })));`,
        '}',
        '',
    ];
}

function scenarioEligibility(aggregate: AggregateModel, command: CommandModel, ctx: string) {
    const { sources, requires, outcomes } = scenarioCommandSources(aggregate, command);
    const requirements = [
        ...command.requires.map((requirement) => ({ requirement, key: requirement.name })),
        ...(!command.legacy
            ? aggregate.kinds.flatMap(({ name: kind }) =>
                  (kindCase(aggregate, kind, command.name)?.requires ?? []).map((requirement) => ({ requirement, key: `${kind}_${requirement.name}` })),
              )
            : []),
    ];
    const external = requirements.filter(({ requirement }) => !requirement.expr);
    const stem = commandStem(aggregate, command);
    // The first external requirement reached is unverifiable in the scenario.
    const check = external.length
        ? `${ctx}.${requiresWithName(stem)}({ ${external.map(({ key }) => `${key}: () => false`).join(', ')} })`
        : `${ctx}.${requiresCheckName(stem)}`;
    const args = [...(!command.factory ? ['pre'] : []), ...(command.params.length ? ['input'] : [])];
    const key = quote(`${aggregate.name}.${command.name}`);
    return [
        `    ${quote(command.id)}: {`,
        `        factory: ${command.factory}, reaction: ${!!command.reaction},`,
        `        sources: ${JSON.stringify(sources)},`,
        `        outcomes: ${JSON.stringify(outcomes)},`,
        `        requires: ${requires}, inputRequired: ${command.params.length > 0},`,
        `        requirements: ${JSON.stringify(requirements.map(({ key, requirement }) => ({ key, error: requirement.error, checkable: !!requirement.expr })))},`,
        `        errors: ${ctx}.commandErrors[${key}], competing: ${ctx}.commandRuleRefusals[${key}],`,
        ...(hasProposedFields(aggregate, command) ? [`        proposed: ${ctx}.${proposedFieldName(stem)},`] : []),
        ...(requirements.length
            ? [
                  `        check: (${args.includes('pre') ? 'pre' : '_pre'}, ${args.includes('input') ? 'input' : '_input'}${requirements.length > 1 ? ', only' : ''}) => {`,
                  `            const check = ${check};`,
                  `            return check(${[...args.map((arg, i) => `${arg} as Parameters<typeof check>[${i}]`), ...(requirements.length > 1 ? ['only'] : [])].join(', ')});`,
                  '        },',
              ]
            : []),
        '    },',
    ].join('\n');
}

/** Bounds read from the invariants of a domain primitive (`value in 1..999`, `length(value) <= 8`, `matches`). */
export function hintsOf(invs: readonly InvariantModel[], irIndex: ReturnType<typeof exprModelIndex>): Record<string, number | string> {
    return arbitraryHints(invs, (e) => irIndex.get(e)?.symbol?.kind === 'value');
}

function arbitraryHints(invs: readonly InvariantModel[], isValue: (e: ExprModel) => boolean): Record<string, number | string> {
    const h: Record<string, number | string> = {};
    const num = (e: ExprModel): number | undefined => (e.k === 'int' ? e.value : e.k === 'decimal' ? Number(e.value) : undefined);
    const isLength = (e: ExprModel): boolean => e.k === 'length' && isValue(e.operand);
    const set = (key: string, v: number | undefined, keep: (a: number, b: number) => number): void => {
        if (v === undefined) return;
        const was = h[key];
        h[key] = typeof was === 'number' ? keep(was, v) : v;
    };
    const flip: Record<string, string> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=' };
    const bound = (subject: 'value' | 'length', op: string, v: number | undefined): void => {
        const [lo, hi] =
            subject === 'value'
                ? [
                      ['ge', 'gt'],
                      ['le', 'lt'],
                  ]
                : [
                      ['minLength', 'minLength'],
                      ['maxLength', 'maxLength'],
                  ];
        const strict = subject === 'length' && v !== undefined ? 1 : 0;
        if (op === '>=') set(lo[0], v, Math.max);
        else if (op === '>') set(lo[1], v === undefined ? v : v + strict, Math.max);
        else if (op === '<=') set(hi[0], v, Math.min);
        else if (op === '<') set(hi[1], v === undefined ? v : v - strict, Math.min);
        else if (op === '==') {
            set(lo[0], v, Math.max);
            set(hi[0], v, Math.min);
        }
    };
    const visit = (e: ExprModel): void => {
        if (e.k === 'binary' && e.op === 'and') {
            visit(e.left);
            visit(e.right);
        } else if (e.k === 'range' && (isValue(e.operand) || isLength(e.operand))) {
            const s = isValue(e.operand) ? 'value' : 'length';
            bound(s, '>=', num(e.lower));
            bound(s, '<=', num(e.upper));
        } else if (e.k === 'binary' && BINARY_OP_TEXT[e.op] in flip) {
            const text = BINARY_OP_TEXT[e.op];
            for (const [x, y, op] of [
                [e.left, e.right, text],
                [e.right, e.left, flip[text]],
            ] as const) {
                if (isValue(x)) bound('value', op, num(y));
                else if (isLength(x)) bound('length', op, num(y));
            }
        } else if (e.k === 'binary' && e.op === 'eq') {
            if (isLength(e.left)) bound('length', '==', num(e.right));
            else if (isLength(e.right)) bound('length', '==', num(e.left));
        } else if (e.k === 'matches' && isValue(e.operand) && !('pattern' in h)) {
            h.pattern = e.pattern;
        }
    };
    for (const i of invs) if (i.expr) visit(i.expr);
    return h;
}

const literal = (h: Record<string, number | string>): string =>
    `{ ${Object.entries(h)
        .map(([k, v]) => `${k}: ${typeof v === 'string' ? quote(v) : String(v)}`)
        .join(', ')} }`.replace('{  }', '{}');

/** `lower` and `upper` of a field's multiplicity (`upper` absent: unbounded). */
/** How often an `emits` entry emits its event, when the types do not express it (other than `?`, `[0..*]`, `[1..*]`). */
const counted = (e: { lower: number; upper?: number }): boolean =>
    !((e.lower === 1 && e.upper === 1) || (e.lower === 0 && e.upper === 1) || (e.lower <= 1 && e.upper === undefined));

class TestsEmitter {
    private readonly els: ElementModel[];
    /** Other contexts whose arbitraries are used. */
    private readonly others = new Set<string>();
    /** Contexts whose types the policy cases check. */
    private readonly checked = new Set<string>();
    /** The cycle whose arbitraries are being written: its types are `tie`d, and its ends drawn with the depth. */
    private cycle: Cycle | undefined;

    constructor(
        private readonly model: DomainModel,
        private readonly irIndex: ReturnType<typeof exprModelIndex>,
        private readonly ctx: string,
        private readonly header: string,
        private readonly moduleOf: (ctx: string) => string,
        /** Whether the context's policies are required: `contract` then tests their handlers. */
        private readonly policiesRequired: boolean,
        /** The cycles of recursive types (`recursiveCycles`), by each of their types. */
        private readonly cycles: ReadonlyMap<string, Cycle> = new Map(),
        /** Whether another context's tests are in the same directory as these. */
        private readonly nextTo: (ctx: string) => boolean = () => true,
        private readonly scenarios: readonly string[] = [],
    ) {
        this.els = elementsIn(model, ctx);
    }

    private type(name: string): string {
        return `${this.ctx}.${name}`;
    }

    /** The arbitrary of a type by qualified name. */
    private arb(qname: string): string {
        const [c, name] = [qname.slice(0, qname.indexOf('.')), qname.slice(qname.indexOf('.') + 1)];
        if (c === this.ctx) return `a.${name}`;
        this.others.add(c);
        return `${c}Arbs().${name}`;
    }

    private baseArb(f: FieldModel): string {
        if (f.type.kind === 'primitive') return `testing.cast<${this.tsBase(f.type.name)}>(scalar.${f.type.name})`;
        if (this.onCycle(f)) {
            const el = elementOf(this.model, f.type.ref);
            // a type of the cycle in another context: asked for when drawn (that context's arbitraries use this one's)
            return el?.context === this.ctx ? `tie('${el.name}')` : `testing.defer(() => ${this.arb(f.type.ref)})`;
        }
        return this.arb(f.type.ref);
    }

    /** Whether a field holds a type of the cycle being written. */
    private onCycle(f: FieldModel): boolean {
        return f.type.kind === 'ref' && !!this.cycle?.members.includes(f.type.ref);
    }

    /** An optional field of the cycle: drawn with the depth, absent once it is reached (in a `compact`ed record). */
    private optionalAt(f: FieldModel): boolean {
        return f.cardinality === 'optional' && this.onCycle(f);
    }

    private tsBase(name: string): string {
        return (
            {
                String: 'string',
                Int: 'number',
                Decimal: 'Decimal',
                Bool: 'boolean',
                Timestamp: 'Timestamp',
                UUID: 'string',
                Date: 'PlainDate',
                Time: 'PlainTime',
                YearMonth: 'PlainYearMonth',
                DateTime: 'PlainDateTime',
                ZonedDateTime: 'ZonedDateTime',
                TimeZone: 'TimeZone',
            }[name] ?? 'unknown'
        );
    }

    /** The arbitrary of a field in a record (optional fields are left out of `requiredKeys`, or drawn with the depth). */
    private fieldArb(f: FieldModel, invs: readonly InvariantModel[]): string {
        const b = this.baseArb(f);
        if (f.cardinality === 'one') return b;
        if (this.optionalAt(f)) return `testing.optionalAt(depth, ${b})`;
        if (f.cardinality === 'optional') return b;
        const { lower, upper } = fieldBounds(f);
        if (lower === 0 && this.onCycle(f)) return `testing.manyAt(depth, ${b}${upper !== undefined ? `, ${upper}` : ''})`;
        const { minLength, maxLength } = arbitraryHints(invs, (e) => {
            const symbol = e.k === 'name' ? this.irIndex.get(e)?.symbol : undefined;
            return symbol?.kind === 'field' && symbol.name === f.name;
        });
        const min = Number.isSafeInteger(minLength) ? Math.max(lower, Number(minLength)) : lower;
        const max = Math.min(upper ?? min + 4, Number.isSafeInteger(maxLength) ? Number(maxLength) : Infinity);
        // Keep the ordinary generator if the bounds conflict, so the invariant check can report the failure.
        if (min <= max && (min !== lower || max !== (upper ?? lower + 4))) return `testing.many(${b}, ${min}, ${max})`;
        return `testing.many(${b}, ${lower}${upper !== undefined ? `, ${upper}` : ''})`;
    }

    private record(head: string[], fields: readonly FieldModel[], invs: readonly InvariantModel[] = []): string {
        const props = [...head, ...fields.map((f) => `${f.name}: ${this.fieldArb(f, invs)}`)];
        const isOptional = (f: FieldModel): boolean => f.cardinality === 'optional' && !this.optionalAt(f);
        const optional = fields.some(isOptional);
        const required = [...head.map((h) => h.slice(0, h.indexOf(':'))), ...fields.filter((f) => !isOptional(f)).map((f) => f.name)];
        const record = `fc.record({ ${props.join(', ')} }${optional ? `, { requiredKeys: [${required.map((n) => `'${n}'`).join(', ')}] }` : ''})`;
        return fields.some((f) => this.optionalAt(f)) ? `testing.compact(${record})` : record;
    }

    /** The invariant checker with any declared checks supplied in the options. */
    private violated(typeName: string, checkOwner: string, invs: readonly InvariantModel[]): string {
        if (!hasDeclared(invs)) return `${this.ctx}.${checkName(typeName)}`;
        const names = invs.filter((i) => !i.expr).map((i) => `'${i.name}'`);
        return `${this.ctx}.${checkWithName(typeName)}(testing.declared<${this.ctx}.${declaredChecksName(checkOwner)}>([${names.join(', ')}], declared.${checkOwner}))`;
    }

    /** The name of the arbitraries of a cycle's types in this context (`testing.recursive`). */
    private cycleName(cycle: Cycle): string {
        const first = cycle.members.map((id) => elementOf(this.model, id)!).find((el) => el.context === this.ctx)!;
        return `cycle${first.name}`;
    }

    /**
     * The entries of `Arbitraries`, their definitions, and those of the cycles of recursive types: the arbitraries of a
     * cycle's types are built together (`testing.recursive`), and the entries read them from there.
     */
    private arbitraries(): { members: string[]; defs: string[]; cycles: string[] } {
        const members: string[] = [];
        const defs: string[] = [];
        const cycles: string[] = [];
        const written = new Set<Cycle>();
        for (const el of this.els) {
            const cycle = this.cycles.get(el.id);
            if (!cycle) {
                this.define(el, (name, def) => {
                    members.push(`readonly ${name}: fc.Arbitrary<${this.type(name)}>;`);
                    defs.push(`${name}: () => ${def},`);
                });
                continue;
            }
            members.push(`readonly ${el.name}: fc.Arbitrary<${this.type(el.name)}>;`);
            defs.push(`${el.name}: () => ${this.cycleName(cycle)}().${el.name},`);
            if (written.has(cycle)) continue;
            written.add(cycle);
            cycles.push(this.cycleDef(cycle));
        }
        for (const agg of this.els.filter((el): el is AggregateModel => el.kind === 'aggregate')) {
            for (const command of agg.commands.filter((c) => c.params.length > 0)) {
                const name = paramsTypeName(agg, command);
                members.push(`readonly ${name}: fc.Arbitrary<${this.type(name)}>;`);
                const record = this.record([], command.params);
                defs.push(`${name}: () => testing.cast<${this.type(name)}>(${record}),`);
            }
        }
        return { members, defs, cycles };
    }

    /** The arbitraries of a cycle's types in this context, built together with `fc.letrec`. */
    private cycleDef(cycle: Cycle): string {
        const els = cycle.members.map((id) => elementOf(this.model, id)!).filter((el) => el.context === this.ctx);
        const entries: string[] = [];
        this.cycle = cycle;
        for (const el of els) this.define(el, (name, def) => entries.push(`    ${name}: ${def},`));
        this.cycle = undefined;
        const text = entries.join('\n');
        const params = `${/\btie\(/.test(text) ? 'tie' : '_tie'}, ${/\bdepth\b/.test(text) ? 'depth' : '_depth'}`;
        const types = els.map((el) => `${el.name}: ${this.type(el.name)}`).join('; ');
        return `const ${this.cycleName(cycle)} = testing.recursive<{ ${types} }>('${cycle.id}', ${cycle.maxRecursionDepth}, (${params}) => ({\n${text}\n}));`;
    }

    /** The arbitraries an element defines (an aggregate's per state, too), passed to `add` with their names. */
    private define(el: ElementModel, add: (name: string, def: string) => void): void {
        const ctx = this.ctx;
        const valid = (name: string, raw: string, check?: string): string =>
            check ? `testing.valid(given.${name} ?? ${raw}, ${check}, '${ctx}.${name}')` : `given.${name} ?? ${raw}`;
        {
            switch (el.kind) {
                case 'id':
                case 'primitive': {
                    const raw = `testing.collide(testing.cast<${this.type(el.name)}>(testing.base('${el.base}', ${literal(hintsOf(el.invariants, this.irIndex))})), seed)`;
                    const invs = primitiveInvariants(el);
                    add(el.name, valid(el.name, raw, invs.length || el.base === 'Int' ? this.violated(el.name, el.name, invs) : undefined));
                    break;
                }
                case 'verified': {
                    // the check is the factory's, outside the contract tests: any value of the base passed it
                    const base = this.baseArb({ name: el.name, kind: 'param', type: el.verified.of, cardinality: 'one', multiplicity: '' });
                    add(el.name, `given.${el.name} ?? testing.cast<${this.type(el.name)}>(${base})`);
                    break;
                }
                case 'event':
                    add(
                        el.name,
                        `given.${el.name} ?? testing.cast<${this.type(el.name)}>(${this.record([`type: fc.constant('${el.id}' as const)`], el.fields)})`,
                    );
                    break;
                case 'enum':
                    add(
                        el.name,
                        `given.${el.name} ?? ${el.values.length ? `fc.constantFrom<${this.type(el.name)}>(${el.values.map((v) => `'${v.name}'`).join(', ')})` : `fc.constant(undefined as never)`}`,
                    );
                    break;
                case 'valueObject':
                case 'entity': {
                    const raw = `testing.cast<${this.type(el.name)}>(${this.record([], el.fields, el.invariants)})`;
                    add(el.name, valid(el.name, raw, el.invariants.length ? this.violated(el.name, el.name, el.invariants) : undefined));
                    break;
                }
                case 'union': {
                    const tag = el.discriminator;
                    // on a cycle, the variant that ends it comes first: the one drawn once the depth is reached
                    const ending = this.cycle?.ending.get(el.id);
                    const ordered = ending ? [...el.variants.filter((v) => v.name === ending), ...el.variants.filter((v) => v.name !== ending)] : el.variants;
                    const variants = ordered.map((v) => this.record([`${tag}: fc.constant('${v.name}' as const)`], v.fields, v.invariants));
                    const choice = this.cycle ? `testing.variants(depth, ${variants.join(', ')})` : `fc.oneof(${variants.join(', ')})`;
                    const raw = variants.length ? `testing.cast<${this.type(el.name)}>(${choice})` : 'fc.constant(undefined as never)';
                    const invs = unionInvariants(el);
                    add(el.name, valid(el.name, raw, invs.length ? this.violated(el.name, el.name, invs) : undefined));
                    break;
                }
                case 'aggregate': {
                    const states = el.states;
                    const invs = aggregateInvariants(el);
                    const examples = (key: string): string => `options.examples?.${el.name}?.${key}`;
                    if (el.kinds.length) {
                        // kinds (ADR 0037): a value per kind (and state), its tags constant; checked by the aggregate's check
                        const check = invs.length ? this.violated(el.name, el.name, invs) : '() => []';
                        const kindTag = (k: string): string => `${KIND_TAG}: fc.constant('${k}' as const)`;
                        if (!states.length) {
                            for (const k of el.kinds) {
                                const type = kindTypeName(el, k.name);
                                add(
                                    type,
                                    valid(
                                        type,
                                        `testing.cast<${this.type(type)}>(${this.record([kindTag(k.name)], [...el.fields, ...k.fields], [...el.invariants, ...k.invariants])})`,
                                        invs.length ? check : undefined,
                                    ),
                                );
                            }
                            add(
                                el.name,
                                `testing.withExamples(given.${el.name} ?? fc.oneof(${el.kinds.map((k) => `a.${kindTypeName(el, k.name)}`).join(', ')}), ${examples('aggregates')}, ${check}, '${ctx}.${el.name}')`,
                            );
                            break;
                        }
                        for (const k of el.kinds)
                            for (const s of states.filter((x) => validStatesFor(el, k.name).includes(x.name))) {
                                const type = pairTypeName(el, k.name, s.name);
                                const raw = `testing.cast<${this.type(type)}>(${this.record([`state: fc.constant('${s.name}' as const)`, kindTag(k.name)], [...el.fields, ...k.fields, ...s.fields], [...el.invariants, ...k.invariants, ...s.invariants])})`;
                                add(type, valid(type, raw, invs.length ? check : undefined));
                            }
                        for (const s of states) {
                            const type = stateTypeName(el, s);
                            const pairs = el.kinds
                                .filter((k) => validStatesFor(el, k.name).includes(s.name))
                                .map((k) => `a.${pairTypeName(el, k.name, s.name)}`);
                            const raw = pairs.length ? `fc.oneof(${pairs.join(', ')})` : 'fc.constant(undefined as never)';
                            add(type, `testing.withExamples(given.${type} ?? ${raw}, ${examples(`states?.${s.name}`)}, ${check}, '${ctx}.${type}')`);
                        }
                        add(el.name, `given.${el.name} ?? fc.oneof(${states.map((s) => `a.${stateTypeName(el, s)}`).join(', ')})`);
                        break;
                    }
                    if (!states.length) {
                        const check = invs.length ? this.violated(el.name, el.name, invs) : '() => []';
                        const raw = `testing.cast<${this.type(el.name)}>(${this.record([], el.fields, el.invariants)})`;
                        add(
                            el.name,
                            `testing.withExamples(${valid(el.name, raw, invs.length ? check : undefined)}, ${examples('aggregates')}, ${check}, '${ctx}.${el.name}')`,
                        );
                        break;
                    }
                    for (const s of states) {
                        const type = stateTypeName(el, s);
                        const check = invs.length ? this.violated(type, el.name, invs) : '() => []';
                        const raw = `testing.cast<${this.type(type)}>(${this.record([`state: fc.constant('${s.name}' as const)`], [...el.fields, ...s.fields], [...el.invariants, ...s.invariants])})`;
                        add(
                            type,
                            `testing.withExamples(${valid(type, raw, invs.length ? check : undefined)}, ${examples(`states?.${s.name}`)}, ${check}, '${ctx}.${type}')`,
                        );
                    }
                    add(el.name, `given.${el.name} ?? fc.oneof(${states.map((s) => `a.${stateTypeName(el, s)}`).join(', ')})`);
                    break;
                }
            }
        }
    }

    /** Names of the slots for constraints without an expression, by the type or the command type they belong to (`FinishOrder`, `FinishOrderCommand`): one namespace, kept apart by M011. */
    private declaredMembers(): string[] {
        const out: string[] = [];
        for (const el of this.els) {
            const invs =
                el.kind === 'aggregate'
                    ? aggregateInvariants(el)
                    : el.kind === 'union'
                      ? unionInvariants(el)
                      : ['id', 'primitive', 'valueObject', 'entity'].includes(el.kind)
                        ? invariantsOf(el)
                        : [];
            if (hasDeclared(invs)) out.push(`readonly ${el.name}?: Partial<${this.ctx}.${declaredChecksName(el.name)}>;`);
            if (el.kind !== 'aggregate') continue;
            for (const c of el.commands) {
                const t = commandStem(el, c);
                const requirements = [...c.requires, ...el.kinds.flatMap((k) => kindCase(el, k.name, c.name)?.requires ?? [])];
                if (hasDeclared(requirements)) out.push(`readonly ${commandTypeName(el, c)}?: Partial<${this.ctx}.${declaredRequiresName(t)}>;`);
            }
        }
        return out;
    }

    private examplesMembers(): string[] {
        const out: string[] = [];
        for (const agg of this.els.filter((e) => e.kind === 'aggregate')) {
            const states = agg.states ?? [];
            const values = states.length
                ? `readonly states?: { ${states.map((s) => `readonly ${s.name}?: readonly ${this.type(stateTypeName(agg, s))}[]`).join('; ')} };`
                : `readonly aggregates?: readonly ${this.type(agg.name)}[];`;
            const commands = (agg.commands ?? []).map(
                (c) => `readonly ${c.name}?: readonly Parameters<${this.ctx}.${commandsInterfaceName(agg)}['${c.name}']>[]`,
            );
            out.push(`readonly ${agg.name}?: {`, `    ${values}`, ...(commands.length ? [`    readonly commands?: { ${commands.join('; ')} };`] : []), '};');
        }
        return out;
    }

    private primitiveCase(p: DomainPrimitive): string {
        const invs = primitiveInvariants(p);
        const names = primitiveInvariantNames(p);
        const declared = invs.filter((i) => !i.expr).map((i) => `'${i.name}'`);
        const check = !names.length ? '() => () => []' : declared.length ? `${this.ctx}.${checkWithName(p.name)}` : `() => ${this.ctx}.${checkName(p.name)}`;
        return [
            `...(impl.make.${p.name} ? testing.primitiveCases({`,
            `    type: '${this.ctx}.${p.name}',`,
            `    base: '${p.base}',`,
            `    hints: ${literal(hintsOf(p.invariants, this.irIndex))},`,
            `    invariants: [${names.map((name) => `'${name}'`).join(', ')}],`,
            `    declared: [${declared.join(', ')}],`,
            `    check: ${check},`,
            `    make: impl.make.${p.name},`,
            ...(declared.length ? [`    given: declared.${p.name},`] : []),
            `}, options) : []),`,
        ].join('\n');
    }

    private comparedInputs(agg: AggregateModel, command: CommandModel, outcomes: readonly OutcomeModel[]): string[] {
        const kinds = commandKinds(agg, command);
        const requirements = [...command.requires, ...kinds.flatMap((kind) => kindCase(agg, kind, command.name)?.requires ?? [])];
        const expressions = [
            ...requirements.flatMap((r) => (r.expr ? [r.expr] : [])),
            ...outcomes.flatMap((o) => (o.select?.kind === 'expression' ? [o.select.expr] : [])),
        ];
        const comparisons = inputComparisons(this.model, this.irIndex, command, expressions);
        if (!comparisons.length) return [];

        type Tag = readonly [depth: number, key: string, value: string];
        type Owner = { readonly depth: number; readonly name: string; readonly element: ElementModel };
        type Route = {
            readonly field: FieldModel;
            readonly tags: readonly Tag[];
            readonly owners: readonly Owner[];
        };
        const routes = (path: InputPath): Route[] => {
            const [arg, ...steps] = path;
            const visit = (fields: readonly FieldModel[], depth: number, tags: readonly Tag[], owners: readonly Owner[]): Route[] => {
                const field = fields.find((f) => f.name === steps[depth - 1]);
                if (!field) return [];
                const many = field.cardinality === 'many' || field.cardinality === 'nonEmpty';
                if (many && steps[depth] !== null) return [];
                const end = many ? depth + 1 : depth;
                const el = field.type.kind === 'ref' ? elementOf(this.model, field.type.ref) : undefined;
                const inner = el ? [...owners, { depth: end + 1, name: el.name, element: el }] : owners;
                if (end === steps.length) return [{ field, tags, owners: inner }];
                if (el?.kind === 'union') {
                    return el.variants.flatMap((variant) => visit(variant.fields, end + 1, [...tags, [end + 1, el.discriminator, variant.name]], inner));
                }
                if (el?.kind === 'valueObject' || el?.kind === 'entity') return visit(el.fields, end + 1, tags, inner);
                return [];
            };
            if (command.factory || arg === 1) return visit(command.params, 1, [], []);

            return kinds.flatMap((kind) => {
                const variant = agg.kinds.find((k) => k.name === kind);
                const states = command.legacy ? outcomes : applicableOutcomes(agg, command, kind);
                const sources = new Set(states.flatMap((o) => o.from));
                const shapes = agg.states.length ? agg.states.filter((s) => sources.has(s.name)) : [undefined];
                return shapes.flatMap((state) => {
                    const tags: Tag[] = [];
                    if (variant) tags.push([1, KIND_TAG, variant.name]);
                    if (state) tags.push([1, 'state', state.name]);
                    const names = new Set([
                        agg.name,
                        ...(variant && state ? [pairTypeName(agg, variant.name, state.name)] : []),
                        ...(variant && !state ? [kindTypeName(agg, variant.name)] : []),
                        ...(state ? [stateTypeName(agg, state)] : []),
                    ]);
                    return visit(
                        [...agg.fields, ...(variant?.fields ?? []), ...(state?.fields ?? [])],
                        1,
                        tags,
                        [...names].map((name) => ({ depth: 1, name, element: agg })),
                    );
                });
            });
        };

        const fieldType = (field: FieldModel): string => (field.type.kind === 'ref' ? field.type.ref : field.type.name);
        const canCopy = (source: FieldModel, target: FieldModel): boolean => {
            if (source.type.kind === 'primitive' && target.type.kind === 'primitive') {
                return source.type.name === target.type.name && (source.type.scale ?? Infinity) <= (target.type.scale ?? Infinity);
            }
            if (fieldType(source) === fieldType(target)) return true;
            const el = source.type.kind === 'ref' ? elementOf(this.model, source.type.ref) : undefined;
            // A verified value is also a value of its base. The reverse copy could bypass the verification.
            return el?.kind === 'verified' && canCopy({ ...source, type: el.verified.of }, target);
        };
        const override = ({ element, name }: Owner): string => {
            if (element.context !== this.ctx) this.others.add(element.context);
            return `options.arbitraries?.${element.context}?.${name}`;
        };
        // Only the nodes rebuilt by an edit need checking. Their untouched fields came from the original arbitrary.
        const check = ({ element }: Owner): string | undefined => {
            if (element.kind === 'aggregate') return undefined; // commandCases checks the full aggregate
            const invs = element.kind === 'union' ? unionInvariants(element) : invariantsOf(element);
            if (!invs.length) return undefined;
            this.checked.add(element.context);
            const owner = `${element.context}.${element.name}`;
            const declared = invs.filter((i) => !i.expr).map((i) => quote(i.name));
            const validate = declared.length
                ? `${element.context}.${checkWithName(element.name)}(testing.declared<${element.context}.${declaredChecksName(element.name)}>([${declared.join(', ')}], options.declared?.${element.context}?.${element.name}))`
                : `${element.context}.${checkName(element.name)}`;
            return `(v) => ${validate}(v as ${owner}).length === 0`;
        };
        const route = (path: InputPath, tags: readonly Tag[]): string => `path: ${JSON.stringify(path)}${tags.length ? `, tags: ${JSON.stringify(tags)}` : ''}`;
        const edits = new Set<string>();
        for (const { target, other } of comparisons) {
            for (const { field, tags, owners } of routes(target)) {
                const leafDepth = target.length;
                const copy = 'path' in other;
                const parentOverrides = owners.filter(({ depth }) => depth < leafDepth).map(override);
                const checks = owners.flatMap((owner) => {
                    if (owner.depth === leafDepth) return [];
                    const valid = check(owner);
                    return valid ? [`[${owner.depth}, ${valid}]`] : [];
                });
                const edit = (value: string, restrictions: readonly string[], validate?: string) =>
                    `{ ${route(target, tags)}, ${value}${restrictions.length ? `, blocked: !!(${restrictions.join(' || ')})` : ''}${validate ? `, valid: ${validate}` : ''}${checks.length ? `, checks: [${checks.join(', ')}]` : ''} }`;
                if (copy) {
                    for (const source of routes(other.path)) {
                        if (!canCopy(source.field, field)) continue;
                        const targetOverride = owners.find(({ depth }) => depth === leafDepth);
                        const restrictions = [...parentOverrides];
                        if (targetOverride) {
                            if (fieldType(source.field) !== fieldType(field)) restrictions.push(override(targetOverride));
                            else {
                                // A custom enclosing arbitrary can bypass the arbitrary of the copied type.
                                const sourceOverrides = source.owners.filter(({ depth }) => depth < other.path.length).map(override);
                                if (sourceOverrides.length) restrictions.push(`${override(targetOverride)} && (${sourceOverrides.join(' || ')})`);
                            }
                        }
                        edits.add(edit(`from: { ${route(other.path, source.tags)} }`, restrictions));
                    }
                    continue;
                }
                const values = comparisonValues(this.model, field, other);
                if (values.length) {
                    const valid = other.value === null ? '() => true' : this.validOf(field);
                    edits.add(edit(`values: ${JSON.stringify(values)}`, parentOverrides, valid));
                }
            }
        }
        return edits.size ? ['    comparisons: [', ...[...edits].map((edit) => `        ${edit},`), '    ],'] : [];
    }

    private commandCase(agg: AggregateModel, c: CommandModel): string {
        if (!c.legacy) return this.namedCommandCase(agg, c);
        const states = agg.states;
        const sources = [...new Set(outcomesOfCommand(c, true).flatMap((o) => o.from))];
        const subject = c.factory
            ? []
            : [
                  states.length
                      ? `fc.oneof(${sources.map((s) => `a.${stateTypeName(agg, s)}`).join(', ')})`
                      : agg.kinds.length
                        ? `fc.oneof(${commandKinds(agg, c)
                              .map((k) => `a.${kindTypeName(agg, k)}`)
                              .join(', ')})`
                        : `a.${agg.name}`,
              ];
        // the parameters as one record, an optional one left out or given (none without parameters)
        const input = `fc.tuple(${[...subject, ...(c.params.length ? [this.record([], c.params)] : [])].join(', ')})`;
        const t = commandStem(agg, c);
        const declaredReqs = c.requires.filter((r) => !r.expr).map((r) => `'${r.name}'`);
        const invs = aggregateInvariants(agg);
        const declaredInvs = invs.filter((i) => !i.expr).map((i) => `'${i.name}'`);
        const emits = c.emits.filter(counted).map((e) => {
            const parts = [
                `key: '${e.event}'`,
                `lower: ${e.lower}`,
                ...(e.upper !== undefined ? [`upper: ${e.upper}`] : []),
                `from: [${(e.when?.from ?? []).map((s) => `'${s}'`).join(', ')}]`,
                `to: [${(e.when?.to ?? []).map((s) => `'${s}'`).join(', ')}]`,
                `id: '${agg.id}:${c.name}:emits:${e.event}'`,
                `source: 'emits ${e.event}${e.multiplicity ? ` ${e.multiplicity}` : ''}'`,
                `site: { file: '${c.location.file}', line: ${c.location.line} }`,
            ];
            return `{ ${parts.join(', ')} }`;
        });
        return [
            `...testing.commandCases({`,
            `    name: '${agg.name}.${c.name}',`,
            `    run: impl.${agg.name}.${c.name},`,
            ...(hasEnsuresCheck(this.model, agg, c) ? [`    ensures: ${this.ctx}.${ensuresName(t)},`] : []),
            `    input: () => ${input},`,
            ...this.comparedInputs(agg, c, outcomesOfCommand(c, true)),
            `    examples: options.examples?.${agg.name}?.commands?.${c.name} ?? [],`,
            `    factory: ${c.factory},`,
            `    requires: [${c.requires.map((r) => `{ name: '${r.name}', error: '${r.error}' }`).join(', ')}],`,
            `    declaredRequires: [${declaredReqs.join(', ')}],`,
            ...(c.requires.length
                ? [`    firstFailing: ${declaredReqs.length ? `${this.ctx}.${requiresWithName(t)}` : `() => ${this.ctx}.${requiresName(t)}`},`]
                : []),
            ...(declaredReqs.length ? [`    givenRequires: declared.${commandTypeName(agg, c)},`] : []),
            ...(invs.length
                ? [`    invariants: ${declaredInvs.length ? `${this.ctx}.${checkWithName(agg.name)}` : `() => ${this.ctx}.${checkName(agg.name)}`},`]
                : []),
            `    declaredInvariants: [${declaredInvs.join(', ')}],`,
            ...(declaredInvs.length ? [`    givenInvariants: declared.${agg.name},`] : []),
            `    stateful: ${states.length > 0},`,
            `    counted: [${emits.join(', ')}],`,
            ...(emits.length ? [`    eventCheck: eventContractViolations,`] : []),
            `}, options),`,
        ].join('\n');
    }

    private namedCommandCase(agg: AggregateModel, c: CommandModel): string {
        const hasKinds = agg.kinds.length > 0;
        const kinds = commandKinds(agg, c);
        const all = [...new Set(kinds.flatMap((k) => applicableOutcomes(agg, c, k)))];
        // the inputs: per kind, the states the command takes there (ADR 0037), else its source states
        const pairs = hasKinds
            ? kinds.flatMap((k) => [...new Set(applicableOutcomes(agg, c, k).flatMap((o) => o.from))].map((from) => pairTypeName(agg, k, from)))
            : [];
        const sources = [...new Set(all.flatMap((o) => o.from))];
        const subject = c.factory
            ? []
            : [
                  hasKinds
                      ? `fc.oneof(${pairs.map((p) => `a.${p}`).join(', ')})`
                      : agg.states.length
                        ? `fc.oneof(${sources.map((s) => `a.${stateTypeName(agg, s)}`).join(', ')})`
                        : `a.${agg.name}`,
              ];
        const input = `fc.tuple(${[...subject, ...(c.params.length ? [this.record([], c.params)] : [])].join(', ')})`;
        const invs = aggregateInvariants(agg);
        const declaredInvs = invs.filter((i) => !i.expr).map((i) => `'${i.name}'`);
        const requirements = [
            ...c.requires.map((r) => ({ key: r.name, requirement: r })),
            ...agg.kinds.flatMap((k) => (kindCase(agg, k.name, c.name)?.requires ?? []).map((r) => ({ key: `${k.name}_${r.name}`, requirement: r }))),
        ];
        const declaredReqs = requirements.filter((x) => !x.requirement.expr).map((x) => `'${x.key}'`);
        const t = commandStem(agg, c);
        const outcomes = all.map((o) => {
            const applies = hasKinds ? kinds.filter((kind) => applicableOutcomes(agg, c, kind).includes(o)) : [];
            return `{ name: '${o.name}', to: '${o.to}', from: [${o.from.map((s) => `'${s}'`).join(', ')}], kinds: [${applies.map((k) => `'${k}'`).join(', ')}] }`;
        });
        const counts = all.flatMap((o) =>
            o.emits
                .filter(counted)
                .map(
                    (e) =>
                        `{ key: '${e.event}', lower: ${e.lower}, ${e.upper !== undefined ? `upper: ${e.upper}, ` : ''}from: [${o.from.map((s) => `'${s}'`).join(', ')}], to: ['${o.name}'], id: '${agg.id}:${c.name}:emits:${e.event}', source: 'emits ${e.event}${e.multiplicity ? ` ${e.multiplicity}` : ''}', site: { file: '${c.location.file}', line: ${c.location.line} } }`,
                ),
        );
        return [
            `...testing.commandCases({`,
            `    name: '${agg.name}.${c.name}',`,
            `    run: impl.${agg.name}.${c.name},`,
            ...(hasEnsuresCheck(this.model, agg, c) ? [`    ensures: ${this.ctx}.${ensuresName(t)},`] : []),
            `    input: () => ${input},`,
            ...this.comparedInputs(agg, c, all),
            `    examples: options.examples?.${agg.name}?.commands?.${c.name} ?? [],`,
            `    factory: ${c.factory},`,
            `    requires: [${requirements.map((x) => `{ name: '${x.key}', error: '${x.requirement.error}' }`).join(', ')}],`,
            `    declaredRequires: [${declaredReqs.join(', ')}],`,
            ...(requirements.length
                ? [`    firstFailing: ${declaredReqs.length ? `${this.ctx}.${requiresWithName(t)}` : `() => ${this.ctx}.${requiresName(t)}`},`]
                : []),
            ...(declaredReqs.length ? [`    givenRequires: declared.${commandTypeName(agg, c)},`] : []),
            ...(invs.length
                ? [`    invariants: ${declaredInvs.length ? `${this.ctx}.${checkWithName(agg.name)}` : `() => ${this.ctx}.${checkName(agg.name)}`},`]
                : []),
            `    declaredInvariants: [${declaredInvs.join(', ')}],`,
            ...(declaredInvs.length ? [`    givenInvariants: declared.${agg.name},`] : []),
            `    stateful: ${agg.states.length > 0},`,
            `    counted: [${counts.join(', ')}],`,
            ...(counts.length ? [`    eventCheck: eventContractViolations,`] : []),
            `    outcomes: [${outcomes.join(', ')}],`,
            ...(hasKinds ? [`    kindField: '${KIND_TAG}',`, `    validStates: ${JSON.stringify(agg.validStates)},`] : []),
            `    choices: ${this.ctx}.${choiceCheckName(agg, c)}(${all.some(hasExternalCheck) ? `options.external.${agg.name}.${c.name}` : '{}'}),`,
            `}, options),`,
        ].join('\n');
    }

    /**
     * Whether a value is one of type `f`, as an arrow function for the generated policy cases: its base type or enum
     * value; for a value object or entity, an object whose fields are valid in turn; and the invariants of its type
     * (the check of another context's type is that context's). A union, an aggregate and a type met again inside itself
     * are checked as objects with their invariants only.
     */
    private validOf(f: FieldModel, outer: ReadonlySet<string> = new Set()): string {
        if (f.type.kind === 'primitive') return `(v) => testing.isBase(v, '${f.type.name}')`;
        const el = elementOf(this.model, f.type.ref);
        if (!el) return '() => true';
        const ctx = el.context;
        const invs =
            el.kind === 'union'
                ? unionInvariants(el)
                : el.kind === 'aggregate'
                  ? []
                  : el.kind === 'id' || el.kind === 'primitive'
                    ? primitiveInvariants(el)
                    : invariantsOf(el);
        const inner = new Set([...outer, el.id]);
        const shape =
            el.kind === 'enum'
                ? `[${el.values.map((v) => `'${v.name}'`).join(', ')}].includes(v as string)`
                : el.kind === 'id' || el.kind === 'primitive'
                  ? `testing.isBase(v, '${el.base}')`
                  : (el.kind === 'valueObject' || el.kind === 'entity') && !outer.has(el.id)
                    ? `testing.validFields(v, [${el.fields.map((g) => this.inputField(g, inner)).join(', ')}])`
                    : 'testing.isObject(v)';
        if (!invs.length) return `(v) => ${shape}`;
        this.checked.add(ctx);
        const names = invs.filter((i) => !i.expr).map((i) => `'${i.name}'`);
        const check = names.length
            ? `${ctx}.${checkWithName(el.name)}(testing.declared<${ctx}.${declaredChecksName(el.name)}>([${names.join(', ')}], options.declared?.${ctx}?.${el.name}))`
            : `${ctx}.${checkName(el.name)}`;
        return `(v) => ${shape} && ${check}(v as ${ctx}.${el.name}).length === 0`;
    }

    /** A field of the input of a policy's command (or of a value in it), for `testing.policyCases`. */
    private inputField(f: FieldModel, outer: ReadonlySet<string> = new Set()): string {
        const { lower, upper } = fieldBounds(f);
        const many = f.cardinality === 'many' || f.cardinality === 'nonEmpty';
        return `{ name: '${f.name}', optional: ${f.cardinality === 'optional'}, many: ${many}${many ? `, lower: ${lower}${upper !== undefined ? `, upper: ${upper}` : ''}` : ''}, valid: ${this.validOf(f, outer)} }`;
    }

    /** The case of a required policy: every event resolves to an input that the command accepts. */
    private policyCase(p: PolicyElement, lookup: CorrelationLookup | undefined): string {
        const { event, aggregate, command, binding } = p.policy;
        const target = elementOf(this.model, aggregate);
        const agg = target?.kind === 'aggregate' ? target : undefined;
        const c = agg?.commands.find((x) => x.name === command);
        const id = agg?.fields.find((f) => f.name === 'id');
        const fields = [...(agg && c && !c.factory && id ? [{ ...id, name: aggregateParamName(agg) }] : []), ...(c?.params ?? [])];
        const simple = (q: string): string => (q.startsWith(`${this.ctx}.`) ? q.slice(this.ctx.length + 1) : q);
        const route = binding.route;
        const identity = elementOf(this.model, lookup ? aggregate : (route?.aggregate ?? ''));
        const identityType = identity?.kind === 'aggregate' && identity.fields.find((field) => field.name === 'id')?.type;
        const idDecl = identityType && identityType.kind === 'ref' ? elementOf(this.model, identityType.ref) : undefined;
        const valueKey = idDecl?.kind === 'id' && idDecl.base === 'Decimal' ? ', valueKey: decimalKey' : '';
        const correlation =
            route &&
            (lookup
                ? `{ kind: 'lookup', eventField: ${quote(route.eventField)}, targetId: ${quote(aggregateParamName(agg!))}, toOne: ${lookup.toOne}, fanOut: ${binding.status === 'fanOut'}, matches: (key) => impl.correlations.${lookup.name}(key)${valueKey} }`
                : binding.status === 'factory'
                  ? `{ kind: 'factory', eventField: ${quote(route.eventField)}, parameters: [${factoryParameterNames(binding).map(quote).join(', ')}]${valueKey} }`
                  : undefined);
        return [
            `...testing.policyCases({`,
            `    name: '${p.name}',`,
            `    reaction: 'when ${simple(event)} -> ${simple(aggregate)}.${command}',`,
            `    handler: impl.policies.${p.name},`,
            `    event: () => ${this.arb(event)},`,
            `    input: [${fields.map((f) => this.inputField(f)).join(', ')}],`,
            ...(correlation ? [`    correlation: ${correlation},`] : []),
            `}, options),`,
        ].join('\n');
    }

    /** A typed state model for each aggregate, using this module's generated arbitraries and domain oracles. */
    private modelSpec(agg: AggregateModel): string {
        const id = agg.fields.find((f) => f.name === 'id');
        const params = agg.commands.map((c) => `${c.name}: ${c.params.length ? `${this.ctx}.${paramsTypeName(agg, c)}` : '{}'}`).join('; ');
        const validation = `validate${agg.name}Transition`;
        const checksType = `NonNullable<Parameters<typeof ${this.ctx}.${validation}>[1]>`;
        const states = agg.states.map((state) => quote(state.name));
        const invariantIds = aggregateInvariants(agg).map((invariant) => `${agg.id}:invariant:${invariant.name}`);
        const commands = agg.commands.map((c) => {
            const stem = commandStem(agg, c);
            const requirements = c.legacy
                ? c.requires.map((requirement) => ({ requirement, kind: undefined as string | undefined }))
                : [
                      ...c.requires.map((requirement) => ({ requirement, kind: undefined as string | undefined })),
                      ...agg.kinds.flatMap(
                          (kind) =>
                              kindCase(agg, kind.name, c.name)?.requires.map((requirement) => ({
                                  requirement: { ...requirement, name: `${kind.name}_${requirement.name}` },
                                  kind: kind.name,
                              })) ?? [],
                      ),
                  ];
            const reqs = requirements.map(({ requirement }) => requirement);
            const external = reqs.some((r) => !r.expr);
            const args = [...(!c.factory ? ['aggregate'] : []), ...(c.params.length ? ['params'] : [])].join(', ');
            const req = reqs.length
                ? external
                    ? `${this.ctx}.${requiresWithName(stem)}(checks.requires.${c.name})(${args})`
                    : `${this.ctx}.${requiresCheckName(stem)}(${args})`
                : 'undefined';
            const availability = c.factory
                ? 'aggregate === undefined'
                : agg.states.length || agg.kinds.length
                  ? `aggregate !== undefined && ${this.ctx}.${canName(agg, c)}(aggregate)`
                  : 'aggregate !== undefined';
            const requirement = c.factory
                ? req
                : agg.states.length || agg.kinds.length
                  ? `aggregate === undefined || !${this.ctx}.${canName(agg, c)}(aggregate) ? undefined : ${req}`
                  : `aggregate === undefined ? undefined : ${req}`;
            const paramsArb = c.params.length ? `arbitraries().${paramsTypeName(agg, c)}` : 'fc.constant({})';
            const createId =
                c.factory && id && c.params.some((p) => p.name === id.name)
                    ? ` idFromParams: (params: ${this.ctx}.${paramsTypeName(agg, c)}) => params.${id.name},`
                    : '';
            const commandOutcomes: (OutcomeModel & { readonly kind?: string })[] =
                agg.kinds.length && !c.legacy
                    ? commandKinds(agg, c).flatMap((kind) => applicableOutcomes(agg, c, kind).map((outcome) => ({ ...outcome, kind })))
                    : outcomesOfCommand(c, agg.states.length > 0);
            const uniqueOutcomes = commandOutcomes.filter(
                (outcome, index, all) =>
                    all.findIndex((candidate) => candidate.name === outcome.name && candidate.to === outcome.to && candidate.kind === outcome.kind) === index,
            );
            const resultKey = (outcome: (typeof uniqueOutcomes)[number]): string => (!agg.states.length && outcome.name === '*' ? agg.name : outcome.name);
            const sourceStates = [...new Set(commandOutcomes.flatMap((outcome) => outcome.from))];
            const requirementIds = requirements.map(({ requirement }) => `${agg.id}:${c.name}:requires:${requirement.name}`);
            const choiceIds = !c.legacy && uniqueOutcomes.length ? [c.name] : [];
            const ensuresIds = postconditionIds(this.model, agg, c);
            const outcomeEnsuresIds = postconditionIdsByOutcome(this.model, agg, c);
            const metadata = `kind: '${c.factory ? 'create' : 'transition'}', sourceStates: [${sourceStates.map(quote).join(', ')}], outcomes: [${uniqueOutcomes
                .map((outcome) => {
                    const from = [
                        ...new Set(
                            commandOutcomes
                                .filter((candidate) => candidate.name === outcome.name && candidate.to === outcome.to && candidate.kind === outcome.kind)
                                .flatMap((candidate) => candidate.from),
                        ),
                    ];
                    const branchIds = outcomeEnsuresIds.get(`${outcome.kind ?? ''}\0${outcome.name}\0${outcome.to ?? ''}`) ?? [];
                    const branchRequirementIds = requirements
                        .filter(({ kind }) => kind === undefined || kind === outcome.kind)
                        .map(({ requirement }) => `${agg.id}:${c.name}:requires:${requirement.name}`);
                    const branchInvariantIds = aggregateInvariants(agg)
                        .filter(
                            (invariant) =>
                                agg.invariants.includes(invariant) ||
                                (outcome.to !== undefined && agg.states.find((state) => state.name === outcome.to)?.invariants.includes(invariant)) ||
                                (outcome.kind !== undefined && agg.kinds.find((kind) => kind.name === outcome.kind)?.invariants.includes(invariant)),
                        )
                        .map((invariant) => `${agg.id}:invariant:${invariant.name}`);
                    return `{ name: ${quote(resultKey(outcome))},${outcome.kind ? ` kind: ${quote(outcome.kind)},` : ''}${outcome.to ? ` targetState: ${quote(outcome.to)},` : ''} sourceStates: [${from.map(quote).join(', ')}], checkIds: { requires: [${branchRequirementIds.map(quote).join(', ')}], ensures: [${branchIds.map(quote).join(', ')}], invariant: [${branchInvariantIds.map(quote).join(', ')}] } }`;
                })
                .join(
                    ', ',
                )}], checkIds: { requires: [${requirementIds.map(quote).join(', ')}], choice: [${choiceIds.map(quote).join(', ')}], ensures: [${ensuresIds.map(quote).join(', ')}], invariant: [${invariantIds.map(quote).join(', ')}] },`;
            return `${c.name}: { create: ${c.factory}, ${metadata} params: ${paramsArb}, available: (aggregate) => ${availability},${createId}${reqs.length ? ` requires: (aggregate, ${c.params.length ? 'params' : '_params'}, ${external ? 'checks' : '_checks'}) => ${external ? `checks === undefined ? undefined : ${requirement}` : requirement},` : ''} },`;
        });
        const external =
            agg.commands.some((c) =>
                (c.legacy ? c.requires : [...c.requires, ...agg.kinds.flatMap((k) => kindCase(agg, k.name, c.name)?.requires ?? [])]).some((r) => !r.expr),
            ) ||
            agg.commands.some(
                (c) =>
                    !c.legacy &&
                    commandKinds(agg, c)
                        .flatMap((k) => applicableOutcomes(agg, c, k))
                        .some((o) => o.select?.kind === 'external'),
            ) ||
            [...agg.invariants, ...agg.states.flatMap((s) => s.invariants), ...agg.kinds.flatMap((k) => k.invariants)].some((i) => !i.expr);
        const validate = external
            ? `validate: (transition, checks) => checks === undefined ? { ok: false, violations: [] } : ${this.ctx}.${validation}(transition, checks),`
            : `validate: (transition) => ${this.ctx}.${validation}(transition),`;
        return [
            `/** Model-based transition spec for ${agg.name}, composed from the generated contracts and arbitraries. */`,
            `export const ${agg.name}ModelSpec: testing.ModelBasedSpec<${this.ctx}.${agg.name}, ${this.ctx}.${agg.name}['id'], ReturnType<typeof ${this.ctx}.${validation}>, { ${params} }, ${checksType}, ${this.ctx}.${agg.name}Transition> = {`,
            `    aggregate: '${this.ctx}.${agg.name}',`,
            `    states: [${states.join(', ')}],`,
            ...(agg.kinds.length ? [`    kindOf: (aggregate) => aggregate.${KIND_TAG},`] : []),
            `    commands: { ${commands.join(' ')} },`,
            `    checksRequired: ${external},`,
            `    idOf: (aggregate) => aggregate.${id?.name ?? 'id'},`,
            `    isTransition: (value): value is ${this.ctx}.${agg.name}Transition => typeof value === 'object' && value !== null && 'command' in value && typeof value.command === 'string' && Object.hasOwn({ ${agg.commands.map((c) => `${quote(c.name)}: true`).join(', ')} }, value.command) && 'params' in value && 'result' in value,`,
            `    isResult: (value): value is ${this.ctx}.${agg.name}Transition['result'] => typeof value === 'object' && value !== null && 'ok' in value && typeof value.ok === 'boolean',`,
            `    aggregateOf: (result) => { if (!result.ok) throw new Error('Cannot extract an aggregate from an error result'); const outcome = Object.values(result.value).find((value) => 'aggregate' in value); if (!outcome) throw new Error('Successful result has no aggregate outcome'); return outcome.aggregate; },`,
            `    eventsOf: (result) => result.ok ? Object.values(result.value).flatMap((outcome) => 'events' in outcome ? Object.values(outcome.events).flatMap((event) => Array.isArray(event) ? event : [event]) : []) : [],`,
            `    ${validate}`,
            `    equal: (a, b) => testing.deepEqual(a, b),`,
            `};`,
        ].join('\n');
    }

    emit() {
        const ctx = this.ctx;
        const { members, defs, cycles } = this.arbitraries();
        const primitives = this.els.filter((e) => e.kind === 'id' || e.kind === 'primitive');
        const aggregates = this.els.filter((e): e is AggregateModel => e.kind === 'aggregate' && e.commands.length > 0);
        const policies = this.policiesRequired ? this.els.filter((e): e is PolicyElement => e.kind === 'policy') : [];
        const lookups = this.policiesRequired ? correlationLookups(this.model, ctx) : new Map<string, CorrelationLookup>();
        const indent = (text: string, pad: string): string =>
            text
                .split('\n')
                .map((l) => `${pad}${l}`)
                .join('\n');
        const groups = [
            ...(primitives.length
                ? [`impl.make && testing.suite('domain primitives', [\n${primitives.map((p) => indent(this.primitiveCase(p), '    ')).join('\n')}\n]),`]
                : []),
            ...aggregates.map(
                (agg) =>
                    `impl.${agg.name} && testing.suite('${agg.name}', [\n${agg.commands.map((c) => indent(this.commandCase(agg, c), '    ')).join('\n')}\n]),`,
            ),
            ...(policies.length
                ? [`testing.suite('policies', [\n${policies.map((p) => indent(this.policyCase(p, lookups.get(p.id)), '    ')).join('\n')}\n]),`]
                : []),
        ];
        // the contexts of the options: those whose tests are next to these, and those of another package that are used
        // (a package's tests import only the packages it depends on)
        const others = contextNames(this.model).filter((c) => this.others.has(c));
        const external = others.filter((c) => !this.nextTo(c));
        const defsText = [...cycles, ...defs].join('\n');
        const groupsText = groups.join('\n');
        // the helpers a function body uses (for `noUnusedLocals`)
        const usesArbs = (text: string, c: string): boolean => new RegExp(`\\b${c}Arbs\\(\\)`).test(text);
        const locals = (text: string, inHelper: boolean): string[] => {
            const used = others.filter((c) => usesArbs(text, c));
            return [
                ...(/\bseed\b/.test(text) ? [`    const seed = options.seed ?? testing.DEFAULT_SEED;`] : []),
                ...(text.includes('given.') ? [`    const given: Partial<$${ctx}Arbitraries> = options.arbitraries?.${ctx} ?? {};`] : []),
                ...(text.includes('declared.')
                    ? [`    const declared: ${inHelper ? 'DeclaredChecks' : `$${ctx}DeclaredChecks`} = options.declared?.${ctx} ?? {};`]
                    : []),
                ...(text.includes('scalar.') ? [`    const scalar = testing.scalars(options.seed ?? testing.DEFAULT_SEED);`] : []),
                ...(used.length
                    ? [
                          `    const generation: ${inHelper ? 'Generation' : `$${ctx}Generation`} = { ...(options.seed !== undefined && { seed: options.seed }), ...(options.arbitraries && { arbitraries: options.arbitraries }), ...(options.declared && { declared: options.declared }) };`,
                      ]
                    : []),
                ...used.flatMap((c) => {
                    const factory = `${inHelper ? '$inputs.' : ''}$${c}${this.nextTo(c) ? 'Arbitraries' : 'Tests.arbitraries'}`;
                    const type = `ReturnType<typeof ${factory}>`;
                    return [`    let ${c}Of: ${type} | undefined;`, `    const ${c}Arbs = (): ${type} => (${c}Of ??= ${factory}(generation));`];
                }),
            ];
        };
        const declared = this.declaredMembers();
        const examples = this.examplesMembers();
        const arbitraryLocals = locals(defsText, false);
        const parameter = arbitraryLocals.length || defsText.includes('options.') ? 'options' : '_options';
        const inputTypes = [
            `export interface $${ctx}Arbitraries {`,
            ...members.map((m) => `    ${m}`),
            `}`,
            '',
            `export interface $${ctx}DeclaredChecks {`,
            ...declared.map((m) => `    ${m}`),
            `}`,
            '',
            `export interface $${ctx}Examples {`,
            ...examples.map((m) => `    ${m}`),
            `}`,
            '',
            `export interface $${ctx}Generation extends $LocalGeneration {`,
            ...(external.length
                ? [
                      `    readonly arbitraries?: NonNullable<$LocalGeneration['arbitraries']> & { ${external.map((c) => `readonly ${c}?: Partial<$${c}Tests.Arbitraries>`).join('; ')} };`,
                      `    readonly declared?: NonNullable<$LocalGeneration['declared']> & { ${external.map((c) => `readonly ${c}?: $${c}Tests.DeclaredChecks`).join('; ')} };`,
                  ]
                : []),
            `}`,
            '',
        ];
        const inputs = [
            ...inputTypes,
            `export function $${ctx}Arbitraries(${parameter}: $${ctx}Generation & { readonly examples?: $${ctx}Examples }): $${ctx}Arbitraries {`,
            ...arbitraryLocals,
            ...cycles.map((c) => indent(c, '    ')),
            `    const a: $${ctx}Arbitraries = testing.lazy<$${ctx}Arbitraries>({`,
            ...defs.map((d) => `        ${d}`),
            `    });`,
            `    return a;`,
            `}`,
            '',
        ].join('\n');
        const externalChoices = aggregates.flatMap((agg) =>
            agg.commands
                .filter(
                    (c) =>
                        !c.legacy &&
                        commandKinds(agg, c)
                            .flatMap((k) => applicableOutcomes(agg, c, k))
                            .some(hasExternalCheck),
                )
                .map((c) => ({ agg, c })),
        );
        const externalDeclared = this.els.flatMap((el) => {
            const invs =
                el.kind === 'aggregate' ? aggregateInvariants(el) : el.kind === 'union' ? unionInvariants(el) : 'invariants' in el ? el.invariants : [];
            const names = invs.filter(hasExternalCheck).map((i) => i.name);
            const entries = names.length ? [{ key: el.name, type: `${ctx}.${declaredChecksName(el.name)}`, names }] : [];
            if (el.kind === 'aggregate')
                for (const c of el.commands) {
                    const required = [
                        ...c.requires.filter(hasExternalCheck).map((r) => r.name),
                        ...el.kinds.flatMap((k) => (kindCase(el, k.name, c.name)?.requires ?? []).filter(hasExternalCheck).map((r) => `${k.name}_${r.name}`)),
                    ];
                    if (required.length)
                        entries.push({ key: commandTypeName(el, c), type: `${ctx}.${declaredRequiresName(commandStem(el, c))}`, names: required });
                }
            return entries;
        });
        const needsExternal = externalChoices.length > 0 || externalDeclared.length > 0;
        const body: (string | ModuleChunk)[] = [
            `// generated by domaintrail ${VERSION}: loading these tests with an incompatible domaintrail/testing fails`,
            `testing.checkVersion('${VERSION}');`,
            '',
            `/** fast-check arbitraries of the value types and aggregates of ${ctx}: only values that hold their invariants. */`,
            `export interface Arbitraries extends $inputs.$${ctx}Arbitraries {}`,
            '',
            `/** Checks of the invariants and requirements of ${ctx} that the DSL does not express, as your code implements them. */`,
            `export interface DeclaredChecks extends $inputs.$${ctx}DeclaredChecks {}`,
            '',
            `/** Examples run before the generated inputs: aggregates per state (mixed into the generated ones) and arguments per command. */`,
            `export interface Examples extends $inputs.$${ctx}Examples {}`,
            '',
            `/** How inputs are generated; the same for every context, so that one value serves them all. */`,
            `export interface Generation extends $inputs.$${ctx}Generation {}`,
            '',
            `export interface Options extends Generation {`,
            `    readonly examples?: Examples;`,
            ...(externalChoices.length
                ? [
                      `    readonly external: { ${[...new Set(externalChoices.map(({ agg }) => agg.name))]
                          .map(
                              (name) =>
                                  `readonly ${name}: { ${externalChoices
                                      .filter(({ agg }) => agg.name === name)
                                      .map(({ c, agg }) => `readonly ${c.name}: ${ctx}.${commandStem(agg, c)}ChoiceChecks`)
                                      .join('; ')} }`,
                          )
                          .join('; ')} };`,
                  ]
                : []),
            ...(externalDeclared.length
                ? [
                      `    readonly declared: { readonly ${ctx}: { ${externalDeclared.map((entry) => `readonly ${entry.key}: Pick<${entry.type}, ${entry.names.map((n) => `'${n}'`).join(' | ')}>`).join('; ')} } };`,
                  ]
                : []),
            `}`,
            '',
            policies.length
                ? `/** What \`contract\` tests: the constructors of domain primitives and the commands of aggregates, each optional, and the handlers of the policies, required (\`generate.ts.policies\`). */`
                : `/** What \`contract\` tests: the constructors of domain primitives and the commands of aggregates, each optional. */`,
            `export interface Implementation {`,
            ...(primitives.length ? [`    readonly make?: { ${primitives.map((p) => `readonly ${p.name}?: ${ctx}.${makeTypeName(p)}`).join('; ')} };`] : []),
            ...aggregates.map((agg) => `    readonly ${agg.name}?: ${ctx}.${commandsInterfaceName(agg)};`),
            ...(policies.length ? [`    readonly policies: ${ctx}.${policyHandlersName(ctx)};`] : []),
            ...(lookups.size ? [`    readonly correlations: ${ctx}.${correlationsName(ctx)};`] : []),
            `}`,
            '',
            `/** The arbitraries of ${ctx}, with the overrides, declared checks and examples of the options. */`,
            `export function arbitraries(options: Omit<Partial<Options>, 'declared'> & Pick<Generation, 'declared'> = {}): Arbitraries {`,
            `    return $inputs.$${ctx}Arbitraries(options);`,
            `}`,
            '',
            ...aggregates.flatMap((agg) => [{ text: this.modelSpec(agg), element: agg.id }, '']),
            `/**`,
            ` * The contract tests of ${ctx} (ADR 0020), as a suite of named cases for any runner: for every \`make<Name>\` passed,`,
            ` * that it accepts exactly the values that hold the invariants; for every aggregate's commands passed, the error of the`,
            ` * first requirement that does not hold, the invariants of the aggregate made, event counts the types do not express,`,
            ` * and purity.${policies.length ? ' For every policy, that its handler resolves each event to an input the command accepts (with the' : ''}`,
            ...(policies.length ? [` * handlers as your code wired them).`] : []),
            ` * Inputs are generated from the types (deterministic: a fixed seed unless one is passed).`,
            ` */`,
            `export function contract(impl: Implementation, options: Options${needsExternal ? '' : ' = {}'}): testing.Suite {`,
            ...externalDeclared.flatMap((entry) =>
                entry.names.map(
                    (name) =>
                        `    if (typeof options?.declared?.${ctx}?.${entry.key}?.${name} !== 'function') throw new Error('Missing external check ${ctx}.${entry.key}.${name}');`,
                ),
            ),
            ...externalChoices.flatMap(({ agg, c }) =>
                [...new Set(commandKinds(agg, c).flatMap((k) => applicableOutcomes(agg, c, k)))]
                    .filter((o) => o.select?.kind === 'external')
                    .map(
                        (o) =>
                            `    if (typeof options?.external?.${agg.name}?.${c.name}?.${o.name} !== 'function') throw new Error('Missing external choice check ${agg.name}.${c.name}.${o.name}');`,
                    ),
            ),
            ...(aggregates.length || /\ba\./.test(groupsText) ? [`    const a = arbitraries(options);`] : []),
            ...locals(groupsText, true),
            `    return testing.suite('${ctx}', [`,
            ...groups.map((g) => indent(g, '        ')),
            `    ]);`,
            `}`,
            '',
        ];
        body.push(...this.scenarios);
        const text = body.map((chunk) => (typeof chunk === 'string' ? chunk : chunk.text)).join('\n');
        // modules used only for types are imported as types
        const used = (prefix: string): boolean => text.includes(prefix);
        // other contexts whose checks the policy cases call
        const scenarioUses = (c: string) => this.scenarios.some((line) => hasReference(line, c));
        const checked = contextNames(this.model).filter((c) => c !== ctx && (this.checked.has(c) || scenarioUses(c)));
        const runtimeValues = [
            ...(text.includes('eventCheck: eventContractViolations') ? ['eventContractViolations'] : []),
            ...(text.includes('valueKey: decimalKey') ? ['decimalKey'] : []),
        ];
        const runtimeTypes = runtimeTypesIn(groupsText);
        const imports = [
            this.header,
            ...(text.includes('fc.') ? [`import * as fc from 'fast-check';`] : []),
            ...(runtimeTypes.length ? [`import type { ${runtimeTypes.join(', ')} } from '${runtimeOf(this.moduleOf(ctx))}';`] : []),
            ...(runtimeValues.length ? [`import { ${runtimeValues.join(', ')} } from '${runtimeOf(this.moduleOf(ctx))}';`] : []),
            `import * as testing from '${TESTING}';`,
            ...(hasReference(text, ctx)
                ? [`import ${this.scenarios.length || used(`${ctx}.check`) ? '' : 'type '}* as ${ctx} from '${this.moduleOf(ctx)}';`]
                : []),
            ...(checked.length ? [`import { ${checked.join(', ')} } from './_inputs.js';`] : []),
            `import * as $inputs from './_inputs.js';`,
            '',
        ];
        return {
            helper: emittedModule(ctx, 'tests', imports, body),
            inputs,
            inputDomain: defsText.includes(`${ctx}.check`) ? 'value' : hasReference(inputs, ctx) ? 'type' : undefined,
            checked,
            runtimeTypes: runtimeTypesIn(defsText),
            external,
            contractExternal: external.filter((c) => usesArbs(groupsText, c) || groupsText.includes(`options.arbitraries?.${c}?.`)),
        };
    }
}
