; Comments

(line_comment) @comment
(block_comment) @comment
(doc_comment) @comment.doc

; Literals

(string) @string
(number) @number
(multiplicity (integer) @number)
(boolean) @boolean
(null) @constant.builtin

; Declarations

(rename_clause ["renamed" "moved" "from"] @keyword)
(comparison_address (identifier) @type)

(context name: (identifier) @module)
(id_declaration name: (identifier) @type)
(primitive_declaration name: (identifier) @type)
(verified_declaration name: (identifier) @type)
(enum_declaration name: (identifier) @type)
(value_declaration name: (identifier) @type)
(union_declaration name: (identifier) @type)
(entity_declaration name: (identifier) @type)
(aggregate_declaration name: (identifier) @type)
(event_declaration name: (identifier) @type)
(error_declaration name: (identifier) @type)
(field_set_declaration name: (identifier) @type)
(rule_declaration name: (identifier) @type)
(rule_declaration ["rule" "for"] @keyword)
(lifecycle_rule "rule" @keyword name: (identifier) @type)
(lifecycle_requirement state: (identifier) @constant)
(lifecycle_requirement command: (identifier) @function)
(undecided_declaration name: (identifier) @type)
(undecided_declaration ["undecided" "between" "about" "said" "on"] @keyword)
(undecided_about ["step" "target"] @keyword)
; Match rule targets while keeping the query compatible with Zed's pinned grammar.
((undecided_declaration (_ _ @_kind (_ (identifier) @function .)))
  (#match? @_kind "^(command|function)$"))
((undecided_declaration (_ _ @_kind (_ (identifier) @constant .)))
  (#eq? @_kind "state"))
(undecided_date) @number
(never_clause "never" @keyword)
(settled_clause "settled" @keyword)
(allow_clause ["allow" "while"] @keyword)
(allow_clause participant: (identifier) @variable)
(allow_clause command: (identifier) @function)
(rule_participant name: (identifier) @variable)
(rule_participant reference: (identifier) @property)
(rule_state_atom participant: (identifier) @variable)
(rule_state_atom selector: (identifier) @type)
(rule_state_atom ["is" "becomes"] @keyword.operator)
(rule_change_atom participant: (identifier) @variable)
(rule_change_atom field: (identifier) @property)
(rule_change_atom "changes" @keyword.operator)
(policy_declaration name: (identifier) @type)
(policy_declaration aggregate: (identifier) @type)

(enum_value name: (identifier) @constant)
(variant name: (identifier) @constant)
(state name: (identifier) @constant)
(initial state: (identifier) @constant)
(transition from: (identifier) @constant)
(transition to: (identifier) @constant)
(outcome name: (identifier) @label)
(outcome from: (identifier) @constant)
(outcome to: (identifier) @constant)
(outcome_pattern from: (identifier) @constant)
(outcome_pattern to: (identifier) @constant)

(command name: (identifier) @function)
(command "reaction" @keyword)
(command_case command: (identifier) @function)
(policy_declaration command: (identifier) @function)
(invariant name: (identifier) @label)
(requirement name: (identifier) @label)

; Fields and parameters

(field name: (identifier) @property)
(kind name: (identifier) @type)
(owns_field name: (identifier) @property)
(reference_field name: (identifier) @property)
(event_role_field name: (identifier) @property)
(event_role_field emitter_reference: (identifier) @property)
(policy_binding target: (identifier) @property)
(policy_binding event_field: (identifier) @property)
(policy_binding "=" @operator)
(reference_field "unique" @keyword)
(event_role_field ["from" "emitter"] @keyword)
(policy_binding ["application" "all"] @keyword)
(term_entry name: (identifier) @property)
(union_declaration discriminator: (identifier) @property)
(change field: (identifier) @property)
(parameter name: (identifier) @variable.parameter)
(lambda parameter: (identifier) @variable.parameter)

; Types and references

(primitive_type) @type.builtin
(qualified_name (identifier) @type)

; Expressions

(function_name) @function.builtin
(member_expression member: (identifier) @property)

; Keywords

[
  "shared"
  "context"
  "terms"
  "id"
  "primitive"
  "verified"
  "of"
  "for"
  "enum"
  "value"
  "fields"
  "with"
  "union"
  "by"
  "entity"
  "aggregate"
  "state"
  "initial"
  "kind"
  "on"
  "outcome"
  "select"
  "readonly"
  "@externalCheck"
  "owns"
  "references"
  "invariant"
  "create"
  "command"
  "requires"
  "else"
  "changes"
  "ensures"
  "emits"
  "when"
  "errors"
  "persistent"
  "event"
  "error"
  "policy"
  "function"
  "match"
] @keyword

; Match the annotation token within an arm. This query also loads with older grammar revisions.
((match_case _ @keyword)
  (#eq? @keyword "@equivalentMutation"))

; Match the contextual keyword before a block with arrow branches, using tokens available in Zed's pinned grammar.
((_ _ @keyword "{" (_ "=>" value: (_))) @_first
  (#eq? @keyword "first")
  (#match? @_first "^first\\b"))

[
  "in"
] @keyword.operator

; Operators and punctuation

[
  "..."
  "+"
  "/"
  "&&"
  "||"
  "!"
  "??"
  "?."
  "=="
  "!="
  "<="
  ">="
  "<"
  ">"
  "->"
  "=>"
  "|"
  "-"
  ".."
  "?"
  "*"
] @operator

[
  "("
  ")"
  "{"
  "}"
  "["
  "]"
] @punctuation.bracket

[
  ","
  ":"
  "."
] @punctuation.delimiter
