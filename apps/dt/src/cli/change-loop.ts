export const CHANGE_LOOP = `The loop for a change:
1. Read the model and code. Edit the model first.
2. Run \`npx dt fmt\`, then \`npx dt check --base <base>\` against the starting commit. Fix errors.
3. For open decisions, run \`npx dt ask --base <base>\` and put every numbered question to the requester, including existing affected topics.
   If nobody is reachable, paste the sheet into the PR. Record only answers you receive, as behaviour or rules.
   Use \`never\` for refusal, \`allow p.command while …\` for acceptance, \`settled\` for the outcome, and state \`never\` at commit.
4. Run \`npx dt generate ts\`. It lists export changes after the first run. Use \`npx dt show <Aggregate>.<command>\` (e.g. \`npx dt show Order.confirm\`)
   for generated declarations. Implement the rules, return \`RuleRefused\` for rule refusals, type-check and run tests.
   For contract input generation failures, see \`npx dt guide tests\`.
   Rule scenarios use \`npx dt guide rule-scenarios\`.
5. Rerun \`npx dt check --base <base>\`. Report the remaining open decisions, quote reported lines in the requester's words,
   and list changed rules, reaction markers and bindings. Preserve lines the model cannot express.
   An open or reported line is not a failure; hiding one is. Never weaken or add a rule to make a line disappear.`;
