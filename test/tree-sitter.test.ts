import { beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { Language, Parser, Query, type Node } from 'web-tree-sitter';
import { analyzeDomain, formatDomain } from '@domaintrail/modeling';
import { loadWorkspace } from '@domaintrail/workspace';
import { GRAMMAR_DIR, STAMP, hashes } from '../scripts/tree-sitter.js';
import { EXAMPLES } from './helpers.js';
import { sourceSelection } from '@domaintrail/analysis';

// The tree-sitter grammar (tree-sitter-domaintrail, for editors) must parse what the Langium grammar parses. It is
// checked with the committed wasm; `bun run tree-sitter` rebuilds it after a change of grammar.js.

const ROOT = path.join(import.meta.dir, '..');
const ZED_LANGUAGE = path.join(ROOT, 'editors', 'zed', 'languages', 'domaintrail');
const extension = await readFile(path.join(ROOT, 'editors', 'zed', 'extension.toml'), 'utf8');
const zedRevision = /^rev = "([0-9a-f]+)"$/m.exec(extension)?.[1];

let parser: Parser;
let language: Language;

beforeAll(async () => {
    await Parser.init();
    language = await Language.load(path.join(GRAMMAR_DIR, 'tree-sitter-domaintrail.wasm'));
    parser = new Parser();
    parser.setLanguage(language);
});

/** The ERROR and MISSING nodes of a parse, as `line:column kind` (1-based). */
function problems(text: string): string[] {
    const found: string[] = [];
    const visit = (node: Node): void => {
        if (node.isError || node.isMissing) {
            found.push(`${node.startPosition.row + 1}:${node.startPosition.column + 1} ${node.isMissing ? `MISSING ${node.type}` : 'ERROR'}`);
        }
        if (node.hasError || node.isMissing) for (const child of node.children) if (child) visit(child);
    };
    const tree = parser.parse(text)!;
    visit(tree.rootNode);
    tree.delete();
    return found;
}

const dtBlocks = async (file: string): Promise<string[]> =>
    [...(await readFile(path.join(ROOT, file), 'utf8')).matchAll(/^```dt\n([\s\S]*?)^```/gm)].map((m) => m[1]);

describe('tree-sitter grammar', () => {
    test('the committed wasm is built from grammar.js (run `bun run tree-sitter` after changing it)', async () => {
        expect(JSON.parse(await readFile(STAMP, 'utf8'))).toEqual(await hashes());
    });

    test('parses every .dt file of examples/shop', async () => {
        const sources = (await loadWorkspace(EXAMPLES, sourceSelection())).filter((s) => s.path.endsWith('.dt'));
        expect(sources.length).toBeGreaterThan(0);
        for (const s of sources) expect({ file: s.path, problems: problems(s.text) }).toEqual({ file: s.path, problems: [] });
    });

    test('parses every dt block of the guide, the README and Getting started', async () => {
        for (const file of ['docs/guide.md', 'README.md', 'docs/getting-started.md', 'docs/getting-started.ja.md']) {
            const blocks = await dtBlocks(file);
            expect(blocks.length).toBeGreaterThan(0);
            blocks.forEach((text, k) => expect({ file, block: k + 1, problems: problems(text) }).toEqual({ file, block: k + 1, problems: [] }));
        }
    });

    test('reports a syntax error', () => {
        expect(problems('context A { policy P when E -> G.c { after d: accept "OK" } }')).not.toEqual([]);
        expect(problems('context A { id X UUID }')).not.toEqual([]);
        expect(problems('context A { aggregate G { command c() -> } }')).not.toEqual([]);
    });

    test('parses null branch results and changes with the committed grammar', async () => {
        const source = `context Review {
          enum Action { Approve Revise Withdraw }
          function position(action: Action, keep: Bool, n: Int): Int? {
            first {
              keep => (null),
              else => match (action) { Approve | Revise => n > 0 ? null : n, Withdraw => (null) }
            }
          }
          id NoteId: UUID
          aggregate Note {
            id: NoteId
            text: String?
            initial Open
            state Open
            command clear() { outcome cleared: Open -> Open changes text=null }
          }
        }`;
        expect(formatDomain(source)).toContain('changes text = null');
        for (const text of [source, formatDomain(source)]) {
            expect(problems(text)).toEqual([]);
            expect((await analyzeDomain([{ path: 'review.dt', text }])).diagnostics).toEqual([]);
        }
    });

    test.each(['true and false', 'true or false', 'not true', 'true implies false'])('rejects legacy expression %s', (expr) => {
        expect(problems(`context A { function f(): Bool { ${expr} } }`)).not.toEqual([]);
        expect(problems(`context A { rule R "label" { for a: A, b: B by a never (${expr}) } }`)).not.toEqual([]);
    });

    test('parses after, accept, prevent and compensate as identifiers', () => {
        expect(
            problems(`context after {
              function accept(s: Decimal(1)): Decimal(1) { s }
              function call(s: Decimal(1)): Decimal(1) { accept(s) }
              enum prevent { compensate }
              union compensate { accept { amount: Int } after }
              value View { item: after.compensate kind: prevent }
            }`),
        ).toEqual([]);
    });

    test.each(['from', 'emitter', 'application'])('parses %s as an identifier in both grammars', async (name) => {
        const source = `context ${name} {
          id RecordId: UUID
          aggregate ${name} {
            id: RecordId
            state ${name}
            initial ${name}
            command stay() ${name} -> ${name} emits Saved
          }
          event Saved { references ${name}: RecordId -> ${name} from emitter }
          policy Again when Saved -> ${name}.stay by application
        }
        context Values {
          primitive ${name}: Int { invariant ${name} { value > 0 } }
          value Wrapped { entry: Values.${name} }
        }
        context Functions {
          function ${name}(n: Int): Int { n }
          function use(n: Int): Int { ${name}(n) }
        }`;
        for (const text of [source, formatDomain(source)]) {
            expect(problems(text)).toEqual([]);
            const analysis = await analyzeDomain([{ path: 'names.dt', text }]);
            expect(analysis.syntaxOk).toBe(true);
            expect(analysis.diagnostics).toEqual([]);
        }
    });

    test('parses kinds, named outcomes, readonly fields and external checks', () => {
        const source = `context Delivery {
          error Unavailable
          aggregate Request {
            state Open
            state Done
            initial Open
            command finish() {
              requires available "available" @externalCheck("inventory service") else Unavailable
              errors Unavailable
            }
            kind COLLECT "回収" {
              readonly depot: String
              invariant named { depot.length > 0 }
              initial Open
              create command openCollect(depot: String) { outcome opened: -> Open changes depot = depot }
              on finish { outcome held: Open -> Done select "carrier confirmed" @externalCheck("carrier service") }
            }
          }
        }`;
        expect(problems(source)).toEqual([]);
    });

    test('parses and highlights an equivalent mutation claim on a bound match arm', async () => {
        const source = `context Murmur {
          union Echo { Audible { clear: Bool } Silent }
          function carries(echo: Echo): Bool {
            match (echo) { @equivalentMutation("The gate handles audible echoes") Audible { clear } => clear, Silent => false }
          }
        }`;
        for (const text of [source, formatDomain(source)]) {
            const analysis = await analyzeDomain([{ path: 'murmur.dt', text }]);
            expect(analysis.syntaxOk).toBe(true);
            expect(analysis.diagnostics).toEqual([]);
            expect(problems(text)).toEqual([]);
        }
        const tree = parser.parse(source)!;
        const query = new Query(language, await readFile(path.join(GRAMMAR_DIR, 'queries', 'highlights.scm'), 'utf8'));
        try {
            expect(query.captures(tree.rootNode).map(({ name, node }) => [name, node.text])).toContainEqual(['keyword', '@equivalentMutation']);
        } finally {
            query.delete();
            tree.delete();
        }
    });

    test('parses first as an expression and a name in both grammars and highlights the expression keyword', async () => {
        const source = `context Review {
          enum Result { first Second }
          id TaskId: UUID
          aggregate Task {
            id: TaskId
            first: Bool
            state Ready
            initial Ready
            command first() Ready -> Ready
          }
          function decide(first: Bool, other: Bool): Result {
            first { first => Result.first, other => Result.Second, else => Result.first, }
          }
        }`;
        for (const text of [source, formatDomain(source)]) {
            expect(problems(text)).toEqual([]);
            const analysis = await analyzeDomain([{ path: 'review.dt', text }]);
            expect(analysis.syntaxOk).toBe(true);
            expect(analysis.diagnostics).toEqual([]);
        }
        const tree = parser.parse(source)!;
        const query = new Query(language, await readFile(path.join(GRAMMAR_DIR, 'queries', 'highlights.scm'), 'utf8'));
        try {
            const keywords = query.captures(tree.rootNode).filter(({ name }) => name === 'keyword');
            expect(keywords.filter(({ node }) => node.text === 'first').map(({ node }) => node.startPosition.row)).toEqual([11]);
            expect(keywords.map(({ node }) => node.text)).toContain('else');
        } finally {
            query.delete();
            tree.delete();
        }
    });

    test('does not highlight first as a keyword in a match subject', async () => {
        const tree = parser.parse('context Review { function check(first: Mode): Bool { match (first) { Ready => true } } }')!;
        const query = new Query(language, await readFile(path.join(GRAMMAR_DIR, 'queries', 'highlights.scm'), 'utf8'));
        try {
            expect(query.captures(tree.rootNode).map(({ name, node }) => [name, node.text])).not.toContainEqual(['keyword', 'first']);
        } finally {
            query.delete();
            tree.delete();
        }
    });

    test('takes the keywords that may be names from the Langium grammar', async () => {
        const langium = await readFile(path.join(ROOT, 'contexts', 'modeling', 'src', 'infrastructure', 'syntax', 'domain.langium'), 'utf8');
        const grammar = await readFile(path.join(GRAMMAR_DIR, 'grammar.js'), 'utf8');
        const quoted = (s: string) => [...s.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort();
        const contextualNames = quoted(/Identifier returns string:([^;]*);/.exec(langium)![1]);
        const bindingNames = quoted(/BindingName returns string:([^;]*);/.exec(langium)![1]);
        expect(quoted(/CONTEXTUAL_KEYWORDS = \[([^\]]*)\]/.exec(grammar)![1])).toEqual(contextualNames);
        expect(quoted(/BINDING_KEYWORDS = \[([^\]]*)\]/.exec(grammar)![1])).toEqual(bindingNames);
        expect(quoted(/VALUE_KEYWORDS = \[([^\]]*)\]/.exec(grammar)![1])).toEqual(quoted(/ValueName returns string:([^;]*);/.exec(langium)![1]));
        expect(quoted(/primitive_type: \(_\) => choice\(([^)]*)\)/.exec(grammar)![1])).toEqual(
            quoted(/PrimitiveType returns string:([^;]*);/.exec(langium)![1]),
        );
    });

    test('its queries and those of the Zed extension are valid for the grammar', async () => {
        const files = [
            path.join(GRAMMAR_DIR, 'queries', 'highlights.scm'),
            ...['highlights', 'brackets', 'indents', 'outline'].map((q) => path.join(ZED_LANGUAGE, `${q}.scm`)),
        ];
        for (const file of files) new Query(language, await readFile(file, 'utf8')).delete();
    });

    test('highlights comparison clauses and treats the same words as contextual names', async () => {
        const source = 'context moved renamed from renamed { id renamed moved from Before.Old: UUID }';
        expect(problems(source)).toEqual([]);
        const tree = parser.parse(source)!;
        const query = new Query(language, await readFile(path.join(GRAMMAR_DIR, 'queries', 'highlights.scm'), 'utf8'));
        try {
            const keywords = query
                .captures(tree.rootNode)
                .filter(({ name }) => name === 'keyword')
                .map(({ node }) => node.text);
            expect(keywords).toEqual(['context', 'renamed', 'from', 'id', 'moved', 'from']);
        } finally {
            query.delete();
            tree.delete();
        }
    });

    test('highlights correlation keywords and the names they select', async () => {
        const source = `context Sales {
          aggregate Shipment { references order: OrderId -> Order unique }
          event Replaced { references previous: OrderId -> Order from emitter.order }
          policy React when Replaced -> Shipment.cancel by order = previous all
          policy Review when Replaced -> Shipment.review by application
        }`;
        const tree = parser.parse(source)!;
        const query = new Query(language, await readFile(path.join(GRAMMAR_DIR, 'queries', 'highlights.scm'), 'utf8'));
        try {
            const names = (capture: string) =>
                query
                    .captures(tree.rootNode)
                    .filter(({ name }) => name === capture)
                    .map(({ node }) => node.text);
            expect(names('keyword')).toEqual(expect.arrayContaining(['unique', 'from', 'emitter', 'by', 'all', 'application']));
            expect(names('property')).toEqual(['order', 'previous', 'order', 'order', 'previous']);
            expect(names('operator')).toContain('=');
        } finally {
            query.delete();
            tree.delete();
        }
    });

    test("the Zed highlights mirror the grammar query and load with Zed's pinned grammar", async () => {
        expect(zedRevision).toBeDefined();
        const zed = await readFile(path.join(ZED_LANGUAGE, 'highlights.scm'), 'utf8');
        const current = await readFile(path.join(GRAMMAR_DIR, 'queries', 'highlights.scm'), 'utf8');
        expect(zed).toBe(current.replace('@module', '@type'));
        const pinned = spawnSync('git', ['show', `${zedRevision}:tree-sitter-domaintrail/tree-sitter-domaintrail.wasm`], {
            cwd: ROOT,
            maxBuffer: 4 * 1024 * 1024,
        });
        expect(pinned.status).toBe(0);
        new Query(await Language.load(pinned.stdout), zed).delete();
    });
});
