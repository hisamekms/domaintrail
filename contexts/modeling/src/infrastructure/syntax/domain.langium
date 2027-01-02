grammar Domain

entry Model:
    contexts+=Context*;

// A shared context (shared kernel) holds value types usable by name from every context.
Context:
    (shared?='shared')? 'context' name=Identifier rename=ContextRename? label=STRING? '{' (elements+=ContextElement | terms+=Terms | functions+=FunctionDecl)* '}';

// Comparison addresses are text. The old declaration can only be resolved with a base snapshot.
interface RenameClause {
    kind: 'renamed' | 'moved'
    source: string
}

ContextRename returns RenameClause:
    kind='renamed' 'from' source=Identifier;

ElementRename returns RenameClause:
    kind='renamed' 'from' source=Identifier | kind='moved' 'from' source=ElementMovePath;

NestedRename returns RenameClause:
    kind='renamed' 'from' source=Identifier | kind='moved' 'from' source=NestedMovePath;

CommandRename returns RenameClause:
    kind='renamed' 'from' source=FeatureName | kind='moved' 'from' source=CommandMovePath;

ElementMovePath returns string:
    Identifier '.' Identifier;

NestedMovePath returns string:
    Identifier '.' Identifier '.' Identifier;

CommandMovePath returns string:
    Identifier '.' Identifier '.' (Identifier '.' FeatureName | FeatureName);

// `function name(p: T, …): R { expr }`: a pure function (a predicate when R is Bool) of its parameters, called in
// expressions of its context and, from a shared context, of every context. No recursion or call cycles (M032).
FunctionDecl:
    'function' name=Identifier rename=ElementRename? label=STRING? '(' (params+=Parameter (',' params+=Parameter)*)? ')' ':' returns=TypeRef
        multiplicity=Multiplicity? '{' body=Expression '}';

// Japanese (display) names of fields and parameters, defined once per name in a context.
Terms:
    'terms' '{' entries+=TermEntry* '}';

TermEntry:
    name=FeatureName ':' label=STRING;

ContextElement:
    IdType | PrimitiveDecl | VerifiedDecl | EnumDecl | ValueObject | UnionDecl | Entity | Aggregate | EventDecl | ErrorDecl | FieldSet | Policy | RuleDecl | UndecidedDecl;

// Types that may appear on the right-hand side of a field declaration.
type TypeDecl = IdType | PrimitiveDecl | VerifiedDecl | EnumDecl | ValueObject | UnionDecl | Entity | Aggregate;

// Domain primitives: a single value wrapping a primitive type, with optional invariants on `value`.
// An ID is a domain primitive that identifies an aggregate or entity.
IdType:
    'id' name=Identifier rename=ElementRename? label=STRING? ':' base=PrimitiveType ('(' scale=INT ')')? PrimitiveBody?;

PrimitiveDecl:
    'primitive' name=Identifier rename=ElementRename? label=STRING? ':' base=PrimitiveType ('(' scale=INT ')')? PrimitiveBody?;

// Evidence that a check outside the aggregate was made (ADR 0023): a value of the base type that only its factory
// makes. `for` names the context the check needs (optional with `?`); `errors` are those of the factory. Used as the
// type of command parameters (and as the base of another verified type) only, checked by M024.
VerifiedDecl:
    'verified' name=Identifier rename=ElementRename? label=STRING? 'of' base=TypeRef ('for' context=TypeRef contextOptional?='?'?)?
    ('errors' errors+=[ErrorDecl:QualifiedName] (',' errors+=[ErrorDecl:QualifiedName])*)?;

// Either named invariants, or a single anonymous constraint: `{ value > 0 }`.
fragment PrimitiveBody:
    '{' (invariants+=Invariant+ | constraint=Expression) '}';

EnumDecl:
    'enum' name=Identifier rename=ElementRename? label=STRING? '{' (values+=EnumValue (','? values+=EnumValue)*)? '}';

EnumValue:
    name=ValueName label=STRING?;

ValueObject:
    'value' name=Identifier rename=ElementRename? label=STRING? WithFieldSets? ('{' members+=DataMember* '}')?;

// Fields that several aggregates, entities, value objects or events take on with `with`: plain fields only.
FieldSet:
    'fields' name=Identifier rename=ElementRename? label=STRING? WithFieldSets? '{' members+=DataMember* '}';

// `with A, B`: the fields of field sets, placed before the element's own fields. Only aggregates, entities, value
// objects and events take field sets; elsewhere (and nested in a field set) it is reported by M016.
fragment WithFieldSets:
    'with' fieldSets+=[FieldSet:QualifiedName] (',' fieldSets+=[FieldSet:QualifiedName])*;

// A value whose shape depends on a fixed kind: a tagged union of variants. The discriminator is `kind` unless
// named with `by`; `by name: Enum` binds its values to an enum.
UnionDecl:
    'union' name=Identifier rename=ElementRename? label=STRING? ('by' discriminator=FeatureName (':' tagType=[EnumDecl:QualifiedName])?)?
    '{' variants+=Variant* '}';

Variant:
    name=ValueName label=STRING? ('{' members+=DataMember* '}')?;

Entity:
    'entity' name=Identifier rename=ElementRename? label=STRING? WithFieldSets? '{' members+=DataMember* '}';

Aggregate:
    'aggregate' name=Identifier rename=ElementRename? label=STRING? WithFieldSets? '{' members+=AggregateMember* '}';

AggregateMember:
    DataMember | State | Command | Initial | Kind | LifecycleRule;

LifecycleRule:
    'rule' name=Identifier label=STRING? '{' requirement=LifecycleRequirement '}';

LifecycleRequirement:
    'requires' state=[State:Identifier] ':' commands+=[Command:FeatureName] (',' commands+=[Command:FeatureName])*;

Initial:
    'initial' state=[State:Identifier];

// `kind Name { … }` (ADR 0037): one of the kinds of the aggregate, fixed when it is made. Its fields and invariants add
// to the common ones; its commands (its create commands among them) are for this kind only; `on command { … }` gives
// the outcomes of a common command for this kind.
Kind:
    'kind' name=Identifier rename=NestedRename? label=STRING? '{' members+=KindMember* '}';

KindMember:
    DataMember | Command | Initial | CommandCase;

CommandCase:
    'on' command=[Command:FeatureName] '{' (requirements+=Requirement | outcomes+=Outcome)* '}';

DataMember:
    Field | OwnsField | ReferenceField | Invariant;

State:
    'state' name=Identifier rename=NestedRename? label=STRING? ('{' members+=DataMember* '}')?;

Field:
    (readonly?='readonly')? name=FeatureName ':' type=TypeRef multiplicity=Multiplicity? label=STRING?;

OwnsField:
    'owns' name=FeatureName ':' type=TypeRef multiplicity=Multiplicity? label=STRING?;

ReferenceField:
    'references' name=FeatureName ':' type=TypeRef multiplicity=Multiplicity? '->' target=[Aggregate:QualifiedName] (unique?='unique')? label=STRING?;

// `changes a, b` (after `requires`, before `emits`): the fields the command may change — common fields, and
// state-specific fields it would otherwise carry over. Without it, a command changes no common field. Field names,
// checked by M021.
Command:
    (reaction?='reaction')? (factory?='create')? 'command' name=FeatureName rename=CommandRename? '(' (params+=Parameter (',' params+=Parameter)*)? ')' label=STRING?
    ('{' (requirements+=Requirement | outcomes+=Outcome)* ('errors' errors+=[ErrorDecl:QualifiedName] (',' errors+=[ErrorDecl:QualifiedName])*)? '}'
    |
    (transitions+=Transition (','? transitions+=Transition)*)?
    requirements+=Requirement*
    ('changes' changes+=Change (',' changes+=Change)*)?
    ('emits' emits+=Emit (',' emits+=Emit)*)?
    ('ensures' '{' ensures=Expression '}')?
    ('errors' errors+=[ErrorDecl:QualifiedName] (',' errors+=[ErrorDecl:QualifiedName])*)?);

Outcome:
    'outcome' name=FeatureName ':' (from+=[State:Identifier] ('|' from+=[State:Identifier])*)? '->' to=[State:Identifier]
    ('select' (('{' selectExpr=Expression '}') | selectText=STRING) external=ExternalCheck?)?
    ('changes' changes+=Change (',' changes+=Change)*)?
    ('emits' emits+=Emit (',' emits+=Emit)*)?
    ('ensures' '{' ensures=Expression '}')?;

// A field in `changes`. A path into a field (`schedule.plannedDate`) is parsed only to be reported by M021, which
// says why a field is changed whole and what to write instead.
// `x` (the field may change; its value is not determined) or `x = expr` (its value), design D of Phase 2
Change:
    field=ChangedField ('=' value=Expression)?;

ChangedField returns string:
    FeatureName ('.' ValueName)*;

ExternalCheck:
    '@externalCheck' '(' reason=STRING ')';

// `A | B -> C | D`: a command in one of the source states ends in one of the target states. A factory
// (`create command`) has a single transition without sources: `-> Draft`.
Transition:
    (from+=[State:Identifier] ('|' from+=[State:Identifier])*)? '->' to+=[State:Identifier] ('|' to+=[State:Identifier])*;

// `emits X`: exactly one X when the command succeeds; a multiplicity as for fields (`X?`, `X[0..*]`, `X[1..*]`,
// `X[n..m]`). `when A | B -> C`: only for the outcomes of the command that match the pattern (either side may be left
// out, not both; checked by M006).
Emit:
    event=[EventDecl:QualifiedName] multiplicity=Multiplicity? ('when' when=OutcomePattern)?;

OutcomePattern:
    (from+=[State:Identifier] ('|' from+=[State:Identifier])*)? '->' (to+=[State:Identifier] ('|' to+=[State:Identifier])*)?;

// `requires name "label" { expr } else Error`: the command is accepted only if the expression holds over its
// parameters and the aggregate's current data; otherwise it returns the error, which joins its `errors`. Like an
// invariant, a requirement without an expression needs a label or a `///` description (M018).
Requirement:
    'requires' name=Identifier label=STRING? ('{' expr=Expression '}')? external=ExternalCheck? 'else' error=[ErrorDecl:QualifiedName];

Parameter:
    name=FeatureName ':' type=TypeRef multiplicity=Multiplicity? label=STRING?;

// `persistent` marks an event whose contract is to be persisted (stored as a fact); events are not persisted by default.
EventDecl:
    (persistent?='persistent')? 'event' name=Identifier rename=ElementRename? label=STRING? WithFieldSets? ('{' members+=EventMember* '}')?;

EventMember:
    Field | EventRoleField;

EventRoleField:
    'references' name=FeatureName ':' type=TypeRef multiplicity=Multiplicity? '->' target=[Aggregate:QualifiedName]
    (fromEmitter?='from' 'emitter' ('.' emitterReference=[+ReferenceField:FeatureName])?)? label=STRING?;

// `policy Name "label" when Event -> Aggregate.command`: when the event happens, the command is eventually run (by
// any mechanism). Declared in the reacting context: the aggregate is one of its own, the event may be of any context
// (checked by M023), so the aggregate is named without its context. The command is looked up in the aggregate.
Policy:
    'policy' name=Identifier rename=ElementRename? label=STRING? 'when' event=[EventDecl:QualifiedName] '->' aggregate=[Aggregate:Identifier] '.' command=[Command:FeatureName] binding=PolicyBinding?;

PolicyBinding:
    'by' (application?='application' | targetField=[BindingField:BindingName] ('=' eventField=[EventRoleField:FeatureName])? (all?='all')?);

// Parse missing labels and invalid clause sequences so the checker can report M041 and M045.
RuleDecl:
    'rule' name=Identifier rename=ElementRename? label=STRING? '{' 'for' participants+=RuleParticipant (',' participants+=RuleParticipant)*
    ';'? clauses+=RuleClause* '}';

UndecidedDecl:
    'undecided' name=Identifier rename=ElementRename? label=STRING? '{'
    order=UndecidedBetween?
    'about' (rules+=UndecidedRuleTarget | about+=UndecidedAbout)
    ((',' | repeatedAbout+='about') (rules+=UndecidedRuleTarget | about+=UndecidedAbout))*
    lateOrder=UndecidedBetween?
    ('said' said=STRING?)? ('on' on=UndecidedDate?)? '}';

UndecidedBetween:
    'between' first=UndecidedCommand '->' second=UndecidedCommand;

UndecidedCommand:
    command=[Command:UndecidedPath];

UndecidedRuleTarget:
    ('command' command=[Command:UndecidedCommandPath] | 'state' state=[State:UndecidedStatePath] | 'function' function=[FunctionDecl:UndecidedFunctionPath]);

UndecidedCommandPath returns string:
    Identifier '.' FeatureName ('.' FeatureName ('.' FeatureName)?)?;

UndecidedStatePath returns string:
    Identifier '.' Identifier ('.' Identifier)?;

UndecidedFunctionPath returns string:
    Identifier ('.' Identifier)?;

UndecidedPath returns string:
    Identifier '.' FeatureName ('.' FeatureName)?;

UndecidedAbout:
    aspect=UndecidedAspectName ('step' step=[UndecidedStep:QualifiedName] | 'target' target=UndecidedPath)?;

UndecidedAspectName returns string:
    Identifier | 'outcome';

type UndecidedStep = Policy | EventDecl;

UndecidedDate returns string:
    INT '-' INT '-' INT;

RuleClause:
    StateRuleClause | AllowClause;

StateRuleClause:
    form=('never' | 'settled') body=Expression;

AllowClause:
    'allow' participant=[RuleParticipant:Identifier] '.' command=[Command:FeatureName] 'while' guard=Expression;

RuleParticipant:
    name=Identifier ':' aggregate=[Aggregate:QualifiedName] optional?='?'? ('by' join=[ReferenceField:FeatureName])?;

type RuleSelector = State | Kind;
type RuleField = Field | ReferenceField | OwnsField;

type BindingField = Field | ReferenceField;

ErrorDecl:
    'error' name=Identifier rename=ElementRename? label=STRING? WithFieldSets? ('{' members+=Field* '}')?;

TypeRef:
    // `Decimal(2)`: a decimal with 2 digits after the point, which `/` rounds to (half-even)
    primitive=PrimitiveType ('(' scale=INT ')')? | decl=[TypeDecl:QualifiedName];

PrimitiveType returns string:
    'String' | 'Int' | 'Decimal' | 'Bool' | 'Timestamp' | 'UUID' | 'Date' | 'Time' | 'YearMonth' | 'DateTime' | 'ZonedDateTime' | 'TimeZone';

Multiplicity:
    optional?='?' | '[' lower=INT '..' (upper=INT | unbounded?='*') ']';

// Without an expression, an invariant is declared for documentation only: it needs a label or a `///` description (M018).
Invariant:
    'invariant' name=Identifier label=STRING? ('{' expr=Expression '}')? external=ExternalCheck?;

// ---- Invariant expressions ----

Expression:
    Conditional;

// `test ? then : else`, the loosest of all, right to left; a range bound holds one only in parentheses
Conditional infers Expression:
    Coalesce ({infer ConditionalExpr.test=current} '?' ifTrue=Conditional ':' ifFalse=Conditional)?;

// `a ?? b`: `b` when the optional `a` is absent (the loosest operator, as in TypeScript, where it does not mix with
// `&&` and `||` without parentheses either)
Coalesce infers Expression:
    Implies ({infer BinaryExpr.left=current} op='??' right=Implies)*;

Implies infers Expression:
    Or ({infer BinaryExpr.left=current} op='implies' right=Or)*;

Or infers Expression:
    And ({infer BinaryExpr.left=current} op=('or' | '||') right=And)*;

And infers Expression:
    Comparison ({infer BinaryExpr.left=current} op=('and' | '&&') right=Comparison)*;

Comparison infers Expression:
    Additive (
        {infer BinaryExpr.left=current} op=('=='|'!='|'<='|'>='|'<'|'>') right=Additive
        | {infer RangeExpr.operand=current} 'in' lower=Additive '..' upper=Additive
    )?;

// Int `+ - *`; Decimal `+ - * /` (`/` rounds half-even to the declared scale); an Int with a Decimal is a Decimal
Additive infers Expression:
    Multiplicative ({infer BinaryExpr.left=current} op=('+' | '-') right=Multiplicative)*;

Multiplicative infers Expression:
    Unary ({infer BinaryExpr.left=current} op=('*' | '/') right=Unary)*;

Unary infers Expression:
    {infer NotExpr} ('not' | '!') operand=Unary | Postfix;

Postfix infers Expression:
    Primary ({infer MemberAccess.receiver=current} ('.' | optional?='?.') member=ValueName
        (call?='(' (param=LambdaParam '=>')? (args+=Expression (',' args+=Expression)*)? ')')?)*;

Primary infers Expression:
    '(' Expression ')'
    | {infer RuleStateAtom} subject=[RuleParticipant:Identifier] operator=('is' | 'becomes')
        selectors+=[RuleSelector:Identifier] ('|' selectors+=[RuleSelector:Identifier])*
    | {infer RuleChangeAtom} subject=[RuleParticipant:Identifier] '.' field=[RuleField:ValueName] 'changes'
    | {infer CountExpr} 'count' '(' collection=Expression ')'
    | {infer ExistsExpr} 'exists' '(' operand=Expression ')'
    | {infer LengthExpr} 'length' '(' operand=Expression ')'
    | {infer MatchesExpr} 'matches' '(' operand=Expression ',' pattern=STRING ')'
    | {infer UniqueExpr} 'unique' '(' collection=Expression (',' param=LambdaParam '=>' keys+=Expression (',' keys+=Expression)*)? ')'
    | {infer ContainsExpr} 'contains' '(' collection=Expression ',' element=Expression ')'
    | {infer QuantifierExpr} quantifier=('all' | 'any') '(' collection=Expression ',' param=LambdaParam '=>' body=Expression ')'
    | {infer ListLiteral} '[' (items+=ListElement (',' items+=ListElement)*)? ']'
    // The checker permits null as a whole conditional, first or match branch result, or in == null / != null.
    | {infer NullLiteral} null?='null'
    | {infer BoolLiteral} value=('true' | 'false')
    | {infer DecimalLiteral} negative?='-'? value=DECIMAL
    | {infer IntLiteral} negative?='-'? value=INT
    | {infer StringLiteral} value=STRING
    | {infer MatchExpr} 'match' '(' subject=Expression ')' (
        '{' cases+=MatchCase (',' cases+=MatchCase)* ','? '}'
        // prototype spellings of the Phase 2 AI trial, read only under DOMAINTRAIL_TRIAL_ARM (parse.ts): M2 and M3
        | '{' whenCases+=WhenCase+ '}'
        | withCases+=WithCase+ '.' end=Identifier '(' ')')
    | FirstExpression
    | {infer CallExpr} function=Identifier '(' (args+=Expression (',' args+=Expression)*)? ')'
    | {infer NameRef} name=FeatureName;

// Check defaults and missing separators after parsing so each mistake has its own diagnostic.
FirstExpression infers FirstExpr:
    'first' '{' (branches+=FirstBranch (commas+=','? branches+=FirstBranch)* ','?)? '}';

FirstBranch:
    equivalentMutation=EquivalentMutation? test=Expression '=>' result=Expression;

// A case names one value or several alternatives. The checker permits bindings only on single union or aggregate cases.
MatchCase:
    equivalentMutation=EquivalentMutation? variant=ValueName ('|' alternatives+=ValueName)* (binds?='{' (bindings+=FeatureName (',' bindings+=FeatureName)*)? '}')? '=>' body=Expression;

EquivalentMutation:
    '@equivalentMutation' '(' reason=STRING ')';

// M2 (trial): `when { kind: Union.Variant, field, … }: value;`
WhenCase:
    'when' '{' tagKey=FeatureName ':' tagType=Identifier '.' variant=ValueName (',' bindings+=FeatureName)* ','? '}' ':' body=Expression ';';

// M3 (trial): `.with({ kind: Union.Variant }, v => value)`, the handler's parameter narrowed to the variant
WithCase:
    '.' 'with' '(' '{' tagKey=FeatureName ':' tagType=Identifier '.' variant=ValueName '}' ',' param=LambdaParam '=>' body=Expression ')';

ListElement:
    spread?='...'? value=Expression;

LambdaParam:
    name=FeatureName;

// Keywords that may also name fields, parameters, terms, commands, discriminators and lambda parameters: the
// declaration keywords and the functions of invariant expressions (told apart from names by their `(`). A declaration
// keyword is told apart from a name by what follows: a name is followed by `:` (or `(` for a command). The words of
// expressions (`not`, `in`, `and`, `or`, `implies`, `true`, `false`) and the primitive types are not names.
FeatureName returns string:
    BindingName | 'application';

BindingName returns string:
    ID | 'renamed' | 'moved' | 'undecided' | 'between' | 'about' | 'step' | 'target' | 'said' | 'rule' | 'never' | 'settled' | 'allow' | 'while' | 'reaction' | 'is' | 'becomes' | 'from' | 'emitter' | 'id' | 'value' | 'by' | 'persistent' | 'fields' | 'with' | 'requires' | 'else' | 'when' | 'changes' | 'verified' | 'of' | 'for' | 'policy'
    | 'context' | 'shared' | 'terms' | 'primitive' | 'enum' | 'union' | 'entity' | 'aggregate' | 'state' | 'owns' | 'references' | 'create'
    | 'command' | 'emits' | 'errors' | 'event' | 'error' | 'invariant'
    | 'readonly' | 'initial' | 'kind' | 'on' | 'outcome' | 'select'
    | 'count' | 'exists' | 'length' | 'matches' | 'all' | 'any' | 'unique' | 'contains' | 'function' | 'match' | 'ensures' | 'first';

// Names of enum values and union variants (and members after `.`): every word, the keywords included. A value is never
// read alone in an expression: it is written after a `.` (`Op.and`).
ValueName returns string:
    FeatureName | 'not' | 'in' | 'and' | 'or' | 'implies' | 'true' | 'false' | 'null' | 'String' | 'Int' | 'Decimal' | 'Bool' | 'Timestamp' | 'UUID'
    | 'Date' | 'Time' | 'YearMonth' | 'DateTime' | 'ZonedDateTime' | 'TimeZone';

QualifiedName returns string:
    Identifier ('.' Identifier)*;

// Contextual keywords are identifiers outside their clauses.
Identifier returns string:
    ID | 'renamed' | 'moved' | 'undecided' | 'between' | 'about' | 'step' | 'target' | 'said' | 'from' | 'emitter' | 'application' | 'rule' | 'never' | 'settled' | 'allow' | 'while' | 'reaction' | 'is' | 'becomes' | 'first';

hidden terminal WS: /\s+/;
terminal DECIMAL returns string: /\d+\.\d+/;
terminal INT returns number: /\d+/;
terminal STRING: /"(\\.|[^"\\])*"/;
terminal ID: /[_a-zA-Z][\w_]*/;

hidden terminal ML_COMMENT: /\/\*[\s\S]*?\*\//;
hidden terminal SL_COMMENT: /\/\/[^\n\r]*/;
