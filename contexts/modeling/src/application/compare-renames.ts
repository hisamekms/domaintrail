import { compareRenameDeclarations, type ComparisonDeclaration, type RenameComparison } from '../domain/rename-tracking.js';
import { declarationDiff, type DeclarationDiff } from '../domain/declaration-diff.js';
import { declarationContent, type Anchor } from '../infrastructure/syntax/declaration-content.js';
import { comparisonDeclarations } from '../infrastructure/syntax/rename-declarations.js';
import type { DomainAnalysis } from './analyze.js';

type Snapshot = Pick<DomainAnalysis, 'syntaxOk' | 'index' | 'resolveFile' | 'expressionFacts' | 'diagnostics'>;

/** Compares parsed snapshots. A recovered parse cannot establish that a declaration is absent. */
export function compareRenames(
    base: Snapshot,
    current: Snapshot,
    ref: string,
    includeDeclarations = false,
): (RenameComparison & { declarations?: DeclarationDiff }) | undefined {
    if (!base.syntaxOk || !current.syntaxOk) return undefined;
    const before = comparisonDeclarations(base.index, base.resolveFile, base.expressionFacts.values());
    const after = comparisonDeclarations(current.index, current.resolveFile, current.expressionFacts.values());
    const { comparison, pairs } = compareRenameDeclarations([...new Set(before.values())], [...new Set(after.values())], ref);
    if (!includeDeclarations) return comparison;
    const oldAnchors = new Map<ComparisonDeclaration, Anchor>();
    const newAnchors = new Map<ComparisonDeclaration, Anchor>();
    for (const { from, to, renamed } of pairs) {
        const anchor = { key: `pair:${oldAnchors.size}`, renamed };
        oldAnchors.set(from, anchor);
        newAnchors.set(to, anchor);
    }
    const modelErrors = (snapshot: Snapshot) => snapshot.diagnostics.some(({ severity, file }) => severity === 'error' && file.endsWith('.dt'));
    const reliable = !modelErrors(base) && !modelErrors(current) && !comparison.diagnostics.some(({ severity }) => severity === 'error');
    return {
        ...comparison,
        declarations: declarationDiff(
            declarationContent(before, oldAnchors, 'base', base.resolveFile, base.expressionFacts.values()),
            declarationContent(after, newAnchors, 'candidate', current.resolveFile, current.expressionFacts.values()),
            reliable,
        ),
    };
}
