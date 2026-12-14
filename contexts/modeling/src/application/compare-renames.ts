import { compareRenameDeclarations, type RenameComparison } from '../domain/rename-tracking.js';
import { comparisonDeclarations } from '../infrastructure/syntax/rename-declarations.js';
import type { DomainAnalysis } from './analyze.js';

type Snapshot = Pick<DomainAnalysis, 'syntaxOk' | 'index' | 'resolveFile' | 'expressionFacts'>;

/** Compares parsed snapshots. A recovered parse cannot establish that a declaration is absent. */
export function compareRenames(base: Snapshot, current: Snapshot, ref: string): RenameComparison | undefined {
    if (!base.syntaxOk || !current.syntaxOk) return undefined;
    return compareRenameDeclarations(
        comparisonDeclarations(base.index, base.resolveFile, base.expressionFacts.values()),
        comparisonDeclarations(current.index, current.resolveFile, current.expressionFacts.values()),
        ref,
    );
}
