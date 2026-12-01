import { elementOf, policyList, type DomainModel, type PolicyBindingModel, type PolicyModel, type PolicyRouteModel } from '@domaintrail/modeling';

type BindingEntry =
    | { kind: 'reference'; id: string; target: string; unique: boolean; optional: boolean }
    | { kind: 'role'; id: string; target: string; fromEmitter: boolean; emitterReference?: string }
    | {
          kind: 'policy';
          id: string;
          event: string;
          target: string;
          binding: PolicyBindingModel;
          routes: PolicyRouteModel[];
          selection?: PolicyModel['selection'];
      };

function bindings(model: DomainModel): Map<string, BindingEntry> {
    const entries = new Map<string, BindingEntry>();
    for (const element of model.elements) {
        if (element.kind !== 'aggregate' && element.kind !== 'event') continue;
        for (const field of element.fields) {
            if (!field.target) continue;
            const id = `${element.id}.${field.name}`;
            if (element.kind === 'aggregate' && field.kind === 'references' && ['one', 'optional'].includes(field.cardinality)) {
                entries.set(id, { kind: 'reference', id, target: field.target, unique: !!field.unique, optional: field.cardinality === 'optional' });
            }
            if (element.kind === 'event' && field.eventRole) {
                entries.set(id, { kind: 'role', id, target: field.target, ...field.eventRole });
            }
        }
    }
    for (const { id, policy } of policyList(model)) {
        const aggregate = elementOf(model, policy.aggregate);
        const event = elementOf(model, policy.event);
        const refs = aggregate?.kind === 'aggregate' ? aggregate.fields : [];
        const sides = [
            { name: 'id', target: policy.aggregate },
            ...refs.filter(({ kind, cardinality }) => kind === 'references' && ['one', 'optional'].includes(cardinality)),
        ];
        const routes = (event?.kind === 'event' ? event.fields : []).flatMap(({ name, target, eventRole }) =>
            target && eventRole
                ? sides
                      .filter((side) => side.target === target)
                      .map((side) => ({
                          targetField: side.name,
                          eventField: name,
                          aggregate: target,
                          fromEmitter: eventRole.fromEmitter,
                      }))
                : [],
        );
        routes.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
        entries.set(id, {
            kind: 'policy',
            id,
            event: policy.event,
            target: `${policy.aggregate}.${policy.command}`,
            binding: policy.binding,
            routes,
            selection: policy.selection,
        });
    }
    return entries;
}

export function compareBindings(base: DomainModel, current: DomainModel) {
    const before = bindings(base);
    const after = bindings(current);
    return [...new Set([...before.keys(), ...after.keys()])].sort().flatMap((id) => {
        const previous = before.get(id);
        const now = after.get(id);
        return JSON.stringify(previous) === JSON.stringify(now) ? [] : [{ id, before: previous, after: now }];
    });
}

export function bindingStatusText(status: PolicyBindingModel['status'], lang: 'en' | 'ja') {
    return lang === 'en'
        ? status
        : { application: 'アプリケーションで選択', automatic: '自動', explicit: '明示指定', fanOut: '複数対象', factory: '新規作成', invalid: '無効' }[status];
}

export function bindingChangeText({ id, before, after }: ReturnType<typeof compareBindings>[number], lang: 'en' | 'ja'): string {
    const ja = lang === 'ja';
    const name = (id: string) => (ja ? `「${id}」` : id);
    const describe = (entry: BindingEntry | undefined): string => {
        if (!entry) return ja ? 'なし' : 'absent';
        if (entry.kind === 'reference' && ja) return `${name(entry.target)}への参照${entry.unique ? '（一意）' : ''}${entry.optional ? '（省略可）' : ''}`;
        if (entry.kind === 'reference') return `${entry.unique ? 'unique ' : ''}${entry.optional ? 'optional ' : ''}reference to ${entry.target}`;
        if (entry.kind === 'role' && ja)
            return `${name(entry.target)}の役割${entry.fromEmitter ? `（発行元${entry.emitterReference ? `の${name(entry.emitterReference)}` : ''}）` : ''}`;
        if (entry.kind === 'role')
            return `role for ${entry.target}${entry.fromEmitter ? ` from emitter${entry.emitterReference ? `.${entry.emitterReference}` : ''}` : ''}`;
        const route = ({ targetField, eventField, fromEmitter }: PolicyRouteModel) =>
            `${name(targetField)} = ${name(eventField)}${fromEmitter ? (ja ? '（発行元）' : ' (from emitter)') : ''}`;
        const selected = entry.binding.route ? `${ja ? ' · ' : ' by '}${route(entry.binding.route)}` : '';
        const routes = entry.routes.length ? ` [${ja ? '経路' : 'routes'}: ${entry.routes.map(route).join(', ')}]` : '';
        const selection = entry.selection;
        const declared = selection
            ? ` [${ja ? '宣言' : 'declared by'} ${name(selection.targetField)}${selection.all ? (ja ? '（すべて）' : ' all') : ''}${selection.eventField ? ` = ${name(selection.eventField)}` : ''}]`
            : '';
        const factory = entry.binding.factory?.parameters.map(({ parameter, outcome, kind }) => [parameter, outcome, kind].filter(Boolean).join(' / '));
        return `${name(entry.event)} → ${name(entry.target)}, ${bindingStatusText(entry.binding.status, lang)}${selected}${declared}${routes}${factory?.length ? ` [${ja ? '作成時の引数' : 'factory parameters'}: ${factory.map(name).join(', ')}]` : ''}`;
    };
    return `${name(id)} [${describe(before)}] → [${describe(after)}]`;
}
