import { ruleCommandCatalogs } from '@domaintrail/generation';
import {
    elementOf,
    orderIdentityContext,
    questionIdentity,
    ruleClauseId,
    ruleReading,
    semanticIROf,
    type DomainModel,
    type ExprModel,
    type Obligation,
    type PolicyQuestion,
    type RuleClauseModel,
    type questionAnswers,
} from '@domaintrail/modeling';
import type { compareQuestions } from './question-baseline.js';
import { evidenceAnswered, evidenceKey, topicFindings, type FindingGroup } from './question-items.js';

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

type RuleVersion = NonNullable<ReturnType<ReturnType<typeof rules>['get']>>;

function declarationValue(rule: RuleVersion | undefined, key: 'label' | 'participants' | 'form' | 'body') {
    if (key === 'participants') return JSON.stringify(rule?.participants.map(({ unique: _unique, ...participant }) => participant));
    if (key === 'form') return JSON.stringify(rule?.clauses.map(({ form }) => form));
    if (key === 'body') return JSON.stringify(rule?.clauses.map(clauseValue));
    return JSON.stringify(rule?.label);
}

function clauseValue({ body, participant, command }: RuleClauseModel) {
    return JSON.stringify([body, participant, command]);
}

function clauseChanges(old?: RuleVersion, next?: RuleVersion) {
    const before = new Map(old?.clauses.map((clause) => [clause.form, clause]));
    const after = new Map(next?.clauses.map((clause) => [clause.form, clause]));
    return [...new Set([...before.keys(), ...after.keys()])].flatMap((form) => {
        const old = before.get(form);
        const next = after.get(form);
        if (old && next && clauseValue(old) === clauseValue(next)) return [];
        const change: Change = !old ? 'added' : !next ? 'removed' : 'changed';
        return [{ form, change, before: old, after: next }];
    });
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
        return [{ id, change, fields, before: old, after: next, clauses: clauseChanges(old, next) }];
    });
}

type RuleChange = ReturnType<typeof compareRules>[number];
type QuestionModel = Parameters<typeof compareQuestions>[0];

function refusalShape(version: RuleVersion) {
    const aliases = new Map(version.participants.map(({ name }, index) => [name, index]));
    const normalize = (value: unknown, scope = aliases): unknown => {
        if (Array.isArray(value)) return value.map((item) => normalize(item, scope));
        if (!value || typeof value !== 'object') return value;
        const expression = value as Partial<ExprModel>;
        if (expression.k === 'name') return { ...expression, name: scope.get(expression.name!) ?? expression.name };
        if (expression.k === 'ruleState' || expression.k === 'ruleChange') {
            return { ...expression, participant: scope.get(expression.participant!) ?? expression.participant };
        }
        if (expression.k === 'binary' && (expression.op === 'and' || expression.op === 'or')) {
            const { op } = expression;
            const terms = (operand?: ExprModel): ExprModel[] =>
                !operand ? [] : operand.k === 'binary' && operand.op === op ? [...terms(operand.left), ...terms(operand.right)] : [operand];
            const operands = [...terms(expression.left), ...terms(expression.right)].map((operand) => JSON.stringify(normalize(operand, scope))).sort();
            return { k: expression.k, op, operands };
        }
        const local = new Map(scope);
        if ('param' in expression && expression.param) local.delete(expression.param);
        if ('bindings' in value && Array.isArray(value.bindings)) {
            for (const name of value.bindings) local.delete(name);
        }
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item, key === 'body' || key === 'keys' ? local : scope)]));
    };
    return JSON.stringify([
        version.participants.map(({ name: _name, unique: _unique, ...participant }) => participant),
        version.clauses
            .slice()
            .sort((a, b) => a.form.localeCompare(b.form))
            .map(({ form, body, participant, command }) => [form, normalize(body), participant && aliases.get(participant), command]),
    ]);
}

type RefusalCatalogChange =
    | { kind: 'refusalCatalog'; rule: string; command: string; change: 'removed' | 'added' }
    | { kind: 'refusalReplacement'; command: string; before: string; after: string; beforeReading: string; afterReading: string };

export function refusalChanges(current: QuestionModel, baseline: QuestionModel, declarations: RuleChange[]) {
    const catalog = (analysis: QuestionModel) =>
        analysis.sourceModel && analysis.model.elements.some((element) => element.kind === 'rule' && element.rule.clauses.some(({ form }) => form === 'never'))
            ? ruleCommandCatalogs(analysis.model, semanticIROf(analysis)).refusals
            : new Map<string, string[]>();
    const before = catalog(baseline);
    const after = catalog(current);
    const commands = [...new Set([...before.keys(), ...after.keys()])].sort();
    const commandsFor = (catalog: ReturnType<typeof ruleCommandCatalogs>['refusals'], rule: string) =>
        commands.filter((command) => catalog.get(command)?.includes(rule));
    const removed = declarations.filter(({ before, after }) => !after && before?.clauses.some(({ form }) => form === 'never'));
    const added = declarations.filter(({ before, after }) => !before && after?.clauses.some(({ form }) => form === 'never'));
    const identities = new Map<string, string | undefined>(removed.map(({ id }) => [id, undefined]));
    const byShape = (entries: RuleChange[], phase: 'before' | 'after') => {
        const groups = new Map<string, string[]>();
        for (const entry of entries) {
            const shape = refusalShape(entry[phase]!);
            const ids = groups.get(shape) ?? [];
            ids.push(entry.id);
            groups.set(shape, ids);
        }
        return groups;
    };
    const additions = byShape(added, 'after');
    for (const [shape, ids] of byShape(removed, 'before')) {
        const candidates = additions.get(shape);
        if (ids.length === 1 && candidates?.length === 1) identities.set(ids[0], candidates[0]);
    }
    for (const { id, before, after } of declarations) {
        if (after && before?.clauses.some(({ form }) => form === 'never') && !after.clauses.some(({ form }) => form === 'never')) identities.set(id, undefined);
    }
    const renamedFrom = new Map([...identities].flatMap(([from, to]) => (to ? ([[to, from]] as const) : [])));
    const reading = (model: DomainModel, id: string) => {
        const rule = elementOf(model, id);
        return (rule?.kind === 'rule' && rule.rule.clauses.find(({ form }) => form === 'never')?.reading) || id;
    };
    const catalogChanges = commands.flatMap<RefusalCatalogChange>((command) => {
        const old = before.get(command) ?? [];
        const next = after.get(command) ?? [];
        const removed = old.filter((rule) => !next.includes(identities.get(rule) ?? rule));
        const added = next.filter((rule) => !old.includes(renamedFrom.get(rule) ?? rule));
        if (removed.length === 1 && added.length === 1) {
            return [
                {
                    kind: 'refusalReplacement',
                    command,
                    before: removed[0],
                    after: added[0],
                    beforeReading: reading(baseline.model, removed[0]),
                    afterReading: reading(current.model, added[0]),
                },
            ];
        }
        return [
            ...removed.map((rule) => ({ kind: 'refusalCatalog' as const, rule, command, change: 'removed' as const })),
            ...added.map((rule) => ({ kind: 'refusalCatalog' as const, rule, command, change: 'added' as const })),
        ];
    });
    const identityChanges = [...identities].map(([rule, renamedTo]) => ({
        kind: 'refusalIdentity' as const,
        rule,
        renamedTo,
        commands: [...new Set([...commandsFor(before, rule), ...(renamedTo ? commandsFor(after, renamedTo) : [])])].sort(),
    }));
    return [
        ...identityChanges.filter(
            ({ rule, renamedTo, commands }) =>
                renamedTo ||
                !commands.length ||
                commands.some(
                    (command) => !catalogChanges.some((change) => change.kind === 'refusalReplacement' && change.before === rule && change.command === command),
                ),
        ),
        ...catalogChanges,
    ];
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

function obligationKey({ kind, subject }: Obligation) {
    return JSON.stringify([
        kind,
        subject.participant,
        subject.aggregate,
        subject.fields?.slice().sort(),
        subject.events?.slice().sort(),
        subject.commands?.slice().sort(),
    ]);
}

const obligationValue = (line: Obligation) => JSON.stringify([obligationKey(line), line.detail, line.closable, line.dischargedBy?.clause]);

export function obligationChanges(before: readonly Obligation[], after: readonly Obligation[]) {
    const remaining = [...after];
    // Match identical lines first so multiple paths with the same question do not produce spurious changes.
    const unmatched = before.filter((line) => {
        const value = obligationValue(line);
        const index = remaining.findIndex((next) => value === obligationValue(next));
        if (index === -1) return true;
        remaining.splice(index, 1);
        return false;
    });
    const removed = unmatched.map((line) => {
        const key = obligationKey(line);
        const index = remaining.findIndex((next) => key === obligationKey(next));
        const next = index === -1 ? undefined : remaining.splice(index, 1)[0];
        return { kind: 'obligation' as const, change: (next ? 'changed' : 'removed') as Change, before: line, after: next };
    });
    return [...removed, ...remaining.map((line) => ({ kind: 'obligation' as const, change: 'added' as const, before: undefined, after: line }))];
}

const refusing = new Set(['refused', 'refusedWhen', 'refusedOnChange']);
const accepting = new Set(['accepted', 'acceptedWhen', 'availability']);

function decisionChange(prior: Evidence | undefined, entry: Evidence | undefined, editedClauses: ReadonlySet<string>, itemStatusChanged = false) {
    const old = prior?.result?.answer;
    const next = entry?.result?.answer;
    const before = (prior && (!itemStatusChanged || evidenceAnswered(prior)) && old?.decision) || ('open' as const);
    const after = (entry && (!itemStatusChanged || evidenceAnswered(entry)) && next?.decision) || ('open' as const);
    const editedRule = [old, next].some((answer) => !!answer?.rule && editedClauses.has(answer.rule.clause));
    const flip = before !== 'open' && (after === 'open' || (refusing.has(before) && accepting.has(after)) || (accepting.has(before) && refusing.has(after)));
    const untouched = before === 'open' && after !== 'open' && !!next?.rule && !editedRule;
    if (!flip && !untouched) return undefined;
    return { kind: 'decision' as const, before, after, editedRule, beforeRule: old?.rule?.id, afterRule: next?.rule?.id };
}

function evidenceChanges(prior: Evidence | undefined, entry: Evidence | undefined, editedClauses: ReadonlySet<string>) {
    const decision = prior && entry && decisionChange(prior, entry, editedClauses);
    if (decision) return [decision];
    const oldRules = new Map(prior?.review?.rules.map(({ rule, coverage }) => [rule.clause, coverage]));
    const writesChanged = prior?.review?.writes && entry?.review?.writes && prior.review.writes !== entry.review.writes;
    return (writesChanged ? (entry.review?.rules ?? []) : []).flatMap(({ rule, coverage }) => {
        if (!oldRules.has(rule.clause) || editedClauses.has(rule.clause)) return [];
        return (['necessaryChange', 'bears'] as const).flatMap((metric) => {
            const before = oldRules.get(rule.clause)?.[metric] ?? null;
            const after = coverage?.[metric] ?? null;
            return JSON.stringify(before) !== JSON.stringify(after)
                ? [{ kind: 'coverage' as const, rule: rule.id, clause: rule.clause, metric, before, after }]
                : [];
        });
    });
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

export function compactEvidence({ result, review, row: _row, ...reference }: Evidence, includeObligations = true) {
    const compact = compactResult(result);
    return {
        ...reference,
        result: compact && (includeObligations ? compact : { ...compact, obligations: undefined }),
        review: review && {
            ...(review.region && { region: review.region }),
            ...(review.immediate && { immediate: review.immediate }),
            rules: review.rules.map(({ rule, result }) => ({ ruleId: rule.id, clause: rule.clause, result: compactResult(result) })),
        },
    };
}

function coverageValue(entry: Evidence) {
    return JSON.stringify(compactEvidence(entry), (_key, value: unknown) => (typeof value === 'string' ? value.replace(/[ \t]+/g, ' ').trim() : value));
}

function editedRuleClauses(ruleChanges: RuleChange[]) {
    return new Set(
        ruleChanges.flatMap(({ id, clauses, fields, before, after }) =>
            fields.includes('participants')
                ? [...(before?.clauses ?? []), ...(after?.clauses ?? [])].map(({ form }) => ruleClauseId(id, form))
                : clauses.map(({ form }) => ruleClauseId(id, form)),
        ),
    );
}

/** Compare each before/after pair before the check review collapses equivalent decision changes. */
export function compareRequesterDecisions(
    current: ReadonlyMap<string, FindingGroup>,
    baseline: ReadonlyMap<string, FindingGroup>,
    {
        beforePaths,
        afterPaths,
        ruleChanges,
        requesterPairs,
    }: Pick<ReturnType<typeof compareReview>, 'beforePaths' | 'afterPaths' | 'ruleChanges' | 'requesterPairs'>,
    selectedTopic?: string,
) {
    const editedClauses = editedRuleClauses(ruleChanges);
    return [...current.values()].flatMap(({ id, topic, first, second, question, status }) => {
        const old = baseline.get(id);
        if (!old || (selectedTopic !== undefined && topic !== selectedTopic)) return [];
        const pathContext = (entry: Evidence, paths: typeof beforePaths) => {
            const match = paths.get(topic)?.get(`${entry.findingId}/${entry.pathId}`);
            return match && orderIdentityContext(match.finding, match.path, entry.order);
        };
        const answerValue = (entry: Evidence) => {
            const answer = entry.result?.answer;
            return answer && [answer.decision, answer.basis, answer.rule?.clause ?? null, answer.reach?.slice().sort() ?? []];
        };
        return (requesterPairs?.get(id) ?? []).flatMap(({ prior, entry, statusFallback }) => {
            const change = statusFallback
                ? decisionChange(prior, entry, editedClauses, true)
                : (decisionChange(prior, entry, editedClauses) ?? (status !== old.status ? decisionChange(prior, entry, editedClauses, true) : undefined));
            if (!change) return [];
            const before = pathContext(prior, beforePaths);
            const after = pathContext(entry, afterPaths);
            return [
                {
                    ...change,
                    topic,
                    question,
                    order: { first, second },
                    identity: questionIdentity('review', after ?? before ?? { topic, first, second }, undefined, [
                        question,
                        [change.before, before ?? null, answerValue(prior) ?? null],
                        [change.after, after ?? null, answerValue(entry) ?? null],
                    ]),
                },
            ];
        });
    });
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
    forRequester = false,
) {
    const ruleChanges = compareRules(current, baseline, coverage, previousCoverage);
    const changedRules = new Set<string>(ruleChanges.map(({ id }) => id));
    const editedClauses = editedRuleClauses(ruleChanges);
    const changes: ({
        topic: string;
        item: string;
        order: { first: string; second: string };
        question: FindingGroup['question'];
        evidence: Pick<Evidence, 'findingId' | 'pathId' | 'order'>;
    } & (ReturnType<typeof evidenceChanges>[number] | ReturnType<typeof obligationChanges>[number]))[] = [];
    const requesterPairs = forRequester ? new Map<string, { prior: Evidence; entry: Evidence; statusFallback?: true }[]>() : undefined;
    const beforePaths = pathsByTopic(comparison.previous);
    const afterPaths = pathsByTopic(questions);
    const unresolved: { kind: 'unresolved'; topic: string; change: 'added' | 'removed'; findingId: string; pathId: string; reason?: string }[] = [];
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
            if (old?.path.unresolved !== next?.path.unresolved) {
                const { finding, path } = (next?.path.unresolved ? next : old)!;
                unresolved.push({
                    kind: 'unresolved',
                    topic,
                    change: next?.path.unresolved ? 'added' : 'removed',
                    findingId: finding.id,
                    pathId: path.id,
                    reason: path.unresolvedReason,
                });
            }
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
        const replaced = new Set<string>();
        const newEvidence: Evidence[] = [];
        const itemChanges: typeof changes = [];
        const itemDecisions: NonNullable<ReturnType<typeof decisionChange>>[] = [];
        const decisionKeys = new Set<string>();
        const decidedEvidence = new Set<string>();
        const record = (entry: Evidence, deltas: (ReturnType<typeof evidenceChanges>[number] | ReturnType<typeof obligationChanges>[number])[]) => {
            const { findingId, pathId, order } = entry;
            const distinct = deltas.filter((delta) => {
                if (delta.kind !== 'decision') return true;
                decidedEvidence.add(evidenceKey(entry));
                const key = JSON.stringify(delta);
                if (decisionKeys.has(key)) return false;
                decisionKeys.add(key);
                itemDecisions.push(delta);
                return true;
            });
            itemChanges.push(
                ...distinct.map((delta) => ({
                    ...delta,
                    topic: item.topic,
                    item: id,
                    order: { first: item.first, second: item.second },
                    question: item.question,
                    evidence: { findingId, pathId, order },
                })),
            );
        };
        const pairs: { prior: Evidence; entry: Evidence; statusFallback?: true }[] = [];
        requesterPairs?.set(id, pairs);
        const compare = (prior: Evidence | undefined, entry: Evidence) => {
            if (forRequester && prior) pairs.push({ prior, entry });
            const deltas = evidenceChanges(prior, entry, editedClauses);
            if (prior && !deltas.length && coverageValue(prior) === coverageValue(entry)) return;
            record(entry, deltas);
            const key = evidenceKey(entry);
            changed.add(key);
            affected.add(key);
        };
        for (const entry of after?.evidence ?? []) {
            const key = evidenceKey(entry);
            const prior = oldEvidence.get(key);
            if (!prior) newEvidence.push(entry);
            else compare(prior, entry);
            oldEvidence.delete(key);
        }
        // Route IDs can change even when the business order and question stay the same.
        for (const entry of newEvidence) {
            const equivalent = [...oldEvidence.values()].find((prior) => prior.result?.answer?.decision === entry.result?.answer?.decision);
            if (!equivalent) continue;
            const key = evidenceKey(equivalent);
            oldEvidence.delete(key);
            replaced.add(key);
            compare(equivalent, entry);
        }
        for (const entry of newEvidence) {
            if (changed.has(evidenceKey(entry))) continue;
            const prior = oldEvidence.values().next().value;
            if (prior) {
                const key = evidenceKey(prior);
                oldEvidence.delete(key);
                replaced.add(key);
            }
            compare(prior, entry);
        }
        const obligations = (group: FindingGroup | undefined) => {
            const lines = new Map<string, [Obligation, Evidence]>();
            for (const entry of group?.evidence ?? []) {
                for (const line of entry.result?.obligations ?? []) lines.set(obligationValue(line), [line, entry]);
            }
            return new Map(lines.values());
        };
        const oldObligations = obligations(before);
        const newObligations = obligations(after);
        for (const delta of obligationChanges([...oldObligations.keys()], [...newObligations.keys()])) {
            const entry = delta.after ? newObligations.get(delta.after)! : oldObligations.get(delta.before!)!;
            record(entry, [delta]);
        }
        if (before && after && before.status !== after.status) {
            const losing = after.status === 'open';
            const prior = before.evidence.find((entry) => evidenceAnswered(entry) === losing);
            const entry = after.evidence.find((entry) => evidenceAnswered(entry) !== losing);
            const represented = itemDecisions.some((delta) => (losing ? delta.after === 'open' : delta.before === 'open'));
            if (!represented && prior && entry) {
                const decision = decisionChange(prior, entry, editedClauses, true);
                if (decision) {
                    const key = evidenceKey(entry);
                    if (forRequester) pairs.push({ prior, entry, statusFallback: true });
                    record(entry, [decision]);
                    changed.add(key);
                    affected.add(key);
                }
            }
        }
        changes.push(...itemChanges.filter((change) => change.kind !== 'coverage' || !decidedEvidence.has(evidenceKey(change.evidence))));
        const change = !before ? 'added' : !after ? 'removed' : changed.size || oldEvidence.size ? 'changed' : undefined;
        if (after && (change || affected.size)) {
            comparison.affectedItems.add(id);
            comparison.affectedEvidence.set(id, affected);
            comparison.topicIds.add(item.topic);
            if (change === 'changed') comparison.attributeAffectedTopics.add(item.topic);
        }
        const previous = before?.evidence.filter((entry) => {
            const key = evidenceKey(entry);
            return changed.has(key) || oldEvidence.has(key) || replaced.has(key);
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
    return { ruleChanges, topics, beforePaths, afterPaths, changes, unresolved, requesterPairs };
}
