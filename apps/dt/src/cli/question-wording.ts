import { allFieldsOf, elementOf, type DomainModel, type RequesterPredicate } from '@domaintrail/modeling';

type Lang = 'ja' | 'en';
type Expr = RequesterPredicate['expression'];
type Reference = { text: string; type?: string };

export const proseName = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, (_match, first: string, next: string) => `${first} ${next.toLowerCase()}`);

export function predicateWording(model: DomainModel, { expression, participants }: RequesterPredicate, lang: Lang): string {
    const ja = lang === 'ja';
    const name = (id: string) => elementOf(model, id)?.label || proseName(id.split('.').at(-1)!);
    const references = new Map<string, Reference>([...participants].map(([alias, type]) => [alias, { text: name(type), type }]));
    const of = (owner: string, field: string) => (ja ? `${owner}の${field}` : `${field} of ${owner}`);
    const fieldOf = ({ text, type }: Reference, member: string): Reference => {
        const owner = type && elementOf(model, type);
        const field = owner ? allFieldsOf(owner).find(({ name }) => name === member) : undefined;
        const target = field?.type.kind === 'ref' ? field.type.ref : undefined;
        const targetLabel = target && elementOf(model, target)?.label;
        const listed = field?.cardinality === 'many' || field?.cardinality === 'nonEmpty';
        const fieldLabel = field?.label || (listed && targetLabel) || proseName(member);
        return { text: listed && fieldLabel === targetLabel ? fieldLabel : of(text, fieldLabel), type: target };
    };
    const reference = (expr: Expr, scope: ReadonlyMap<string, Reference>): Reference => {
        if (expr.k === 'name') return scope.get(expr.name) ?? { text: proseName(expr.name) };
        if (expr.k === 'member') {
            const field = fieldOf(reference(expr.receiver, scope), expr.member);
            return expr.optional ? { ...field, text: ja ? `存在する場合の${field.text}` : `${field.text} when present` } : field;
        }
        return { text: render(expr, scope) };
    };
    function render(expr: Expr, scope: ReadonlyMap<string, Reference>): string {
        const read = (child: Expr) => render(child, scope);
        const nameOf = (alias: string) => scope.get(alias) ?? { text: proseName(alias) };
        const join = (items: string[]) => items.join(ja ? '、' : ', ');
        const collectionTest = (collection: Expr, param: string | undefined, body: Expr) =>
            render(body, param ? new Map([...scope, [param, reference(collection, scope)]]) : scope);
        switch (expr.k) {
            case 'name':
            case 'member':
                return reference(expr, scope).text;
            case 'ruleState': {
                const { text, type } = nameOf(expr.participant);
                const owner = type && elementOf(model, type);
                const states = expr.selectors.map((selector) => {
                    const state = owner && owner.kind === 'aggregate' ? owner.states.find(({ name }) => name === selector) : undefined;
                    return state?.label || proseName(selector);
                });
                const values = states.join(ja ? 'または' : ' or ');
                return ja
                    ? `${text}が${values}${expr.operator === 'becomes' ? 'になる' : 'である'}`
                    : `${text} ${expr.operator === 'becomes' ? 'becomes' : 'is'} ${values}`;
            }
            case 'ruleChange': {
                const { text } = fieldOf(nameOf(expr.participant), expr.field);
                return ja ? `${text}が変わる` : `${text} changes`;
            }
            case 'binary': {
                const left = read(expr.left);
                const right = read(expr.right);
                const relation = ja
                    ? { '==': 'と等しい', '!=': 'と異なる', '<': '未満', '<=': '以下', '>': 'より大きい', '>=': '以上' }
                    : { '==': 'equals', '!=': 'differs from', '<': 'is less than', '<=': 'is at most', '>': 'is greater than', '>=': 'is at least' };
                switch (expr.op) {
                    case '==':
                    case '!=':
                    case '<':
                    case '<=':
                    case '>':
                    case '>=':
                        return ja ? `${left}が${right}${relation[expr.op]}` : `${left} ${relation[expr.op]} ${right}`;
                    case 'and':
                        return ja ? `${left}、かつ${right}` : `${left} and ${right}`;
                    case 'or':
                        return ja ? `（${left}、または${right}）` : `(${left} or ${right})`;
                    case 'implies':
                        return ja ? `${left}なら${right}` : `if ${left}, then ${right}`;
                    case '??':
                        return ja ? `${left}（なければ${right}）` : `${left} or, if absent, ${right}`;
                    case '+':
                        return ja ? `${left}と${right}の合計` : `the sum of ${left} and ${right}`;
                    case '-':
                        return ja ? `${left}から${right}を引いた値` : `${left} minus ${right}`;
                    case '*':
                        return ja ? `${left}と${right}の積` : `${left} multiplied by ${right}`;
                    case '/':
                        return ja ? `${left}を${right}で割った値` : `${left} divided by ${right}`;
                }
            }
            case 'not':
                return ja ? `「${read(expr.operand)}」を満たさない` : `it is not true that (${read(expr.operand)})`;
            case 'quantifier': {
                const list = read(expr.collection);
                const condition = collectionTest(expr.collection, expr.param, expr.body);
                if (expr.quantifier === 'all') return ja ? `すべての${list}について${condition}` : `for every entry in ${list}, ${condition}`;
                return ja ? `${condition}という条件を満たす${list}がある` : `there is an entry in ${list} for which ${condition}`;
            }
            case 'count':
            case 'length': {
                const list = read(expr.k === 'count' ? expr.collection : expr.operand);
                return ja ? `${list}の件数` : `the number of entries in ${list}`;
            }
            case 'bool':
                return expr.value ? (ja ? 'はい' : 'yes') : ja ? 'いいえ' : 'no';
            case 'null':
                return ja ? '値なし' : 'no value';
            case 'decimal':
            case 'int':
                return `${expr.negative ? '−' : ''}${expr.value}`;
            case 'string':
                return ja ? `「${expr.value}」` : `“${expr.value}”`;
            case 'exists':
                return ja ? `${read(expr.operand)}がある` : `${read(expr.operand)} is present`;
            case 'range':
                return ja
                    ? `${read(expr.operand)}が${read(expr.lower)}から${read(expr.upper)}までの範囲内にある`
                    : `${read(expr.operand)} is between ${read(expr.lower)} and ${read(expr.upper)}`;
            case 'contains':
                return ja ? `${read(expr.collection)}に${read(expr.element)}が含まれる` : `${read(expr.collection)} contains ${read(expr.element)}`;
            case 'matches':
                return ja ? `${read(expr.operand)}が書式「${expr.pattern}」に合う` : `${read(expr.operand)} matches the format “${expr.pattern}”`;
            case 'round':
                return ja
                    ? `${read(expr.operand)}を小数点以下${read(expr.scale)}桁に丸めた値`
                    : `${read(expr.operand)} rounded to ${read(expr.scale)} decimal places`;
            case 'conditional':
                return ja
                    ? `${read(expr.test)}なら${read(expr.ifTrue)}、それ以外なら${read(expr.ifFalse)}`
                    : `if ${read(expr.test)}, use ${read(expr.ifTrue)}, otherwise use ${read(expr.ifFalse)}`;
            case 'call':
                return of(join(expr.args.map(read)), proseName(expr.name));
            case 'list':
                return join(expr.items.map(({ spread, value }) => (spread ? (ja ? `${read(value)}の全項目` : `all entries in ${read(value)}`) : read(value))));
            case 'listMethod': {
                const list = read(expr.collection);
                const body = expr.body && collectionTest(expr.collection, expr.param, expr.body);
                if (expr.method === 'filter') return ja ? `${list}のうち${body}を満たすもの` : `entries in ${list} for which ${body}`;
                if (expr.method === 'map') return ja ? `${list}の各項目の${body}` : `${body} for each entry in ${list}`;
                return ja ? `${body ?? list}の合計` : `the total of ${body ?? list}`;
            }
            case 'unique': {
                const keys = join(expr.keys.map((key) => collectionTest(expr.collection, expr.param, key)));
                return ja ? `${read(expr.collection)}で${keys}が重複しない` : `entries in ${read(expr.collection)} have distinct values for ${keys}`;
            }
            case 'match': {
                const subject = reference(expr.subject, scope);
                return join(
                    expr.cases.map(({ names, bindings, body }) => {
                        const locals = bindings.map((binding) => [binding, fieldOf(subject, binding)] as const);
                        const value = render(body, new Map([...scope, ...locals]));
                        const cases = names.map(({ name }) => proseName(name)).join(ja ? 'または' : ' or ');
                        return ja ? `${subject.text}が${cases}なら${value}` : `for ${subject.text} in ${cases}, ${value}`;
                    }),
                );
            }
        }
    }
    return render(expression, references).replace(/\s+/g, ' ').trim();
}
