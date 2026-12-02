export const CHANGE_LOOP = `The loop for a change:
1. Read the model and code. Ground declarations (reaction command, binding, unique, from emitter) in code, the task or a requester answer. Edit the model first.
2. Run \`npx dt fmt\` and \`npx dt check --base <base>\` with the starting commit. Fix errors.
3. Send \`npx dt ask --base <base> --record asked.json\` or paste it in the PR. Wait for answers.
   Write a rule only for what the requester answered. Use \`never\` for refusal, \`allow p.command while …\` for acceptance, \`settled\` for outcomes, and state \`never\` at commit.
   Run \`npx dt ask --base <base> --asked asked.json\`. Revisit a rule no answer asked for. Otherwise ask the remaining condition.
   Closed by declaration? State the basis or revert.
   Ask New rows and unresolved parts. For Narrowed rows, quote the earlier answer if it settles the condition. Otherwise ask only that condition.
   For Related rows, use the earlier answer if it states that relation. Otherwise ask.
4. Run \`npx dt generate ts\`. Use \`npx dt show <Aggregate>.<command>\` (e.g. \`npx dt show Order.confirm\`) and \`--full\` for declarations.
   Implement rules, return \`RuleRefused\` for rule refusals, type-check and test.
   Test help: \`npx dt guide tests\`, \`npx dt guide rule-scenarios\`.
5. Recheck with \`--only-open\`. Run \`npx dt check --base <base>\` for the final report.
   Report every open row and changed rule or declaration. Quote reported lines with \`dt show <topic> --full\`.
   Preserve lines the model cannot express. Never weaken or add a rule to hide an open or reported line.`;
