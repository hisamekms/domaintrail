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
    enteredState?: string;
    deliveries?: readonly QuestionDelivery[];
    transitions?: readonly ReturnType<typeof transitionIdentity>[];
    predicate?: RequesterPredicate;
    ruleCondition?: RequesterPredicate;
}

export interface AdmissionResidual {
    shape: unknown;
    predicate: RequesterPredicate;
    missingBinding: boolean;
    immediate: boolean;
}

/** A sidecar for one requester evaluation. Report values contain no sheet fields. */
export function questionOccurrences() {
    const details = new WeakMap<Obligation, RequesterObligation>();
    const merged = new WeakMap<Obligation[], Obligation[]>();
    const residuals = new WeakMap<QuestionResult, AdmissionResidual[]>();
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
        setResidual(result: QuestionResult, residual: AdmissionResidual[]) {
            residuals.set(result, residual);
        },
        residual(result?: QuestionResult) {
            return (result && residuals.get(result)) ?? [];
        },
    };
}

export type QuestionOccurrences = ReturnType<typeof questionOccurrences>;
export type AskEvaluation = { occurrences: QuestionOccurrences; context: QuestionIdentityContext };
