export const CHANGE_LOOP = `The loop for a change:
1. Read the model and code. Before editing, ground rules and declarations (reaction command, binding, unique, from emitter) in code, task text or a requester answer. Edit the model first.
2. Run \`npx dt fmt\`, then \`npx dt check --base <base>\`. Fix errors.
3. Send \`npx dt ask --base <base> --record asked.json\` in full or paste it in the PR.
   Wait for answers before recording them as behaviour or rules. Then run \`npx dt ask --base <base> --asked asked.json\`.
   Re-opened by rule? Drop the rule unless the requester asked for it. If they did, ask about the open condition.
   Closed by declaration? State the basis or revert.
   Ask New rows and unresolved parts. For Narrowed rows, quote the earlier requester answer if it decides the remaining condition. Otherwise ask only that condition.
   Use an earlier answer for a Related row if it states that relation. Otherwise ask.
4. Run \`npx dt generate ts\` for code and export changes. Use \`npx dt show <Aggregate>.<command>\` (e.g. \`npx dt show Order.confirm\`) and \`--full\` for declarations.
   Implement rules, return \`RuleRefused\` for rule refusals, type-check and test.
   Test help: \`npx dt guide tests\`, \`npx dt guide rule-scenarios\`.
5. Recheck with \`--only-open\`. Run \`npx dt check --base <base>\` for the final report.
   Report every open row and changed rule or declaration. Use \`dt show <topic> --full\` to quote reported lines in the requester's words.
   Preserve lines the model cannot express. Never weaken or add a rule to hide an open or reported line.`;
