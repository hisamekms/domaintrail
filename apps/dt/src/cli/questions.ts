import { policyList, policyQuestions, type DomainModel, type PolicyQuestion } from '@domaintrail/modeling';

export function questionReport(model: DomainModel, all: boolean) {
    const questions = policyQuestions(model);
    const unanswered = questions.filter(({ answer }) => !answer);
    return {
        questions: all ? questions : unanswered,
        totals: {
            policies: policyList(model).length,
            answered: questions.length - unanswered.length,
            unanswered: unanswered.length,
        },
    };
}

function questionLine({ after, command, pairs, runByPolicies, answer }: PolicyQuestion): string {
    const byKind = new Map<string | undefined, PolicyQuestion['pairs']>();
    for (const pair of pairs) {
        const { kind } = pair;
        if (!byKind.has(kind)) byKind.set(kind, []);
        byKind.get(kind)!.push(pair);
    }
    const rejections = [...byKind].map(([kind, group]) => {
        const label = kind ? ` (kind ${kind})` : '';
        const transitions = group.map(({ from, to }) => `${from} -> ${to}`).join(', ');
        const accepted = group[0].acceptedStates.join(' or ');
        const inKind = kind ? ` in kind ${kind}` : '';
        return `after ${after}${label}: ${transitions}. Then ${command} is rejected (${command} needs ${accepted}${inKind}).`;
    });
    const issuers = runByPolicies.length
        ? `is run by ${runByPolicies.length === 1 ? 'policy' : 'policies'} ${runByPolicies.join(', ')}`
        : 'is not run by any policy';
    const decision = !answer
        ? ''
        : answer.kind === 'compensate'
          ? ` Answer: compensate by ${answer.policy}.`
          : ` Answer: ${answer.kind} ${JSON.stringify(answer.reason)}.`;
    return `  ${rejections.join(' ')} ${after} ${issuers}.${decision}`;
}

export function questionText({ questions, totals }: ReturnType<typeof questionReport>, all: boolean): string[] {
    const lines: string[] = [];
    let previous: string | undefined;
    for (const question of questions) {
        const { policy, event, aggregate, command, file, line } = question;
        if (policy !== previous) lines.push(`${policy} (when ${event} -> ${aggregate}.${command})  ${file}:${line}`);
        lines.push(questionLine(question));
        previous = policy;
    }
    const answered = all ? `, ${totals.answered} answered` : '';
    const hint = totals.unanswered ? ' (answer with `after <command>: accept|prevent|compensate by`, see `dt guide questions`)' : '';
    const policies = totals.policies === 1 ? 'policy' : 'policies';
    lines.push(`${totals.unanswered} unanswered question(s)${answered} in ${totals.policies} ${policies}${hint}.`);
    return lines;
}
