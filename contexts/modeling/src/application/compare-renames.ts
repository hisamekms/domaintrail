import { compareRenameDeclarations, type ComparisonDeclaration, type RenameComparison } from '../domain/rename-tracking.js';
import { compareDeclarations, declarationDiff, undecidedRuleChanges, type DeclarationDiff, type UndecidedRuleChange } from '../domain/declaration-diff.js';
import { changedRules, type ChangedRules } from '../domain/changed-rules.js';
import { ruleComparator } from '../domain/rules/rule-comparison.js';
import { declarationContent, type Anchor } from '../infrastructure/syntax/declaration-content.js';
import { comparisonDeclarations } from '../infrastructure/syntax/rename-declarations.js';
import type { DomainAnalysis } from './analyze.js';

type Snapshot = Pick<DomainAnalysis, 'syntaxOk' | 'index' | 'resolveFile' | 'expressionFacts' | 'diagnostics' | 'sourceModel'>;

/** Compares parsed snapshots. A recovered parse cannot establish that a declaration is absent. */
export function compareRenames(
    base: Snapshot,
    current: Snapshot,
    ref: string,
    detail?: 'declarations' | 'rules' | 'open',
): (RenameComparison & { declarations?: DeclarationDiff; changedRules?: ChangedRules; undecidedRules?: UndecidedRuleChange[] }) | undefined {
    if (!base.syntaxOk || !current.syntaxOk) return undefined;
    const before = comparisonDeclarations(base.index, base.resolveFile, base.expressionFacts.values());
    const after = comparisonDeclarations(current.index, current.resolveFile, current.expressionFacts.values());
    const { comparison, pairs } = compareRenameDeclarations([...new Set(before.values())], [...new Set(after.values())], ref);
    if (detail === undefined) return comparison;
    if (detail === 'open' && ![...before.keys(), ...after.keys()].some((node) => node.$type === 'UndecidedDecl')) return comparison;
    const oldAnchors = new Map<ComparisonDeclaration, Anchor>();
    const newAnchors = new Map<ComparisonDeclaration, Anchor>();
    for (const { from, to, renamed } of pairs) {
        const anchor = { key: `pair:${oldAnchors.size}`, renamed };
        oldAnchors.set(from, anchor);
        newAnchors.set(to, anchor);
    }
    const modelErrors = (snapshot: Snapshot) => snapshot.diagnostics.some(({ severity, file }) => severity === 'error' && file.endsWith('.dt'));
    const reliable = !modelErrors(base) && !modelErrors(current) && !comparison.diagnostics.some(({ severity }) => severity === 'error');
    const oldContent = declarationContent(before, oldAnchors, 'base', base.resolveFile, base.expressionFacts.values(), true);
    const newContent = declarationContent(after, newAnchors, 'candidate', current.resolveFile, current.expressionFacts.values(), true);
    const declarations = compareDeclarations(oldContent.declarations, newContent.declarations, reliable);
    const facts = new Map([...base.expressionFacts, ...current.expressionFacts]);
    const compare = ruleComparator(facts, [base.sourceModel, current.sourceModel], reliable);
    const { report: rules, affectedCallers } = changedRules(declarations, oldContent.ruleClauses, newContent.ruleClauses, reliable, compare);
    const undecidedRules = undecidedRuleChanges(declarations, affectedCallers);
    if (detail === 'open') return { ...comparison, undecidedRules };
    return detail === 'rules'
        ? { ...comparison, changedRules: rules, undecidedRules }
        : { ...comparison, declarations: declarationDiff(declarations, undecidedRules) };
}
