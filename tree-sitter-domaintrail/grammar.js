/**
 * Tree-sitter grammar of the DomainTrail DSL (`.dt` files), for highlighting and editor structure.
 *
 * It follows contexts/modeling/src/infrastructure/syntax/domain.langium, which stays the definition of the language;
 * test/tree-sitter.test.ts parses the shop example and the guide's examples with both. Where Langium decides with more
 * lookahead (a field after a command, a keyword used as a field name), the conflicts below let the parser try both.
 *
 * @file DomainTrail grammar for tree-sitter
 * @license MIT
 */

/// <reference types="tree-sitter-cli/dsl" />
// @ts-check

const PREC = {
  conditional: 0,
  coalesce: 1,
  or: 2,
  and: 3,
  comparison: 4,
  additive: 5,
  multiplicative: 6,
  not: 7,
  member: 8,
};

/** Keywords that may also name fields, parameters, terms, commands and lambda parameters (FeatureName). */
const BINDING_KEYWORDS = [
  'renamed', 'moved', 'undecided', 'between', 'about', 'step', 'target', 'said', 'rule', 'never', 'settled', 'allow', 'while', 'reaction', 'is', 'becomes', 'id', 'value', 'by', 'persistent', 'fields', 'with', 'requires', 'else', 'when', 'changes', 'verified', 'of', 'for', 'policy',
  'context', 'shared', 'terms', 'primitive', 'enum', 'union', 'entity', 'aggregate', 'state', 'owns', 'references', 'create',
  'command', 'emits', 'errors', 'event', 'error', 'invariant',
  'readonly', 'initial', 'kind', 'on', 'outcome', 'select', 'from', 'emitter',
  'count', 'exists', 'length', 'matches', 'all', 'any', 'unique', 'contains', 'function', 'match', 'ensures', 'first',
];

/** The other keywords that may name enum values, union variants and members after `.` (ValueName). */
const CONTEXTUAL_KEYWORDS = ['renamed', 'moved', 'undecided', 'between', 'about', 'step', 'target', 'said', 'from', 'emitter', 'application', 'rule', 'never', 'settled', 'allow', 'while', 'reaction', 'is', 'becomes', 'first'];
const OTHER_FEATURE_KEYWORDS = BINDING_KEYWORDS.filter((keyword) => !CONTEXTUAL_KEYWORDS.includes(keyword));
const VALUE_KEYWORDS = ['not', 'in', 'and', 'or', 'implies', 'true', 'false', 'null', 'String', 'Int', 'Decimal', 'Bool', 'Timestamp', 'UUID', 'Date', 'Time', 'YearMonth', 'DateTime', 'ZonedDateTime', 'TimeZone'];

const commaSep1 = (rule) => seq(rule, repeat(seq(',', rule)));
const pipeSep1 = (rule) => seq(rule, repeat(seq('|', rule)));

module.exports = grammar({
  name: 'domaintrail',

  word: ($) => $.identifier,

  extras: ($) => [/\s/, $.doc_comment, $.line_comment, $.block_comment],

  conflicts: ($) => [
    // After a bodyless state, renamed/moved starts a clause before "from" or a sibling field before ":".
    [$.state],
    [$.command],
    [$.emit],
    [$.outcome_pattern],
    [$.reference_field],
    [$.event_role_field],
    [$.rule_change_atom, $._feature_name],
    [$.rule_state_atom, $._feature_name],
  ],

  rules: {
    source_file: ($) => repeat($.context),

    // ---- Contexts ----

    context: ($) => seq(
      optional('shared'),
      'context',
      field('name', $._name),
      optional(alias($._context_rename, $.rename_clause)),
      optional(field('label', $.string)),
      '{',
      repeat(choice($._context_element, $.terms, $.function_declaration)),
      '}',
    ),

    _context_rename: ($) => seq('renamed', 'from', field('source', $._name)),

    rename_clause: ($) => choice(
      $._context_rename,
      seq('moved', 'from', field('source', alias($._element_move_path, $.comparison_address))),
    ),

    _nested_rename: ($) => choice(
      $._context_rename,
      seq('moved', 'from', field('source', alias($._nested_move_path, $.comparison_address))),
    ),

    _command_rename: ($) => choice(
      seq('renamed', 'from', field('source', $._feature_name)),
      seq('moved', 'from', field('source', alias($._command_move_path, $.comparison_address))),
    ),

    _element_move_path: ($) => seq($._name, '.', $._name),
    _nested_move_path: ($) => seq($._name, '.', $._name, '.', $._name),
    _command_move_path: ($) => seq($._name, '.', $._name, '.', optional(seq($._name, '.')), $._feature_name),

    terms: ($) => seq('terms', '{', repeat($.term_entry), '}'),

    // `function name(p: T): R { expr }`
    function_declaration: ($) => seq(
      'function',
      field('name', $._name),
      optional($.rename_clause),
      optional(field('label', $.string)),
      $.parameters,
      ':',
      field('returns', $._type),
      optional(field('multiplicity', $.multiplicity)),
      '{',
      field('body', $._expression),
      '}',
    ),

    term_entry: ($) => seq(field('name', $._feature_name), ':', field('label', $.string)),

    _context_element: ($) => choice(
      $.id_declaration,
      $.primitive_declaration,
      $.verified_declaration,
      $.enum_declaration,
      $.value_declaration,
      $.union_declaration,
      $.entity_declaration,
      $.aggregate_declaration,
      $.event_declaration,
      $.error_declaration,
      $.field_set_declaration,
      $.policy_declaration,
      $.rule_declaration,
      $.undecided_declaration,
    ),

    // ---- Types ----

    id_declaration: ($) => seq('id', $._primitive_head),

    primitive_declaration: ($) => seq('primitive', $._primitive_head),

    _primitive_head: ($) => seq(
      field('name', $._name),
      optional($.rename_clause),
      optional(field('label', $.string)),
      ':',
      field('base', $.primitive_type),
      optional($.scale),
      optional(field('body', $.primitive_body)),
    ),

    // Either named invariants, or a single anonymous constraint: `{ value > 0 }`.
    primitive_body: ($) => seq('{', choice(repeat1($.invariant), field('constraint', $._expression)), '}'),

    // Evidence that a check outside the aggregate was made (ADR 0023).
    verified_declaration: ($) => seq(
      'verified',
      field('name', $._name),
      optional($.rename_clause),
      optional(field('label', $.string)),
      'of',
      field('base', $._type),
      optional(seq('for', field('context', $._type), optional('?'))),
      optional($.errors_clause),
    ),

    enum_declaration: ($) => seq(
      'enum',
      field('name', $._name),
      optional($.rename_clause),
      optional(field('label', $.string)),
      '{',
      optional(seq($.enum_value, repeat(seq(optional(','), $.enum_value)))),
      '}',
    ),

    enum_value: ($) => seq(field('name', $._value_name), optional(field('label', $.string))),

    value_declaration: ($) => seq(
      'value',
      field('name', $._name),
      optional($.rename_clause),
      optional(field('label', $.string)),
      optional($.with_clause),
      optional(field('body', $.member_block)),
    ),

    field_set_declaration: ($) => seq(
      'fields',
      field('name', $._name),
      optional($.rename_clause),
      optional(field('label', $.string)),
      optional($.with_clause),
      field('body', $.member_block),
    ),

    with_clause: ($) => seq('with', commaSep1(field('field_set', $.qualified_name))),

    union_declaration: ($) => seq(
      'union',
      field('name', $._name),
      optional($.rename_clause),
      optional(field('label', $.string)),
      optional(seq(
        'by',
        field('discriminator', $._feature_name),
        optional(seq(':', field('tag_type', $.qualified_name))),
      )),
      '{',
      repeat($.variant),
      '}',
    ),

    variant: ($) => seq(
      field('name', $._value_name),
      optional(field('label', $.string)),
      optional(field('body', $.member_block)),
    ),

    entity_declaration: ($) => seq(
      'entity',
      field('name', $._name),
      optional($.rename_clause),
      optional(field('label', $.string)),
      optional($.with_clause),
      field('body', $.member_block),
    ),

    aggregate_declaration: ($) => seq(
      'aggregate',
      field('name', $._name),
      optional($.rename_clause),
      optional(field('label', $.string)),
      optional($.with_clause),
      field('body', $.aggregate_body),
    ),

    aggregate_body: ($) => seq('{', repeat(choice($._data_member, $.state, $.command, $.initial, $.kind, $.lifecycle_rule)), '}'),

    initial: ($) => seq('initial', field('state', $._name)),

    lifecycle_rule: ($) => seq(
      'rule', field('name', $._name), optional(field('label', $.string)),
      '{', $.lifecycle_requirement, '}',
    ),

    lifecycle_requirement: ($) => seq(
      'requires', field('state', $._name), ':', commaSep1(field('command', $._feature_name)),
    ),

    // `kind Name { … }` (ADR 0037): one of the kinds of an aggregate, fixed when it is made
    kind: ($) => seq(
      'kind', field('name', $._name), optional(alias($._nested_rename, $.rename_clause)), optional(field('label', $.string)),
      '{', repeat(choice($._data_member, $.command, $.initial, $.command_case)), '}',
    ),

    command_case: ($) => seq('on', field('command', $._feature_name), '{', repeat(choice($.requirement, $.outcome)), '}'),

    member_block: ($) => seq('{', repeat($._data_member), '}'),

    _data_member: ($) => choice($.field, $.owns_field, $.reference_field, $.invariant),

    state: ($) => seq(
      'state',
      field('name', $._name),
      optional(alias($._nested_rename, $.rename_clause)),
      optional(field('label', $.string)),
      optional(field('body', $.member_block)),
    ),

    // ---- Fields ----

    field: ($) => seq(optional('readonly'), $._field_head, optional(field('label', $.string))),

    owns_field: ($) => seq('owns', $._field_head, optional(field('label', $.string))),

    reference_field: ($) => seq(
      'references',
      $._field_head,
      '->',
      field('target', $.qualified_name),
      optional('unique'),
      optional(field('label', $.string)),
    ),

    event_role_field: ($) => seq(
      'references',
      $._field_head,
      '->',
      field('target', $.qualified_name),
      optional(seq('from', 'emitter', optional(seq('.', field('emitter_reference', $._feature_name))))),
      optional(field('label', $.string)),
    ),

    _field_head: ($) => seq(
      field('name', $._feature_name),
      ':',
      field('type', $._type),
      optional(field('multiplicity', $.multiplicity)),
    ),

    _type: ($) => choice(seq($.primitive_type, optional($.scale)), $.qualified_name),

    /** `Decimal(2)`: the digits after the point. */
    scale: ($) => seq('(', $.integer, ')'),

    primitive_type: (_) => choice('String', 'Int', 'Decimal', 'Bool', 'Timestamp', 'UUID', 'Date', 'Time', 'YearMonth', 'DateTime', 'ZonedDateTime', 'TimeZone'),

    multiplicity: ($) => choice(
      '?',
      seq('[', field('lower', $.integer), '..', choice(field('upper', $.integer), '*'), ']'),
    ),

    // ---- Commands ----

    command: ($) => seq(
      optional('reaction'),
      optional('create'),
      'command',
      field('name', $._feature_name),
      optional(alias($._command_rename, $.rename_clause)),
      $.parameters,
      optional(field('label', $.string)),
      choice(
        seq('{', repeat(choice($.requirement, $.outcome)), optional($.errors_clause), '}'),
        seq(
          optional(seq($.transition, repeat(seq(optional(','), $.transition)))),
          repeat($.requirement),
          optional($.changes_clause),
          optional($.emits_clause),
          optional($.ensures_clause),
          optional($.errors_clause),
        ),
      ),
    ),

    parameters: ($) => seq('(', optional(commaSep1($.parameter)), ')'),

    parameter: ($) => seq($._field_head, optional(field('label', $.string))),

    // `A | B -> C | D`; a factory has no sources: `-> Draft`.
    transition: ($) => seq(
      optional(pipeSep1(field('from', $._name))),
      '->',
      pipeSep1(field('to', $._name)),
    ),

    outcome: ($) => seq(
      'outcome', field('name', $._feature_name), ':',
      optional(pipeSep1(field('from', $._name))), '->', field('to', $._name),
      optional(seq('select', choice(seq('{', field('condition', $._expression), '}'), field('declaration', $.string)), optional($.external_check))),
      optional($.changes_clause), optional($.emits_clause), optional($.ensures_clause),
    ),

    external_check: ($) => seq('@externalCheck', '(', field('reason', $.string), ')'),

    requirement: ($) => seq(
      'requires',
      field('name', $._name),
      optional(field('label', $.string)),
      optional(seq('{', field('condition', $._expression), '}')),
      optional($.external_check),
      'else',
      field('error', $.qualified_name),
    ),

    changes_clause: ($) => seq('changes', commaSep1($.change)),

    // `x` or `x = value`
    change: ($) => seq(field('field', $._feature_name), optional(seq('=', field('value', $._expression)))),

    ensures_clause: ($) => seq('ensures', '{', field('condition', $._expression), '}'),

    emits_clause: ($) => seq('emits', commaSep1($.emit)),

    emit: ($) => seq(
      field('event', $.qualified_name),
      optional(field('multiplicity', $.multiplicity)),
      optional(seq('when', field('when', $.outcome_pattern))),
    ),

    outcome_pattern: ($) => seq(
      optional(pipeSep1(field('from', $._name))),
      '->',
      optional(pipeSep1(field('to', $._name))),
    ),

    errors_clause: ($) => seq('errors', commaSep1(field('error', $.qualified_name))),

    // ---- Policies ----

    // `policy Name "label" when Event -> Aggregate.command`
    policy_declaration: ($) => seq(
      'policy',
      field('name', $._name),
      optional($.rename_clause),
      optional(field('label', $.string)),
      'when',
      field('event', $.qualified_name),
      '->',
      field('aggregate', $._name),
      '.',
      field('command', $._feature_name),
      optional($.policy_binding),
    ),

    policy_binding: ($) => seq(
      'by',
      choice('application', seq(
        field('target', choice($.identifier, alias(choice(...BINDING_KEYWORDS), $.identifier))),
        optional(seq('=', field('event_field', $._feature_name))),
        optional('all'),
      )),
    ),

    rule_declaration: ($) => seq(
      'rule', field('name', $._name), optional($.rename_clause), optional(field('label', $.string)), '{',
      'for', commaSep1($.rule_participant), optional(';'),
      choice($.never_clause, $.settled_clause, seq($.allow_clause, optional($.settled_clause))), '}',
    ),

    undecided_declaration: ($) => seq(
      'undecided', field('name', $._name), optional($.rename_clause), optional(field('label', $.string)), '{',
      choice(
        seq(
          'between', field('first', $.undecided_path), '->', field('second', $.undecided_path),
          'about', commaSep1($.undecided_about),
          optional(seq('said', field('said', $.string), optional(seq('on', field('on', $.undecided_date))))),
        ),
        seq(
          'about', $.undecided_rule_target,
          'said', field('said', $.string), 'on', field('on', $.undecided_date),
        ),
      ),
      '}',
    ),

    undecided_rule_target: ($) => choice(
      seq('command', field('command', $.undecided_command_path)),
      seq('state', field('state', $.qualified_name)),
      seq('function', field('function', $.qualified_name)),
    ),

    undecided_command_path: ($) => seq($._name, '.', $._feature_name, optional(seq('.', $._feature_name, optional(seq('.', $._feature_name))))),

    undecided_about: ($) => seq(
      field('aspect', $._feature_name),
      optional(choice(seq('step', field('step', $.qualified_name)), seq('target', field('target', $.undecided_path)))),
    ),

    undecided_path: ($) => seq($._name, '.', $._feature_name, optional(seq('.', $._feature_name))),

    undecided_date: () => seq(/[0-9]+/, '-', /[0-9]+/, '-', /[0-9]+/),

    never_clause: ($) => seq('never', field('body', $._expression)),

    settled_clause: ($) => seq('settled', field('body', $._expression)),

    allow_clause: ($) => seq(
      'allow', field('participant', $._name), '.', field('command', $._feature_name),
      'while', field('guard', $._expression),
    ),

    rule_participant: ($) => seq(
      field('name', $._name), ':', field('aggregate', $.qualified_name),
      optional('?'), optional(seq('by', field('reference', $._feature_name))),
    ),

    rule_state_atom: ($) => seq(
      field('participant', $._name), field('operator', choice('is', 'becomes')),
      pipeSep1(field('selector', $._name)),
    ),

    rule_change_atom: ($) => seq(
      field('participant', $._name), '.', field('field', $._value_name), 'changes',
    ),

    // ---- Events and errors ----

    event_declaration: ($) => seq(
      optional('persistent'),
      'event',
      field('name', $._name),
      optional($.rename_clause),
      optional(field('label', $.string)),
      optional($.with_clause),
      optional(field('body', alias($._event_field_block, $.field_block))),
    ),

    error_declaration: ($) => seq(
      'error',
      field('name', $._name),
      optional($.rename_clause),
      optional(field('label', $.string)),
      optional($.with_clause),
      optional(field('body', $.field_block)),
    ),

    _event_field_block: ($) => seq('{', repeat(choice($.field, $.event_role_field)), '}'),

    field_block: ($) => seq('{', repeat($.field), '}'),

    invariant: ($) => seq(
      'invariant',
      field('name', $._name),
      optional(field('label', $.string)),
      optional(seq('{', field('condition', $._expression), '}')),
      optional($.external_check),
    ),

    // ---- Expressions ----

    _expression: ($) => choice(
      $.conditional_expression,
      $.rule_state_atom,
      $.rule_change_atom,
      $.binary_expression,
      $.range_expression,
      $.not_expression,
      $.member_expression,
      $.parenthesized_expression,
      $.method_call,
      $.call_expression,
      $.match_expression,
      $.first_expression,
      $.list,
      $.boolean,
      $.null,
      $.number,
      $.string,
      $._feature_name,
    ),

    binary_expression: ($) => choice(
      prec.left(PREC.coalesce, seq(field('left', $._expression), field('operator', '??'), field('right', $._expression))),
      prec.left(PREC.or, seq(field('left', $._expression), field('operator', '||'), field('right', $._expression))),
      prec.left(PREC.and, seq(field('left', $._expression), field('operator', '&&'), field('right', $._expression))),
      prec.left(PREC.additive, seq(field('left', $._expression), field('operator', choice('+', '-')), field('right', $._expression))),
      prec.left(PREC.multiplicative, seq(field('left', $._expression), field('operator', choice('*', '/')), field('right', $._expression))),
      prec.left(PREC.comparison, seq(
        field('left', $._expression),
        field('operator', choice('==', '!=', '<=', '>=', '<', '>')),
        field('right', $._expression),
      )),
    ),

    conditional_expression: ($) => prec.right(PREC.conditional, seq(
      field('test', $._expression),
      '?',
      field('then', $._expression),
      ':',
      field('else', $._expression),
    )),

    range_expression: ($) => prec.left(PREC.comparison, seq(
      field('operand', $._expression),
      'in',
      field('lower', $._expression),
      '..',
      field('upper', $._expression),
    )),

    not_expression: ($) => prec(PREC.not, seq('!', field('operand', $._expression))),

    member_expression: ($) => prec(PREC.member, seq(field('object', $._expression), choice('.', '?.'), field('member', $._value_name))),

    parenthesized_expression: ($) => seq('(', $._expression, ')'),

    // `xs.every(x => p)`, `xs.includes(x)`, `xs.unique()`, `text.matches("r")`: the parser takes any name; Modeling
    // reports a call that is none of its methods
    method_call: ($) => prec(PREC.member, seq(
      field('object', $._expression),
      '.',
      field('method', alias($._value_name, $.function_name)),
      '(',
      optional(seq(
        field('argument', choice($.lambda, $._expression)),
        repeat(seq(',', field('argument', $._expression))),
      )),
      ')',
    )),

    lambda: ($) => seq(field('parameter', $._feature_name), '=>', field('body', $._expression)),

    // `match (x) { A | B => value, Variant { fields } => value, … }`
    match_expression: ($) => seq(
      'match', '(', field('subject', $._expression), ')',
      '{', commaSep1($.match_case), optional(','), '}',
    ),

    match_case: ($) => seq(
      optional($._equivalent_mutation),
      pipeSep1(field('variant', $._value_name)),
      optional(seq('{', optional(commaSep1(field('binding', $._feature_name))), '}')),
      '=>',
      field('value', $._expression),
    ),

    first_expression: ($) => seq(
      'first', '{', repeat1(seq($.first_branch, ',')), $.first_else_branch, optional(','), '}',
    ),

    first_branch: ($) => seq(field('condition', $._expression), '=>', field('value', $._expression)),

    // Prefer the default over the name 'else' when it directly precedes the arrow.
    first_else_branch: ($) => prec(1, seq('else', '=>', field('value', $._expression))),

    _equivalent_mutation: ($) => seq('@equivalentMutation', '(', field('reason', $.string), ')'),

    // `name(args)`: a call of a function of the context
    call_expression: ($) => prec(PREC.member, seq(field('function', choice(alias($.identifier, $.function_name), alias(choice(...CONTEXTUAL_KEYWORDS), $.function_name))), '(', optional(seq($._expression, repeat(seq(',', $._expression)))), ')')),

    // `[a, b, ...xs]`
    list: ($) => seq('[', optional(seq($._list_item, repeat(seq(',', $._list_item)))), ']'),

    _list_item: ($) => choice($.spread, $._expression),

    spread: ($) => seq('...', $._expression),

    boolean: (_) => choice('true', 'false'),

    null: (_) => 'null',

    number: ($) => seq(optional('-'), choice($.decimal, $.integer)),

    // ---- Names and tokens ----

    _feature_name: ($) => choice($._name, alias(choice(...OTHER_FEATURE_KEYWORDS), $.identifier)),

    _value_name: ($) => choice($._feature_name, alias(choice(...VALUE_KEYWORDS), $.identifier)),

    qualified_name: ($) => seq($._name, repeat(seq('.', $._name))),

    _name: ($) => choice($.identifier, alias(choice(...CONTEXTUAL_KEYWORDS), $.identifier)),

    identifier: (_) => /[_a-zA-Z][\w_]*/,

    string: (_) => /"(\\.|[^"\\])*"/,

    decimal: (_) => /\d+\.\d+/,

    integer: (_) => /\d+/,

    doc_comment: (_) => token(prec(1, seq('///', /[^\n\r]*/))),

    line_comment: (_) => token(seq('//', /[^\n\r]*/)),

    block_comment: (_) => token(seq('/*', /[^*]*\*+([^/*][^*]*\*+)*/, '/')),
  },
});
