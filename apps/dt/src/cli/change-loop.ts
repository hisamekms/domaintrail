export const CHANGE_LOOP = `The loop for a change:
1. Read model and code. Edit the model first.
2. Run \`npx dt fmt\`, then \`npx dt check --base <base>\` against the starting commit. Fix errors.
3. Run \`npx dt ask --base <base>\` and put every numbered question to the requester, including existing affected topics.
   If nobody is reachable, paste the sheet into the PR. Record only answers you receive, as behaviour or rules.
   Use \`never\` for refusal, \`allow p.command while …\` for acceptance, \`settled\` for outcomes, and state \`never\` at commit.
4. Run \`npx dt generate ts\`. Later runs list export changes. Use \`npx dt show <Aggregate>.<command>\` (e.g. \`npx dt show Order.confirm\`) for the contract.
   Add \`--full\` for declarations. Implement the rules, return \`RuleRefused\` for rule refusals, type-check and run tests.
   Test help: \`npx dt guide tests\`, \`npx dt guide rule-scenarios\`.
5. Recheck with \`--only-open\`. Run \`npx dt check --base <base>\` for the final report.
   Report open decisions and list changed rules, reaction markers and bindings.
   Use \`dt show <topic> --full\` to quote reported lines in the requester's words. Preserve lines the model cannot express.
   An open or reported line is not a failure; hiding one is. Never weaken or add a rule to make a line disappear.`;
