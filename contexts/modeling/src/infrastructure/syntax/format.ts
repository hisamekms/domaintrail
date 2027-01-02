import { AstUtils, CstUtils, isLeafCstNode, type AstNode, type CstNode, type LeafCstNode } from 'langium';
import * as ast from './generated/ast.js';
import { createDomainServices } from './domain-module.js';
import { domainSyntaxError } from './first.js';

/**
 * `dt fmt`: the one canonical layout of a `.dt` file. The printer works on the tokens of the parsed file: it keeps every
 * token and comment in order and only decides the whitespace between them, except for three normalizations that do
 * not change the model (`[0..1]` → `?`, `[1..1]` → nothing, no commas between enum values or between transitions).
 *
 * The rules (also in the guide, "Formatting"):
 * - 2 spaces per level; every member of a `{ … }` block on its own line; up to one blank line the author wrote between
 *   members is kept, none after `{` or before `}`; one blank line between top-level contexts.
 * - An enum stays on one line (`{ A "a" B "b" }`) unless it has comments or does not fit in {@link LINE_WIDTH} columns.
 * - An expression body stays inline (`{ expr }`) unless it has comments, contains a `first`, or its line does not fit; then the expression
 *   goes on its own line. Long expressions break from the outside in. Boolean chains put one operand per line,
 *   with operators leading the continuation lines. Conditionals put `?` and `:` on continuation lines at the same
 *   level throughout an else chain. Long matches and every `first` put one branch per line and indent long results
 *   on the next line.
 *   Mutation claims always go on their own line above the arm. Parentheses put long contents and the closing
 *   delimiter on separate lines. Calls and lists use one item per line when wrapping their contents is insufficient.
 * - A command stays on one line when it has at most one clause (a transition, `requires`, `changes`, `emits` with one
 *   event, `errors`), no comments, and fits; otherwise every clause goes on its own line, indented one level, and the
 *   events of `emits` one per line, aligned after `emits `.
 * - Parameters, `with`, `changes` and `errors` lists stay on one line, except for long expressions in assignments.
 * - A comment on the line of a token stays there, one space after it; other comments stay on their own line.
 */

export const LINE_WIDTH = 120;
const INDENT = 2;
/** Indentation added after a line break forced by a comment where the layout has none. */
const CONTINUATION = 4;

/** Syntax errors prevent formatting. */
export class FormatError extends Error {}

type SepKind = 'none' | 'space' | 'line' | 'member' | 'blank';

/**
 * Whitespace before a token. `line`: a line break; `member`: a line break, plus a blank line when the author wrote one;
 * `blank`: always a blank line. `indent` is the indentation after a line break (also one forced by a comment).
 */
interface Sep {
    kind: SepKind;
    indent?: number;
}

interface Token {
    text: string;
    offset: number;
    end: number;
    leaf: LeafCstNode;
}

interface Comment {
    text: string;
    offset: number;
    end: number;
}

const FUNCTIONS = new Set(['count', 'exists', 'length', 'matches', 'unique', 'contains', 'all', 'any']);
const BOOLEAN_CHAINS = new Set(['&&', '||']);

/** The whitespace between two tokens on one line. */
function inlineSep(a: Token, b: Token): 'none' | 'space' {
    const conditional = ast.isConditionalExpr(a.leaf.astNode) || ast.isConditionalExpr(b.leaf.astNode);
    if (conditional && ['?', ':'].includes(a.text)) return 'space';
    if (conditional && ['?', ':'].includes(b.text)) return 'space';
    if (ast.isUndecidedDecl(a.leaf.astNode) && ast.isUndecidedDecl(b.leaf.astNode)) {
        if (a.text === '-' || b.text === '-') return 'none';
    }
    if (b.text === ';' && ast.isRuleDecl(b.leaf.astNode)) return 'none';
    if (b.text === '[' && ast.isListLiteral(b.leaf.astNode) && !['(', '['].includes(a.text)) return 'space'; // `= [a]`, `&& [x]`
    if ([')', ',', ']', '?', '.', '?.', '..', ':', '::', '['].includes(b.text)) return 'none';
    if (['(', '[', '.', '?.', '..', '::'].includes(a.text)) return 'none';
    if (a.text === '!' && ast.isNotExpr(a.leaf.astNode)) return 'none'; // `!x`, `!(p)`: the prefix sticks
    if (
        b.text === '(' &&
        ast.isRenameClause(a.leaf.astNode) &&
        a.leaf.astNode.$container === b.leaf.astNode &&
        (ast.isCommand(b.leaf.astNode) || ast.isFunctionDecl(b.leaf.astNode))
    )
        return 'none';
    if (b.text === '(' && ast.isMemberAccess(b.leaf.astNode) && b.leaf.astNode.call && a.leaf.astNode === b.leaf.astNode) return 'none'; // `xs.every(…)`
    if (
        b.text === '(' &&
        a.leaf.astNode === b.leaf.astNode &&
        (ast.isCommand(a.leaf.astNode) ||
            ast.isExternalCheck(a.leaf.astNode) ||
            ast.isEquivalentMutation(a.leaf.astNode) ||
            ast.isFunctionDecl(a.leaf.astNode) ||
            ast.isCallExpr(a.leaf.astNode) ||
            FUNCTIONS.has(a.text))
    )
        return 'none';
    if (a.text === '-' && (ast.isIntLiteral(a.leaf.astNode) || ast.isDecimalLiteral(a.leaf.astNode))) return 'none';
    return 'space';
}

/** Columns a text takes in a monospace font: East Asian wide characters take two. */
export function displayWidth(text: string): number {
    let w = 0;
    for (const ch of text) {
        const cp = ch.codePointAt(0)!;
        const wide =
            (cp >= 0x1100 && cp <= 0x115f) ||
            (cp >= 0x2e80 && cp <= 0xa4cf) ||
            (cp >= 0xac00 && cp <= 0xd7a3) ||
            (cp >= 0xf900 && cp <= 0xfaff) ||
            (cp >= 0xfe30 && cp <= 0xfe4f) ||
            (cp >= 0xff00 && cp <= 0xff60) ||
            (cp >= 0xffe0 && cp <= 0xffe6) ||
            cp >= 0x20000;
        w += wide ? 2 : 1;
    }
    return w;
}

export const leavesOf = (cst: CstNode): LeafCstNode[] =>
    CstUtils.streamCst(cst)
        .filter((n): n is LeafCstNode => isLeafCstNode(n) && !n.hidden)
        .toArray();

const tokenOf = (leaf: LeafCstNode): Token => ({ text: leaf.text, offset: leaf.offset, end: leaf.end, leaf });

/** The formatter's spelling of a bounded optional or exactly-one multiplicity. */
export function formattedMultiplicity(m: ast.Multiplicity): '?' | '' | undefined {
    if (m.optional || m.unbounded || m.upper !== 1) return undefined;
    if (m.lower === 0) return '?';
    if (m.lower === 1) return '';
    return undefined;
}

/** Optional commas between a command's transitions are removed by the formatter. */
export function isTransitionComma(leaf: LeafCstNode): boolean {
    const command = leaf.astNode;
    if (leaf.text !== ',' || !ast.isCommand(command) || command.transitions.length < 2) return false;
    const first = command.transitions[0].$cstNode!;
    const last = command.transitions.at(-1)!.$cstNode!;
    return first.end <= leaf.offset && leaf.end <= last.offset;
}

/** An expression on one line, spaced as `dt fmt` writes it, without comments: the `source` of the Typed Model. */
export function expressionText(node: AstNode): string {
    if (!node.$cstNode) return '';
    const tokens = leavesOf(node.$cstNode)
        .filter((leaf) => !ast.isEquivalentMutation(leaf.astNode))
        .map(tokenOf);
    return tokens.map((t, i) => (i > 0 && inlineSep(tokens[i - 1], t) === 'space' ? ' ' : '') + t.text).join('');
}

let services: ReturnType<typeof createDomainServices>['Domain'] | undefined;

/**
 * Formats the text of a `.dt` file. Throws {@link FormatError} when it has syntax errors. The result is checked
 * to have the same tokens and comments as the input (up to the normalizations); a mismatch is an internal error.
 */
export function formatDomain(text: string): string {
    services ??= createDomainServices().Domain;
    const parsed = services.parser.LangiumParser.parse<ast.Model>(text);
    const error = domainSyntaxError(parsed);
    if (error !== undefined) throw new FormatError(error);
    const comments: Comment[] = services.parser.Lexer.tokenize(text).hidden.map((t) => ({
        text: t.image,
        offset: t.startOffset,
        end: t.startOffset + t.image.length,
    }));
    const tokens = parsed.value.$cstNode ? leavesOf(parsed.value.$cstNode).map(tokenOf) : [];
    const layout = new Layout(text, tokens, comments);
    layout.model(parsed.value);
    const out = layout.print();
    verify(text, out, tokens, comments, layout);
    return out;
}

/** The input's tokens after the normalizations, and its comments, must be exactly those of the output. */
function verify(input: string, output: string, tokens: Token[], comments: Comment[], layout: Layout): void {
    const parsed = services!.parser.LangiumParser.parse<ast.Model>(output);
    const expected = tokens.flatMap((t, i) => (layout.drop.has(i) ? [] : [layout.replace.get(i) ?? t.text]));
    const actual = parsed.value.$cstNode ? leavesOf(parsed.value.$cstNode).map((l) => l.text) : [];
    const outComments = services!.parser.Lexer.tokenize(output).hidden.map((t) => t.image);
    const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
    if (
        parsed.lexerErrors.length ||
        parsed.parserErrors.length ||
        !same(expected, actual) ||
        !same(
            comments.map((c) => c.text),
            outComments,
        )
    ) {
        throw new Error(`internal error: formatting would change the file's tokens (${input.length} characters)`);
    }
}

class Layout {
    readonly sep = new Map<number, Sep>();
    readonly drop = new Set<number>();
    readonly replace = new Map<number, string>();
    /** Closing braces of blocks: a comment on its own line before one is indented like the block's members. */
    private readonly closers = new Set<number>();
    private readonly multiline = new Set<AstNode>();

    constructor(
        private readonly text: string,
        private readonly tokens: Token[],
        private readonly comments: Comment[],
    ) {}

    // ---- token lookup ----

    private first(node: AstNode): number {
        const cst = node.$cstNode!;
        return this.tokens.findIndex((t) => t.offset >= cst.offset);
    }

    private last(node: AstNode): number {
        const cst = node.$cstNode!;
        return this.tokens.findLastIndex((t) => t.end <= cst.end);
    }

    /** The keyword tokens of a node itself (not of its children). */
    private keywords(node: AstNode, text: string): number[] {
        const out: number[] = [];
        for (let i = this.first(node); i <= this.last(node); i++) {
            if (this.tokens[i].text === text && this.tokens[i].leaf.astNode === node) out.push(i);
        }
        return out;
    }

    private set(i: number, kind: SepKind, indent?: number): void {
        this.sep.set(i, { kind, indent });
    }

    /** Whether a comment lies between two tokens (inclusive). */
    private hasComment(from: number, to: number): boolean {
        const start = this.tokens[from].offset;
        const end = this.tokens[to].end;
        return this.comments.some((c) => c.offset > start && c.offset < end);
    }

    /** The width of tokens on one line. */
    private width(from: number, to: number): number {
        let w = 0;
        let prev: Token | undefined;
        for (let i = from; i <= to; i++) {
            if (this.drop.has(i)) continue;
            const t = this.tokens[i];
            const text = this.replace.get(i) ?? t.text;
            const token = text === t.text ? t : { ...t, text };
            if (prev && inlineSep(prev, token) === 'space') w += 1;
            w += displayWidth(text);
            prev = token;
        }
        return w;
    }

    private fits(indent: number, from: number, to: number): boolean {
        return !this.hasComment(from, to) && indent + this.width(from, to) <= LINE_WIDTH;
    }

    // ---- structure ----

    model(model: ast.Model): void {
        model.contexts.forEach((ctx, i) => {
            this.set(this.first(ctx), i > 0 ? 'blank' : 'member', 0);
            this.block(ctx, sorted([...ctx.elements, ...ctx.terms, ...ctx.functions]), 0);
            for (const m of [...ctx.elements, ...ctx.terms, ...ctx.functions]) this.element(m, INDENT);
        });
        this.multiplicities();
        this.expressions(model);
    }

    private expressions(model: ast.Model): void {
        const roots: ast.Expression[] = [];
        for (const node of AstUtils.streamAllContents(model)) {
            if (!ast.isExpression(node)) continue;
            if (!AstUtils.getContainerOfType(node.$container, ast.isExpression)) roots.push(node);
            if (ast.isFirstExpr(node) || (ast.isMatchExpr(node) && node.cases.some((arm) => arm.equivalentMutation))) {
                for (let ancestor: AstNode | undefined = node; ancestor; ancestor = ancestor.$container) this.multiline.add(ancestor);
            }
        }
        for (const expr of roots.sort((a, b) => this.first(a) - this.first(b))) {
            const from = this.first(expr);
            const to = this.last(expr);
            const start = this.lineStart(from);
            const indent = this.sep.get(start)?.indent ?? 0;
            // The width of a changes list does not cause its individual assignments to wrap.
            if (ast.isChange(expr.$container) && !this.multiline.has(expr) && indent + this.width(this.first(expr.$container), to) <= LINE_WIDTH) continue;
            const open = this.tokens[from - 1];
            const close = this.tokens[to + 1];
            if (
                start < from &&
                open.text === '{' &&
                close?.text === '}' &&
                open.leaf.astNode === expr.$container &&
                (this.multiline.has(expr) || !this.lineFits(from))
            ) {
                this.set(from, 'line', indent + INDENT);
                this.set(to + 1, 'line', indent);
                this.closers.add(to + 1);
                this.expression(expr, indent + INDENT);
            } else {
                this.expression(expr, indent);
                if (start < from && !this.lineFits(from)) {
                    this.clearExpressionBreaks(from, to);
                    this.set(from, 'line', indent + INDENT);
                    this.expression(expr, indent + INDENT);
                }
            }
        }
    }

    private startsLine(i: number): boolean {
        const kind = this.sep.get(i)?.kind;
        return kind === 'line' || kind === 'member' || kind === 'blank';
    }

    private lineStart(i: number): number {
        while (i > 0 && !this.startsLine(i)) i--;
        return i;
    }

    // Include the surrounding tokens on this line, such as a clause prefix, a comma or a closing delimiter.
    // Comments use the printer's own placement rules.
    private lineFits(i: number, through = this.tokens.length - 1): boolean {
        const start = this.lineStart(i);
        while (i < through && !this.startsLine(i + 1)) i++;
        return (this.sep.get(start)?.indent ?? 0) + this.width(start, i) <= LINE_WIDTH;
    }

    private clearExpressionBreaks(from: number, to: number): void {
        for (let i = from + 1; i <= to; i++) {
            this.sep.delete(i);
            this.closers.delete(i);
        }
    }

    private expression(node: ast.Expression, indent: number, from = this.first(node), to = this.last(node)): void {
        const long = !this.lineFits(from);
        if (!long && !this.multiline.has(node)) return;

        // Langium attaches grouping parentheses to their content rather than making an AST node.
        const parens = this.keywords(node, '(').filter((i) => i >= from && i <= to);
        if (this.grouped(from, to)) {
            if (long) {
                this.set(from + 1, 'line', indent + INDENT);
                this.set(to, 'line', indent);
                this.closers.add(to);
            }
            this.expression(node, long ? indent + INDENT : indent, from + 1, to - 1);
        } else if (ast.isMatchExpr(node)) {
            this.match(node, indent, long, parens[0]);
        } else if (ast.isFirstExpr(node)) {
            this.firstExpression(node, indent);
        } else if (long && ast.isBinaryExpr(node) && BOOLEAN_CHAINS.has(node.op)) {
            const operands: ast.Expression[] = [];
            const flatten = (expr: ast.Expression): void => {
                if (ast.isBinaryExpr(expr) && expr.op === node.op && (expr === node || !this.grouped(this.first(expr), this.last(expr)))) {
                    flatten(expr.left);
                    this.set(this.keywords(expr, expr.op)[0], 'line', indent + INDENT);
                    flatten(expr.right);
                } else operands.push(expr);
            };
            flatten(node);
            for (const [index, operand] of operands.entries()) {
                const nestedChain = ast.isBinaryExpr(operand) && BOOLEAN_CHAINS.has(operand.op) && !this.grouped(this.first(operand), this.last(operand));
                this.expression(operand, index > 0 || nestedChain ? indent + INDENT : indent);
            }
        } else if (long && ast.isConditionalExpr(node)) {
            this.set(this.keywords(node, '?')[0], 'line', indent + INDENT);
            this.set(this.keywords(node, ':')[0], 'line', indent + INDENT);
            // A chained else keeps its markers aligned, but its condition starts on the preceding colon line.
            const conditionIndent = this.sep.get(this.lineStart(from))?.indent ?? indent;
            this.expression(node.test, Math.max(indent, conditionIndent));
            this.expression(node.ifTrue, indent + INDENT);
            const otherwise = node.ifFalse;
            const chained = ast.isConditionalExpr(otherwise) && !this.grouped(this.first(otherwise), this.last(otherwise));
            this.expression(otherwise, chained ? indent : indent + INDENT);
        } else {
            const children = AstUtils.streamContents(node)
                .map((child) => (ast.isListElement(child) ? child.value : child))
                .filter(ast.isExpression)
                .toArray();
            children.forEach((child) => this.expression(child, indent));
            if (!long) return;
            if (ast.isListLiteral(node)) {
                const open = this.keywords(node, '[')[0];
                this.wrapItems(node, open, this.keywords(node, ']')[0], indent, children);
            } else if (parens.length && (!ast.isMemberAccess(node) || node.call)) {
                const open = parens.at(-1)!;
                this.wrapItems(node, open, this.matchingParen(open), indent, children);
            }
        }
    }

    private grouped(from: number, to: number): boolean {
        return this.tokens[from].text === '(' && this.matchingParen(from) === to;
    }

    private matchingParen(open: number): number {
        let depth = 1;
        for (let i = open + 1; i < this.tokens.length; i++) {
            if (this.tokens[i].text === '(') depth++;
            if (this.tokens[i].text === ')' && --depth === 0) return i;
        }
        throw new Error('internal error: unpaired expression parenthesis');
    }

    private wrapItems(node: AstNode, open: number, close: number, indent: number, children: ast.Expression[]): void {
        if (open + 1 === close) return;
        // A child (such as a predicate in a call) may have provided enough break points by itself.
        if (this.linesFit(open, close)) return;
        this.clearExpressionBreaks(open, close);
        for (const start of [
            open + 1,
            ...this.keywords(node, ',')
                .filter((i) => open < i && i < close)
                .map((i) => i + 1),
        ]) {
            this.set(start, 'line', indent + INDENT);
        }
        this.set(close, 'line', indent);
        this.closers.add(close);
        for (const child of children) {
            if (this.first(child) > open && this.last(child) < close) this.expression(child, indent + INDENT);
        }
    }

    private linesFit(from: number, to: number): boolean {
        if (!this.lineFits(from)) return false;
        for (let i = from + 1; i <= to; i++) if (this.startsLine(i) && !this.lineFits(i)) return false;
        return true;
    }

    private match(node: ast.MatchExpr, indent: number, long: boolean, subjectOpen: number): void {
        const inner = indent + INDENT;
        const arms = [...node.cases, ...node.whenCases, ...node.withCases];
        const wrap = long || this.multiline.has(node);
        const close = this.keywords(node, '}').at(-1);
        if (wrap) {
            for (const arm of arms) {
                this.set(this.first(arm), 'line', inner);
                if (ast.isMatchCase(arm) && arm.equivalentMutation) this.set(this.last(arm.equivalentMutation) + 1, 'line', inner);
            }
            if (close !== undefined) {
                this.set(close, 'line', indent);
                this.closers.add(close);
            } else {
                this.set(this.keywords(node, '.').at(-1)!, 'line', indent);
            }
        }
        this.expression(node.subject, indent);
        if (long) this.wrapItems(node, subjectOpen, this.matchingParen(subjectOpen), indent, [node.subject]);
        for (const arm of arms) {
            const body = this.first(arm.body);
            const nestedOpen = this.branchBlockOpen(arm.body);
            const wrapBody = wrap && !this.lineFits(body, nestedOpen);
            if (wrapBody) this.set(body, 'line', inner + INDENT);
            this.expression(arm.body, wrap ? inner + (wrapBody ? INDENT : 0) : indent);
        }
    }

    private firstExpression(node: ast.FirstExpr, indent: number): void {
        const inner = indent + INDENT;
        const resultIndent = inner + INDENT;
        const close = this.keywords(node, '}').at(-1)!;
        this.set(close, 'line', indent);
        this.closers.add(close);
        for (const branch of node.branches) this.set(this.first(branch), 'line', inner);
        for (const branch of node.branches) {
            const result = this.first(branch.result);
            // Give the condition its own width through the arrow before measuring the result.
            this.set(result, 'line', resultIndent);
            this.expression(branch.test, inner);
            this.sep.delete(result);
            const wrapResult = !this.lineFits(result, this.branchBlockOpen(branch.result));
            if (wrapResult) this.set(result, 'line', resultIndent);
            this.expression(branch.result, wrapResult ? resultIndent : inner);
        }
    }

    /** A nested branch block already wraps its contents. Its header can still follow the arrow. */
    private branchBlockOpen(node: ast.Expression): number | undefined {
        if (ast.isFirstExpr(node) || (ast.isMatchExpr(node) && this.multiline.has(node))) return this.keywords(node, '{')[0];
        return undefined;
    }

    /** A `{ … }` of members, one per line; `{}` when empty. */
    private block(node: AstNode, members: AstNode[], indent: number): void {
        const open = this.keywords(node, '{')[0];
        const close = this.keywords(node, '}').at(-1);
        if (open === undefined || close === undefined) return;
        this.closers.add(close);
        if (!members.length) {
            this.set(close, this.hasComment(open, close) ? 'line' : 'none', indent);
            return;
        }
        members.forEach((m, i) => this.set(this.first(m), i === 0 ? 'line' : 'member', indent + INDENT));
        this.set(close, 'line', indent);
    }

    private element(node: AstNode, indent: number): void {
        const inner = indent + INDENT;
        if (ast.isTerms(node)) this.block(node, node.entries, indent);
        else if (ast.isIdType(node) || ast.isPrimitiveDecl(node)) {
            if (node.constraint) this.expressionBody(node, indent);
            else {
                this.block(node, node.invariants, indent);
                for (const inv of node.invariants) this.expressionBody(inv, inner);
            }
        } else if (ast.isEnumDecl(node)) this.enumeration(node, indent);
        else if (ast.isUnionDecl(node)) {
            this.block(node, node.variants, indent);
            for (const v of node.variants) this.element(v, inner);
        } else if (ast.isAggregate(node)) {
            this.block(node, node.members, indent);
            for (const m of node.members) this.element(m, inner);
        } else if (ast.isValueObject(node) || ast.isFieldSet(node) || ast.isEntity(node) || ast.isVariant(node) || ast.isState(node)) {
            this.block(node, node.members, indent);
            for (const m of node.members) if (ast.isInvariant(m)) this.expressionBody(m, inner);
        } else if (ast.isEventDecl(node) || ast.isErrorDecl(node)) this.block(node, node.members, indent);
        else if (ast.isKind(node)) {
            this.block(node, node.members, indent);
            for (const m of node.members) this.element(m, inner);
        } else if (ast.isCommandCase(node)) {
            this.block(node, sorted([...node.requirements, ...node.outcomes]), indent);
            for (const r of node.requirements) this.expressionBody(r, inner);
            for (const o of node.outcomes) this.element(o, inner);
        } else if (ast.isOutcome(node)) this.outcome(node, indent);
        else if (ast.isInvariant(node) || ast.isFunctionDecl(node)) this.expressionBody(node, indent);
        else if (ast.isCommand(node)) this.command(node, indent);
        else if (ast.isPolicy(node)) this.policy(node, indent);
        else if (ast.isLifecycleRule(node)) this.block(node, [node.requirement], indent);
        else if (ast.isUndecidedDecl(node)) {
            this.block(node, [], indent);
            if (node.order) this.set(this.first(node.order), 'line', inner);
            const open = this.keywords(node, '{')[0];
            for (const keyword of ['about', 'said']) {
                const token = this.keywords(node, keyword).find((index) => index > open);
                if (token !== undefined) this.set(token, 'line', inner);
            }
            this.set(this.keywords(node, '}').at(-1)!, 'line', indent);
        } else if (ast.isRuleDecl(node)) {
            this.block(node, [], indent);
            this.set(this.keywords(node, 'for')[0], 'line', inner);
            for (const clause of node.clauses) this.set(this.first(clause), 'line', inner);
            for (const participant of node.participants.slice(1)) {
                const first = this.first(participant);
                if (!this.fits(inner, this.keywords(node, 'for')[0], this.last(participant))) this.set(first, 'line', inner + INDENT);
            }
            this.set(this.keywords(node, '}').at(-1)!, 'line', indent);
        }
    }

    /** A policy stays on one line if it fits and has no comments; else `when …` goes on a line of its own, one level deeper. */
    private policy(node: ast.Policy, indent: number): void {
        if (this.fits(indent, this.first(node), this.last(node))) return;
        const when = this.keywords(node, 'when')[0];
        if (when === undefined) return;
        this.set(when, 'line', indent + INDENT);
        if (node.binding && !this.fits(indent + INDENT, when, this.last(node))) this.set(this.first(node.binding), 'line', indent + INDENT);
    }

    private enumeration(node: ast.EnumDecl, indent: number): void {
        for (const comma of this.keywords(node, ',')) this.drop.add(comma);
        const close = this.keywords(node, '}')[0];
        if (!node.values.length || this.fits(indent, this.first(node), close)) {
            if (!node.values.length) this.set(close, 'none', indent);
            this.closers.add(close);
            return;
        }
        this.block(node, node.values, indent);
    }

    /** `{ expr }` of an invariant, a requirement or a domain primitive: inline when its line fits, else a block. */
    private expressionBody(node: ast.Invariant | ast.Requirement | ast.Outcome | ast.IdType | ast.PrimitiveDecl | ast.FunctionDecl, indent: number): void {
        const open = this.keywords(node, '{')[0];
        const close = this.keywords(node, '}')[0];
        if (open === undefined || close === undefined) return;
        if (
            this.fits(indent, this.first(node), this.last(node)) &&
            !this.tokens.slice(open + 1, close).some(({ leaf }) => ast.isEquivalentMutation(leaf.astNode) || ast.isFirstExpr(leaf.astNode))
        )
            return;
        this.set(open + 1, 'line', indent + INDENT);
        this.set(close, 'line', indent);
        this.closers.add(close);
    }

    private command(cmd: ast.Command, indent: number): void {
        // the block form's `{`, not that of a shorthand `ensures { … }`
        const ensures = this.keywords(cmd, 'ensures')[0];
        const open = this.keywords(cmd, '{')[0];
        if (open !== undefined && (ensures === undefined || open < ensures)) {
            this.block(cmd, sorted([...cmd.requirements, ...cmd.outcomes]), indent);
            for (const r of cmd.requirements) this.expressionBody(r, indent + INDENT);
            for (const o of cmd.outcomes) this.outcome(o, indent + INDENT);
            const errors = this.keywords(cmd, 'errors')[0];
            if (errors !== undefined) {
                this.set(errors, 'line', indent + INDENT);
                this.set(this.keywords(cmd, '}').at(-1)!, 'line', indent);
            }
            return;
        }
        const clauses = [
            ...cmd.transitions.map((t) => this.first(t)),
            ...cmd.requirements.map((r) => this.first(r)),
            ...(['changes', 'emits', 'ensures', 'errors'] as const).flatMap((k) => this.keywords(cmd, k)),
        ];
        for (const comma of this.keywords(cmd, ',')) if (isTransitionComma(this.tokens[comma].leaf)) this.drop.add(comma);
        if (clauses.length <= 1 && cmd.emits.length <= 1 && this.fits(indent, this.first(cmd), this.last(cmd))) return;
        for (const c of clauses) this.set(c, 'line', indent + INDENT);
        cmd.emits.forEach((e, i) => {
            if (i > 0) this.set(this.first(e), 'line', indent + INDENT + 'emits '.length);
        });
        for (const r of cmd.requirements) this.expressionBody(r, indent + INDENT);
    }

    private outcome(o: ast.Outcome, indent: number): void {
        for (const k of ['select', 'changes', 'emits', 'ensures'] as const) {
            const at = this.keywords(o, k)[0];
            if (at !== undefined) this.set(at, 'line', indent + INDENT);
        }
        o.emits.forEach((e, i) => {
            if (i > 0) this.set(this.first(e), 'line', indent + INDENT + 'emits '.length);
        });
        if (o.selectExpr) this.expressionBody(o, indent + INDENT);
    }

    /** `[0..1]` → `?`, `[1..1]` → nothing. */
    private multiplicities(): void {
        const seen = new Set<AstNode>();
        for (const t of this.tokens) {
            const m = t.leaf.astNode;
            if (!ast.isMultiplicity(m) || seen.has(m)) continue;
            seen.add(m);
            const spelling = formattedMultiplicity(m);
            if (spelling === undefined) continue;
            const from = this.first(m);
            for (let i = from; i <= this.last(m); i++) this.drop.add(i);
            if (spelling) {
                this.drop.delete(from);
                this.replace.set(from, spelling);
            }
        }
    }

    // ---- printing ----

    print(): string {
        type Item = { offset: number; end: number; token?: number; comment?: Comment };
        const items: Item[] = [
            ...this.tokens.map((t, i) => ({ offset: t.offset, end: t.end, token: i })),
            ...this.comments.map((c) => ({ offset: c.offset, end: c.end, comment: c })),
        ];
        items.sort((a, b) => a.offset - b.offset);
        const nextToken = (k: number): number | undefined => {
            for (let j = k + 1; j < items.length; j++) {
                const i = items[j].token;
                if (i !== undefined && !this.drop.has(i)) return i;
            }
            return undefined;
        };
        let out = '';
        let started = false;
        let lineIndent = 0;
        let lastEnd = 0;
        let prev: Token | undefined;
        /** A line comment was written: the next token starts a new line. */
        let broken = false;
        /** The last thing written is a comment on its own line. */
        let afterOwnLine = false;
        const newline = (blank: boolean, indent: number) => {
            out += `\n${blank ? '\n' : ''}${' '.repeat(indent)}`;
        };

        items.forEach((item, k) => {
            const gap = this.text.slice(lastEnd, item.offset);
            const blankBefore = (gap.match(/\n/g)?.length ?? 0) >= 2;
            if (item.comment) {
                const c = item.comment;
                lastEnd = c.end;
                if (!started) {
                    out += c.text;
                    started = broken = afterOwnLine = true;
                    return;
                }
                if (!gap.includes('\n')) {
                    out += ` ${c.text}`;
                    if (c.text.startsWith('//')) broken = true;
                    return;
                }
                const next = nextToken(k);
                const s = next === undefined ? { kind: 'member' as const, indent: 0 } : this.sepOf(next, prev);
                const closer = next !== undefined && this.closers.has(next);
                if (s.indent === undefined) newline(false, lineIndent + CONTINUATION);
                else {
                    const blank = afterOwnLine || s.kind === 'member' || closer ? blankBefore : s.kind === 'blank';
                    newline(blank, s.indent + (closer ? INDENT : 0));
                }
                out += c.text;
                broken = afterOwnLine = true;
                return;
            }
            const i = item.token!;
            if (this.drop.has(i)) return;
            lastEnd = item.end;
            const t = this.tokens[i];
            const text = this.replace.get(i) ?? t.text;
            const s = this.sepOf(i, prev);
            if (!started) {
                out += text;
            } else if (s.kind === 'line' || s.kind === 'member' || s.kind === 'blank') {
                const blank = afterOwnLine ? blankBefore && !this.closers.has(i) : s.kind === 'blank' || (s.kind === 'member' && blankBefore);
                newline(blank, s.indent!);
                lineIndent = s.indent!;
                out += text;
            } else if (broken) {
                newline(false, s.indent ?? lineIndent + CONTINUATION);
                out += text;
            } else {
                out += (s.kind === 'space' ? ' ' : '') + text;
            }
            started = true;
            broken = afterOwnLine = false;
            prev = text === t.text ? t : { ...t, text };
        });
        return started ? `${out}\n` : '';
    }

    private sepOf(i: number, prev: Token | undefined): Sep {
        const s = this.sep.get(i);
        if (s) return s;
        return { kind: prev ? inlineSep(prev, this.tokens[i]) : 'none' };
    }
}

const sorted = (nodes: AstNode[]): AstNode[] => [...nodes].sort((a, b) => a.$cstNode!.offset - b.$cstNode!.offset);
