import type { Diagnostic } from '@domaintrail/kernel';
import { GrammarUtils } from 'langium';
import { commandId, elementId, functionId } from '../../domain/ids.js';
import type { UndecidedAbout, UndecidedModel, UndecidedRuleModel } from '../../generated/Modeling.js';
import { elementIdOf } from './element-id.js';
import { isAggregate, isFunctionDecl, isKind, type UndecidedCommand, type UndecidedDecl, type UndecidedRuleTarget } from './generated/ast.js';
import { commonFields, includedFields, kindsOf, type ModelIndex } from './model-index.js';
import { siteOf, type FileResolver } from './site.js';

function aspectOf(aspect: string): UndecidedAbout['aspect'] | undefined {
    switch (aspect) {
        case 'admission':
        case 'outcome':
        case 'followUpFailure':
        case 'repeatedEffect':
        case 'equalValue':
            return aspect;
    }
}

const nameOf = (ref: { ref?: { name: string; $container: { name: string } }; $refText: string }) =>
    ref.ref ? elementId(ref.ref.$container.name, ref.ref.name) : ref.$refText;

function command(node: UndecidedCommand | undefined) {
    const resolved = node?.command?.ref;
    const owner = resolved?.$container;
    const aggregate = isKind(owner) ? owner.$container : owner;
    return aggregate && resolved
        ? commandId(elementId(aggregate.$container.name, aggregate.name), resolved.name)
        : commandId('', node?.command?.$refText ?? '');
}

const dateOf = (node: UndecidedDecl) => GrammarUtils.findNodeForProperty(node.$cstNode, 'on')?.text.replace(/\s/g, '') ?? '';

function qualifiedTarget(node: UndecidedDecl, target: string) {
    return target.split('.').length === 2 ? `${node.$container.name}.${target}` : target;
}

export const undecidedRuleReference = (rule: UndecidedRuleTarget | undefined) => rule?.command ?? rule?.function ?? rule?.state;

export const undecidedTargetHint = (kind: UndecidedRuleModel['targetKind']) =>
    kind === 'function'
        ? 'Write a function name in this context or qualify it as Context.functionName.'
        : kind === 'command'
          ? 'Write Aggregate.commandName or Aggregate.Kind.commandName, qualified with a context if needed.'
          : 'Write Aggregate.StateName and qualify it with a context name if needed.';

export function undecidedContent(
    node: UndecidedDecl,
): { kind: 'undecided'; undecided: UndecidedModel } | { kind: 'undecidedRule'; undecided: UndecidedRuleModel } {
    const rule = node.rules[0];
    const basis = { said: node.said ?? '', on: dateOf(node) };
    if (rule) {
        const reference = undecidedRuleReference(rule);
        const target = reference?.ref;
        return {
            kind: 'undecidedRule',
            undecided: {
                targetKind: rule.command ? 'command' : rule.state ? 'state' : 'function',
                target: (isFunctionDecl(target) ? functionId(target.$container.name, target.name) : elementIdOf(target)) ?? reference?.$refText ?? '',
                ...basis,
            },
        };
    }
    return {
        kind: 'undecided',
        undecided: {
            first: command(node.order?.first),
            second: command(node.order?.second),
            about: node.about.flatMap(({ aspect, step, target }) => {
                const valid = aspectOf(aspect);
                return valid
                    ? [
                          {
                              aspect: valid,
                              ...(step && { step: nameOf(step) }),
                              ...(target && { target: qualifiedTarget(node, target) }),
                          },
                      ]
                    : [];
            }),
            ...basis,
        },
    };
}

export function undecidedDiagnostics(node: UndecidedDecl, fileOf: FileResolver, index: ModelIndex, labels: Map<string, UndecidedDecl>): Diagnostic[] {
    const diagnostics: Diagnostic[] = [];
    const report = (at: ReturnType<typeof siteOf>, message: string, hint?: string) =>
        diagnostics.push({ ...at, severity: 'error', code: 'M050', message, ...(hint && { hint }) });
    if (!node.said?.trim())
        report(
            siteOf(node, fileOf, 'said'),
            'An undecided declaration requires the requester’s quoted words after said.',
            node.rules.length ? 'Write said "the requester’s words".' : undefined,
        );
    const date = dateOf(node);
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(date).toJSON()?.slice(0, 10) !== date)
        report(
            siteOf(node, fileOf, 'on'),
            'An undecided declaration requires a valid date after on (YYYY-MM-DD).',
            node.rules.length ? 'Write on followed by the date of the reply.' : undefined,
        );
    if (node.rules.length) {
        if (node.order || node.lateOrder || node.about.length)
            report(
                siteOf(node.rules[0], fileOf),
                'A rule question uses about command, about function or about state. The between clause and order aspects belong to an order question.',
                'Use one form per undecided declaration.',
            );
        if (node.rules.length > 1)
            report(siteOf(node.rules[1], fileOf), 'A rule question can have only one target.', 'Write a separate undecided declaration for each target.');
        const reference = undecidedRuleReference(node.rules[0]);
        if (reference?.ref && node.label?.trim()) {
            const content = undecidedContent(node);
            if (content.kind === 'undecidedRule') {
                const key = JSON.stringify([content.undecided.targetKind, content.undecided.target, node.label]);
                const previous = labels.get(key);
                if (previous)
                    report(
                        siteOf(node, fileOf, 'label'),
                        `This rule question duplicates '${previous.$container.name}.${previous.name}'.`,
                        'Keep one declaration per target and label.',
                    );
                else labels.set(key, node);
            }
        }
        return diagnostics;
    }
    if (!node.order || node.lateOrder || node.repeatedAbout.length)
        report(
            siteOf(node, fileOf),
            'An order question uses between followed by about and its order aspects.',
            'Write between A.c -> B.d about admission, or use about command, about function or about state for a rule question.',
        );
    for (const entry of node.about) {
        const { aspect, step, target } = entry;
        if (!aspectOf(aspect)) report(siteOf(entry, fileOf, 'aspect'), `Unknown undecided aspect '${aspect}'.`);
        else if (step && aspect !== 'followUpFailure') report(siteOf(entry, fileOf, 'step'), 'Only followUpFailure can select a step.');
        else if (target && aspect !== 'repeatedEffect') report(siteOf(entry, fileOf, 'target'), 'Only repeatedEffect can select a target.');
        else if (target) {
            const [context, name, field] = qualifiedTarget(node, target).split('.');
            const aggregate = index.lookup(`${context}.${name}`);
            const fields = isAggregate(aggregate)
                ? [...commonFields(aggregate), ...includedFields(aggregate).map(({ field }) => field), ...kindsOf(aggregate).flatMap((kind) => kind.members)]
                : [];
            if (
                !fields.some(
                    (member) => (member.$type === 'Field' || member.$type === 'ReferenceField' || member.$type === 'OwnsField') && member.name === field,
                )
            )
                report(siteOf(entry, fileOf, 'target'), `Unknown target '${target}' in undecided declaration.`);
        }
    }
    return diagnostics;
}
