export const CHANGE_LOOP = `The loop for a change:
1. Read model and code. Base each declaration (reaction, binding, unique, from emitter) on code, task or answer. Edit the model first.
2. Run \`npx dt fmt\`, then \`npx dt check --base <base>\` against the starting commit. Fix errors.
3. Send \`npx dt ask --base <base> --record asked.json\` in full. If nobody is reachable, paste it in the PR.
   Wait for answers before recording them as behaviour or rules.
   Write a rule only for what the requester answered. Use \`never\` for refusal, \`allow p.command while …\` for acceptance, \`settled\` for outcomes, and state \`never\` at commit.
   Rerun \`npx dt ask --base <base> --asked asked.json\`. Ask New rows and unresolved parts.
   Narrowed or Related: reuse an earlier answer only if it settles that condition. Revisit rules no answer asked for.
   Closed by declaration: state the basis or revert. Log \`undecided\` replies.
4. Run \`npx dt generate ts\` for code and export changes. Use \`npx dt show <Aggregate>.<command>\` (e.g. \`npx dt show Order.confirm\`) and \`--full\` for declarations.
   Implement rules, return \`RuleRefused\` for rule refusals, type-check and test.
   Test help: \`npx dt guide tests\`, \`npx dt guide rule-scenarios\`.
5. Recheck with \`--only-open\`. Run \`npx dt check --base <base>\` for the final report.
   Report every open row and list changed rules and declarations.
   Use \`dt show <topic> --full\` to quote reported lines in the requester's words. Preserve lines the model cannot express.
   Never weaken or add a rule to hide an open or reported line.`;
