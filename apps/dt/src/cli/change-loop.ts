export const CHANGE_LOOP = `The loop for a change:
1. Base each declaration on code, the task or an answer. Edit the model first.
2. Run \`npx dt fmt\`, then \`npx dt check --base <base>\` against the starting commit. Fix errors.
3. Send the full \`npx dt ask --base <base> --record asked.json\` sheet or paste it in the PR.
   Wait for answers before recording them as behaviour or rules.
   Write rules from answers. Use \`never\` for refusal, \`allow p.command while …\` for acceptance, \`settled\` for outcomes, and state \`never\` at commit.
   Rerun \`npx dt ask --base <base> --asked asked.json\`. Ask New rows and unresolved parts.
   Narrowed or Related: reuse answers only when they settle the condition. Revisit unsupported rules.
   Closed by declaration: state the basis or revert.
   If the requester says it is undecided, quote them in \`undecided\`, report it in the PR, and skip re-asking this change. Never defer to silence a row.
4. Run \`npx dt generate ts\` for code and export changes. Use \`npx dt show <Aggregate>.<command>\` (e.g. \`npx dt show Order.confirm\`) and \`--full\` for declarations.
   Implement, return \`RuleRefused\` for rule refusals, type-check and test.
   Test help: \`npx dt guide tests\`, \`npx dt guide rule-scenarios\`.
5. Recheck with \`--only-open\`. Run \`npx dt check --base <base>\` for the final report.
   Report every open row and list changed declarations.
   Use \`dt show <topic> --full\` to quote reported lines in the requester's words. Preserve lines the model cannot express.
   Never weaken or add a rule to hide an open or reported line.`;
