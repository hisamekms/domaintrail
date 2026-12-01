import { commandId, questionItemId, type PolicyQuestion, type QuestionResult, type questionAnswers } from '@domaintrail/modeling';

type Finding = PolicyQuestion['findings'][number];
type Path = Finding['paths'][number];
type Topic = PolicyQuestion['topics'][number];

export function topicFindings({ findings }: Pick<PolicyQuestion, 'findings'>, { emitter }: Topic): Finding[] {
    const id = emitter ? commandId(emitter.aggregate, emitter.command) : undefined;
    return findings.filter(({ edge }) => edge.emitter?.id === id);
}

type Review = NonNullable<NonNullable<Parameters<ReturnType<typeof questionAnswers>['evaluate']>[3]>['review']>;

interface Evidence {
    findingId: string;
    pathId: string;
    order: 'pathFirst' | 'emitterFirst';
    result?: QuestionResult;
    review?: Review['admission'];
    row?: ReturnType<typeof decisionRow>;
}

interface Item {
    id: string;
    topic: string;
    first: string;
    second: string;
    question: 'admission' | 'outcome';
    status: 'open' | 'answered';
    alternative?: 'direct';
}

export interface FindingGroup extends Item {
    evidence: Evidence[];
}

export function decisionRow(order: Pick<Item, 'first' | 'second'>, question: Item['question'], result?: QuestionResult) {
    const answer = result?.answer;
    return {
        order,
        guard: answer?.unknownTerms ?? [],
        attempt: order.second,
        decision: answer?.decision ?? 'open',
        basis: answer?.basis ?? null,
        requiredEffect: question === 'outcome' && answer?.decision === 'required' ? answer.reading : null,
        timing: question === 'admission' ? 'attempt' : 'afterFollowUps',
        obligations: result?.obligations ?? [],
    } as const;
}

export const directAlternative = (finding: Finding, path: Path) =>
    path.kind === 'direct' && !path.unresolved && path.initiator.id !== finding.paths.find((candidate) => !candidate.unresolved)?.initiator.id;

export function* pathItems(topic: string, finding: Finding, path: Path): Generator<Item & { evidence: Evidence }> {
    const emitter = finding.edge.emitter?.id ?? finding.edge.event;
    for (const order of ['pathFirst', 'emitterFirst'] as const) {
        const [first, second] = order === 'pathFirst' ? [path.initiator.id, emitter] : [emitter, path.initiator.id];
        for (const question of ['admission', 'outcome'] as const) {
            yield {
                id: questionItemId(topic, first, second, question),
                topic,
                first,
                second,
                question,
                status: 'open',
                ...(directAlternative(finding, path) && { alternative: 'direct' }),
                evidence: { findingId: finding.id, pathId: path.id, order },
            };
        }
    }
}

export const evidenceKey = ({ findingId, pathId, order }: Pick<Evidence, 'findingId' | 'pathId' | 'order'>): string => `${findingId}/${pathId}/${order}`;

export const evidenceAnswered = ({ result }: Evidence): boolean =>
    !!result?.answer && !result.obligations?.some(({ closable, dischargedBy }) => closable && !dischargedBy);

export function groupObligations(evidence: Evidence[]) {
    const lines = new Map<string, NonNullable<QuestionResult['obligations']>[number]>();
    for (const { result } of evidence) {
        for (const obligation of result?.obligations ?? []) {
            const key = JSON.stringify([obligation.kind, obligation.subject, obligation.detail, obligation.closable]);
            const prior = lines.get(key);
            if (!prior || !obligation.dischargedBy) lines.set(key, obligation);
        }
    }
    return [...lines.values()];
}

export function modelFindingGroups(questions: PolicyQuestion[], coverage?: ReturnType<typeof questionAnswers>, review = false) {
    const groups = new Map<string, FindingGroup>();
    for (const question of questions) {
        for (const topic of question.topics) {
            for (const finding of topicFindings(question, topic)) {
                for (const path of finding.paths) {
                    const results = new Map<Evidence['order'], { answers: ReturnType<NonNullable<typeof coverage>['evaluate']>; review?: Review }>();
                    for (const { evidence, ...item } of pathItems(topic.id, finding, path)) {
                        if (coverage) {
                            let result = results.get(evidence.order);
                            if (!result) {
                                const details = review ? { admission: { rules: [] }, outcome: { rules: [] } } : undefined;
                                result = { answers: coverage.evaluate(finding, path, evidence.order, { review: details }), review: details };
                                results.set(evidence.order, result);
                            }
                            const itemResult = result.answers[item.question];
                            if (Object.keys(itemResult).length > 1 || itemResult.testCredit !== 'none') evidence.result = itemResult;
                            const details = result.review?.[item.question];
                            if (details && (details.rules.length || details.region?.length || details.immediate?.length)) evidence.review = details;
                        }
                        const group = groups.get(item.id);
                        if (group) {
                            group.evidence.push(evidence);
                            if (!item.alternative) delete group.alternative;
                        } else groups.set(item.id, { ...item, evidence: [evidence] });
                    }
                }
            }
        }
    }
    for (const group of groups.values()) {
        if (group.evidence.every(evidenceAnswered)) group.status = 'answered';
    }
    return groups;
}
