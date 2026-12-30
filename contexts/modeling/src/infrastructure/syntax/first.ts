import { AstUtils, CstUtils, GrammarUtils, isLeafCstNode, type AstNode, type ParseResult } from 'langium';
import type { RuleSink } from '../../domain/diagnostics.js';
import { isBoolLiteral, isFirstExpr, isModel, isNameRef, type Expression, type FirstBranch, type FirstExpr } from './generated/ast.js';
import { siteOf, type FileResolver } from './site.js';

function isFirstDefault(branch: FirstBranch): boolean {
    return isNameRef(branch.test) && branch.test.$cstNode?.text === 'else';
}

/** The message for the first lexer, parser or structural syntax error, if any. */
export function domainSyntaxError({ value, lexerErrors, parserErrors }: ParseResult): string | undefined {
    const error = lexerErrors[0] ?? parserErrors[0];
    if (error) return error.message;
    if (isModel(value)) {
        for (const expr of AstUtils.streamAllContents(value).filter(isFirstExpr)) {
            const issue = firstShapeIssues(expr)[0];
            if (issue) return issue.message;
        }
    }
    return undefined;
}

function firstShapeIssues(node: FirstExpr): { node: AstNode; message: string }[] {
    const issues: { node: AstNode; message: string }[] = [];
    const defaultIndex = node.branches.findIndex(isFirstDefault);
    if (defaultIndex === -1) issues.push({ node, message: "A 'first' expression needs a final 'else' branch." });
    else {
        const fallback = node.branches[defaultIndex].test;
        const after = node.branches.slice(defaultIndex + 1);
        if (defaultIndex === 0) issues.push({ node: fallback, message: "A 'first' expression needs at least one condition before 'else'." });
        if (after.some((branch) => !isFirstDefault(branch))) issues.push({ node: fallback, message: "The 'else' branch of 'first' must be last." });
        for (const branch of after.filter(isFirstDefault)) {
            issues.push({ node: branch.test, message: "A 'first' expression can have only one 'else' branch." });
        }
    }

    const commas = GrammarUtils.findNodesForProperty(node.$cstNode, 'commas');
    let comma = 0;
    for (const [index, branch] of node.branches.slice(1).entries()) {
        const previous = node.branches[index].$cstNode;
        const current = branch.$cstNode;
        if (!previous || !current) continue;
        const separator = commas[comma];
        if (separator && separator.offset >= previous.end && separator.end <= current.offset) comma++;
        else issues.push({ node: branch, message: "Expected a comma between branches of 'first'." });
    }
    return issues;
}

/** Compare written expressions without comments, whitespace or enclosing parentheses. Literal tokens stay intact. */
export function expressionTokenKey(node: Expression): string {
    if (!node.$cstNode) return '';
    const tokens = CstUtils.streamCst(node.$cstNode)
        .filter((token) => isLeafCstNode(token) && !token.hidden)
        .map((token) => token.text)
        .toArray();
    let start = 0;
    let end = tokens.length;
    if (tokens[0] === '(' && tokens.at(-1) === ')') {
        const stack: number[] = [];
        const ends = new Map<number, number>();
        tokens.forEach((token, i) => {
            if (token === '(') stack.push(i);
            if (token === ')') ends.set(stack.pop()!, i);
        });
        while (ends.get(start) === end - 1) {
            start++;
            end--;
        }
    }
    return JSON.stringify(tokens.slice(start, end));
}

export function checkFirstBranches(node: FirstExpr, rules: RuleSink, fileOf: FileResolver): boolean {
    const issues = firstShapeIssues(node);
    if (issues.length) {
        for (const issue of issues) rules.error('SYNTAX', issue.message, siteOf(issue.node, fileOf));
        return false;
    }

    const seen = new Set<string>();
    let always = false;
    for (const branch of node.branches) {
        const { test } = branch;
        const key = expressionTokenKey(test);
        let reason: string | undefined;
        if (always) reason = "an earlier condition is the literal 'true'";
        else if (isBoolLiteral(test) && test.value === 'false') reason = "its condition is the literal 'false'";
        else if (!isFirstDefault(branch) && seen.has(key)) reason = 'its condition repeats an earlier one';
        if (reason) rules.warning('M009', `This branch of 'first' is unreachable because ${reason}.`, siteOf(test, fileOf));
        if (isBoolLiteral(test) && test.value === 'true') always = true;
        seen.add(key);
    }
    return true;
}

/** Lower a structurally valid `first` to a right-nested chain in either model. */
export function lowerFirst<T>(
    node: FirstExpr,
    expression: (node: Expression) => T,
    conditional: (branch: FirstBranch, test: T, ifTrue: T, ifFalse: T, index: number) => T,
): T {
    const lower = (index: number): T => {
        const branch = node.branches[index];
        if (index === node.branches.length - 1) return expression(branch.result);
        return conditional(branch, expression(branch.test), expression(branch.result), lower(index + 1), index);
    };
    return lower(0);
}
