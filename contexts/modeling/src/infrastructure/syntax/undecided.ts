import type { Diagnostic } from '@domaintrail/kernel';
import { GrammarUtils } from 'langium';
import { commandId, elementId } from '../../domain/ids.js';
import type { UndecidedAbout, UndecidedModel } from '../../generated/Modeling.js';
import { isAggregate, isKind, type UndecidedCommand, type UndecidedDecl } from './generated/ast.js';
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

function command({ command }: UndecidedCommand) {
    const resolved = command.ref;
    const owner = resolved?.$container;
    const aggregate = isKind(owner) ? owner.$container : owner;
    return aggregate && resolved ? commandId(elementId(aggregate.$container.name, aggregate.name), resolved.name) : commandId('', command.$refText);
}

const dateOf = (node: UndecidedDecl) => GrammarUtils.findNodeForProperty(node.$cstNode, 'on')?.text.replace(/\s/g, '') ?? '';

function qualifiedTarget(node: UndecidedDecl, target: string) {
    return target.split('.').length === 2 ? `${node.$container.name}.${target}` : target;
}

export function undecidedModel(node: UndecidedDecl): UndecidedModel {
    return {
        first: command(node.first),
        second: command(node.second),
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
        said: node.said ?? '',
        on: dateOf(node),
    };
}

export function undecidedDiagnostics(node: UndecidedDecl, fileOf: FileResolver, index: ModelIndex): Diagnostic[] {
    const diagnostics: Diagnostic[] = [];
    const report = (at: ReturnType<typeof siteOf>, message: string) => diagnostics.push({ ...at, severity: 'error', code: 'M050', message });
    if (!node.said?.trim()) report(siteOf(node, fileOf, 'said'), 'An undecided declaration requires the requester’s quoted words after said.');
    const date = dateOf(node);
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(date).toJSON()?.slice(0, 10) !== date)
        report(siteOf(node, fileOf, 'on'), 'An undecided declaration requires a valid date after on (YYYY-MM-DD).');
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
