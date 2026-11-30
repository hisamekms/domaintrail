export const CHANGE_LOOP = `The loop for a change:
1. Read the relevant model and code.
2. Change the model first.
3. Run \`npx dt fmt\`, then \`npx dt check\` until clean. Use the starting commit as \`<base>\`.
   Run \`npx dt questions --base <base> --ask\` and ask the requester about every numbered topic, including existing affected topics.
   Record each answer as behaviour when one aggregate can express it, or as a \`rule\` for a condition across aggregates.
   Use \`never\` for forbidden coexistence, step \`never\` with \`becomes\` or \`changes\` for a refused transition,
   and \`settled\` for the final outcome after both actions succeed. Write a rule only for an answer the requester gave.
   If the model cannot state an answer such as "it may succeed", leave the item open and report the requester's words.
   Answers are stated, not tested. Implement and test each rule.
   Before finishing, run \`npx dt questions --base <base>\` and report open items and the rules and bindings you changed.
4. Run \`npx dt generate ts\`. It lists export changes after the first run. Use \`npx dt show <Aggregate>.<command>\`
   (e.g. \`npx dt show Order.confirm\`) for generated names, declarations and locations.
5. Update the hand-written code, then type-check and run the tests.`;
