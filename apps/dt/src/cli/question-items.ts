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
                            if (Object.keys(itemResult).length) evidence.result = itemResult;
                            if (result.review) evidence.review = result.review[item.question];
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
        if (group.evidence.every(({ result }) => result?.answer)) group.status = 'answered';
    }
    return groups;
}
