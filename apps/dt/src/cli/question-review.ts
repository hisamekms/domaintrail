import { ruleReading, type DomainModel, type PolicyQuestion, type questionAnswers } from '@domaintrail/modeling';
import type { compareQuestions } from './question-baseline.js';
import { evidenceKey, topicFindings, type FindingGroup } from './question-items.js';

type Finding = PolicyQuestion['findings'][number];
type Path = Finding['paths'][number];
type Coverage = ReturnType<typeof questionAnswers>;
type Evidence = FindingGroup['evidence'][number];
type Change = 'added' | 'removed' | 'changed';

function rules(model: DomainModel, coverage: Coverage) {
    const unmatched = new Set(coverage.unmatched().map(({ id }) => id));
    return new Map(
        model.elements.flatMap((element) => {
            if (element.kind !== 'rule') return [];
            const { participants, clauses } = element.rule;
            return [
                [
                    element.id,
                    { label: element.label ?? element.name, participants, clauses, reading: ruleReading(element.rule), unmatched: unmatched.has(element.id) },
                ] as const,
            ];
        }),
    );
}

type RuleVersion = ReturnType<ReturnType<typeof rules>['get']>;

function declarationValue(rule: RuleVersion, key: 'label' | 'participants' | 'form' | 'body') {
    if (key === 'participants') return JSON.stringify(rule?.participants.map(({ unique: _unique, ...participant }) => participant));
    if (key === 'form') return JSON.stringify(rule?.clauses.map(({ form }) => form));
    if (key === 'body') return JSON.stringify(rule?.clauses.map(({ body, participant, command }) => ({ body, participant, command })));
    return JSON.stringify(rule?.label);
}

function compareRules(current: DomainModel, baseline: DomainModel, now: Coverage, previous: Coverage) {
    const before = rules(baseline, previous);
    const after = rules(current, now);
    return [...new Set([...before.keys(), ...after.keys()])].sort().flatMap((id) => {
        const old = before.get(id);
        const next = after.get(id);
        const fields = (['label', 'participants', 'form', 'body'] as const).filter((key) => declarationValue(old, key) !== declarationValue(next, key));
        if (!fields.length && old?.unmatched === next?.unmatched) return [];
        const change = !old ? 'added' : !next ? 'removed' : fields.length ? 'changed' : 'matchingChanged';
        return [{ id, change, fields, before: old, after: next }];
    });
}

function pathsByTopic(questions: PolicyQuestion[]) {
    const topics = new Map<string, Map<string, { finding: Finding; path: Path }>>();
    for (const question of questions) {
        for (const topic of question.topics) {
            const paths = topics.get(topic.id) ?? new Map();
            for (const finding of topicFindings(question, topic)) {
                for (const path of finding.paths) paths.set(`${finding.id}/${path.id}`, { finding, path });
            }
            topics.set(topic.id, paths);
        }
    }
    return topics;
}

function pathBinding({ finding, path }: { finding: Finding; path: Path }) {
    return { delivery: finding.edge.binding, edges: path.edges.map(({ binding }) => binding), relation: path.targetRelation };
}

function compactResult(result: Evidence['result']) {
    if (!result) return undefined;
    const { answer, relatedRules, openReason } = result;
    const reasons = relatedRules?.map(({ id, clause, kind, detail, term }) => ({ id, clause, kind, detail, term }));
    const repeated = new Set(relatedRules?.map(({ id, reading, detail }) => `${reading} (rule ${id}); ${detail}.`));
    const reason = openReason
        ?.split('\n')
        .filter((line) => !repeated.has(line))
        .join('\n');
    const compactAnswer = (answer: NonNullable<Evidence['result']>['answer']) => {
        if (!answer) return undefined;
        const { rule, reading, ...decision } = answer;
        return { ...decision, ruleId: rule?.id, clause: rule?.clause, reading: rule?.reading === reading ? undefined : reading };
    };
    return {
        ...(answer && { answer: compactAnswer(answer) }),
        ...(reason && { openReason: reason }),
        testCredit: result.testCredit,
        ...(result.obligations && { obligations: result.obligations }),
        relatedRules: reasons,
    };
}

export function compactEvidence({ result, review, ...reference }: Evidence) {
    return {
        ...reference,
        result: compactResult(result),
        review: review && {
            ...review,
            rules: review.rules.map(({ rule, result }) => ({ ruleId: rule.id, clause: rule.clause, result: compactResult(result) })),
        },
    };
}

function coverageValue(entry: Evidence) {
    return JSON.stringify(compactEvidence(entry), (_key, value: unknown) => (typeof value === 'string' ? value.replace(/[ \t]+/g, ' ').trim() : value));
}

export function compareReview(
    current: DomainModel,
    baseline: DomainModel,
    coverage: Coverage,
    previousCoverage: Coverage,
    questions: PolicyQuestion[],
    items: ReadonlyMap<string, FindingGroup>,
    previousItems: ReadonlyMap<string, FindingGroup>,
    comparison: ReturnType<typeof compareQuestions>,
) {
    const ruleChanges = compareRules(current, baseline, coverage, previousCoverage);
    const changedRules = new Set<string>(ruleChanges.map(({ id }) => id));
    const beforePaths = pathsByTopic(comparison.previous);
    const afterPaths = pathsByTopic(questions);
    const topics = new Map<
        string,
        {
            paths: { change: Change; before?: { finding: Finding; path: Path }; after?: { finding: Finding; path: Path } }[];
            items: { id: string; question: FindingGroup['question']; change?: Change; before?: FindingGroup; after?: FindingGroup }[];
            ruleIds: Set<string>;
        }
    >();
    const topicOf = (id: string) => {
        const topic = topics.get(id) ?? { paths: [], items: [], ruleIds: new Set<string>() };
        topics.set(id, topic);
        return topic;
    };
    for (const topic of new Set([...beforePaths.keys(), ...afterPaths.keys()])) {
        const before = beforePaths.get(topic) ?? new Map<string, { finding: Finding; path: Path }>();
        const after = afterPaths.get(topic) ?? new Map<string, { finding: Finding; path: Path }>();
        for (const key of new Set([...before.keys(), ...after.keys()])) {
            const old = before.get(key);
            const next = after.get(key);
            if (old && next && JSON.stringify(pathBinding(old)) === JSON.stringify(pathBinding(next))) continue;
            topicOf(topic).paths.push({ change: !old ? 'added' : !next ? 'removed' : 'changed', before: old, after: next });
        }
    }
    for (const id of new Set([...previousItems.keys(), ...items.keys()])) {
        const before = previousItems.get(id);
        const after = items.get(id);
        const item = (after ?? before)!;
        const oldEvidence = new Map(before?.evidence.map((entry) => [evidenceKey(entry), entry]));
        const affected = comparison.affectedEvidence.get(id) ?? new Set<string>();
        const changed = new Set<string>();
        for (const entry of after?.evidence ?? []) {
            const key = evidenceKey(entry);
            const prior = oldEvidence.get(key);
            oldEvidence.delete(key);
            if (prior && coverageValue(prior) === coverageValue(entry)) continue;
            changed.add(key);
            affected.add(key);
        }
        const change = !before ? 'added' : !after ? 'removed' : changed.size || oldEvidence.size ? 'changed' : undefined;
        if (after && (change || affected.size)) {
            comparison.affectedItems.add(id);
            comparison.affectedEvidence.set(id, affected);
            comparison.topicIds.add(item.topic);
            if (change === 'changed') comparison.attributeAffectedTopics.add(item.topic);
        }
        const previous = before?.evidence.filter((entry) => {
            const key = evidenceKey(entry);
            return changed.has(key) || oldEvidence.has(key);
        });
        const current = after?.evidence.filter((entry) => affected.has(evidenceKey(entry)));
        const ruleIds = [before, after]
            .flatMap((group) => group?.evidence.flatMap(({ review }) => review?.rules.map(({ rule }) => rule.id) ?? []) ?? [])
            .filter((rule) => changedRules.has(rule));
        if (change || comparison.affectedItems.has(id) || ruleIds.length) {
            const topic = topicOf(item.topic);
            if (change || current?.length) {
                topic.items.push({
                    id,
                    question: item.question,
                    change,
                    before: before && (previous?.length || before.status !== after?.status) ? { ...before, evidence: previous ?? [] } : undefined,
                    after: after && { ...after, evidence: current ?? [] },
                });
            }
            ruleIds.forEach((rule) => topic.ruleIds.add(rule));
        }
    }
    return { ruleChanges, topics, beforePaths, afterPaths };
}
