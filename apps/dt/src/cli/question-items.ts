import { commandId, stableQuestionId, type PolicyQuestion, type QuestionResult, type questionAnswers } from '@domaintrail/modeling';

type Finding = PolicyQuestion['findings'][number];
type Path = Finding['paths'][number];
type Topic = PolicyQuestion['topics'][number];

export function topicFindings({ findings }: Pick<PolicyQuestion, 'findings'>, { emitter }: Topic): Finding[] {
    const id = emitter ? commandId(emitter.aggregate, emitter.command) : undefined;
    return findings.filter(({ edge }) => edge.emitter?.id === id);
}

interface Evidence {
    findingId: string;
    pathId: string;
    order: 'pathFirst' | 'emitterFirst';
    result?: QuestionResult;
}

interface Item {
    id: string;
    topic: string;
    first: string;
    second: string;
    question: 'admission' | 'outcome';
    status: 'open' | 'answered';
}

export interface FindingGroup extends Item {
    evidence: Evidence[];
}

export function* pathItems(topic: string, finding: Finding, path: Path): Generator<Item & { evidence: Evidence }> {
    const emitter = finding.edge.emitter?.id ?? finding.edge.event;
    for (const order of ['pathFirst', 'emitterFirst'] as const) {
        const [first, second] = order === 'pathFirst' ? [path.initiator.id, emitter] : [emitter, path.initiator.id];
        for (const question of ['admission', 'outcome'] as const) {
            yield {
                id: stableQuestionId([topic, first, second, question]),
                topic,
                first,
                second,
                question,
                status: 'open',
                evidence: { findingId: finding.id, pathId: path.id, order },
            };
        }
    }
}

export function modelFindingGroups(questions: PolicyQuestion[], coverage?: ReturnType<typeof questionAnswers>) {
    const groups = new Map<string, FindingGroup>();
    for (const question of questions) {
        for (const topic of question.topics) {
            for (const finding of topicFindings(question, topic)) {
                for (const path of finding.paths) {
                    const results = new Map<Evidence['order'], ReturnType<NonNullable<typeof coverage>['evaluate']>>();
                    for (const { evidence, ...item } of pathItems(topic.id, finding, path)) {
                        if (coverage) {
                            const result = results.get(evidence.order) ?? coverage.evaluate(finding, path, evidence.order);
                            results.set(evidence.order, result);
                            const itemResult = result[item.question];
                            if (Object.keys(itemResult).length) evidence.result = itemResult;
                        }
                        const group = groups.get(item.id);
                        if (group) group.evidence.push(evidence);
                        else groups.set(item.id, { ...item, evidence: [evidence] });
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
