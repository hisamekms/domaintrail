import type { DeliveryPreview, WindowPreview, WindowScope } from './question-preview.js';
import type { Obligation, QuestionResult } from './question-answers.js';
import type { QuestionDelivery, QuestionIdentityContext, transitionIdentity } from './question-identity.js';
import type { Expr } from '../source-model.js';

export interface RequesterPredicate {
    expression: Expr;
    participants: ReadonlyMap<string, string>;
}

export interface RequesterObligation {
    obligation: Obligation;
    identity: string;
    promptKey: string;
    context: QuestionIdentityContext;
    ruleLabel?: string;
    originatingRules?: readonly string[];
    enteredState?: string;
    deliveries?: readonly QuestionDelivery[];
    transitions?: readonly ReturnType<typeof transitionIdentity>[];
    predicate?: RequesterPredicate;
    ruleCondition?: RequesterPredicate;
    deliveryEffect?: DeliveryPreview;
    windowRelation?: WindowScope;
}

export interface OrderResidual {
    shape: unknown;
    predicate: RequesterPredicate;
    missingBinding: boolean;
    uncoveredCases?: readonly (readonly { aggregate: string; state?: string; absent: boolean }[])[];
    rule: { id: string; label: string };
    immediate: boolean;
    immediateOnly: boolean;
    guardChanges: readonly {
        command: string;
        aggregate: string;
        from?: string;
        to?: string;
    }[];
}

/** A sidecar for one requester evaluation. Report values contain no sheet fields. */
export function questionOccurrences() {
    const details = new WeakMap<Obligation, RequesterObligation>();
    const merged = new WeakMap<Obligation[], Obligation[]>();
    const previews = new Map<string, { window?: WindowPreview; deliveries: DeliveryPreview[] }>();
    const residuals = new WeakMap<QuestionResult, OrderResidual[]>();
    const raw = (obligations: Obligation[]) => merged.get(obligations) ?? obligations;
    return {
        record(obligation: Obligation, metadata: Omit<RequesterObligation, 'obligation'>) {
            details.set(obligation, { obligation, ...metadata });
        },
        merge(result: Obligation[], inputs: Obligation[][]) {
            merged.set(result, inputs.flatMap(raw));
        },
        obligations(obligations: Obligation[] = []) {
            return raw(obligations).map((obligation) => details.get(obligation)!);
        },
        setPreviews(finding: string, path: string, order: string, evidence: { window?: WindowPreview; deliveries: DeliveryPreview[] }) {
            previews.set(`${finding}/${path}/${order}`, evidence);
        },
        previews(finding: string, path: string, order: string) {
            return previews.get(`${finding}/${path}/${order}`);
        },
        setResidual(result: QuestionResult, residual: OrderResidual[]) {
            residuals.set(result, residual);
        },
        residual(result?: QuestionResult) {
            return (result && residuals.get(result)) ?? [];
        },
    };
}

export type QuestionOccurrences = ReturnType<typeof questionOccurrences>;
export type AskEvaluation = { occurrences: QuestionOccurrences; context: QuestionIdentityContext };
