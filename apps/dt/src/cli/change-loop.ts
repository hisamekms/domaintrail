export const CHANGE_LOOP = `The loop for a change:
1. Read the model and code. Edit the model first.
2. Run \`npx dt fmt\`, then \`npx dt check --base <base>\` against the starting commit. Fix errors.
3. Run \`npx dt ask --base <base>\` and put every numbered question to the requester, including existing affected topics.
   If nobody is reachable, paste the sheet into the PR and wait for answers.
   Record each answer as behaviour when one aggregate can express it, or as a cross-aggregate rule.
   Use \`never\` for refusal, \`allow p.command while …\` for acceptance, \`settled\` for the outcome, and state \`never\` at commit.
   Write a rule only for an answer the requester gave. Implement and test each rule.
   If the model cannot state an answer, leave the item open and report the requester's words.
   An open or reported line is not a failure; hiding one is. Never weaken or add a rule to make a line disappear.
4. Run \`npx dt generate ts\`. It lists export changes after the first run. Use \`npx dt show <Aggregate>.<command>\`
   (e.g. \`npx dt show Order.confirm\`) for generated names and declarations. Update the code, type-check and run tests.
5. Rerun \`npx dt check --base <base>\`. Report the remaining open decisions, quote reported lines,
   and list changed rules, reaction markers and bindings.`;
