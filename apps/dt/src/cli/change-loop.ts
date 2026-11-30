export const CHANGE_LOOP = `The loop for a change:
1. Read the relevant \`.dt\` files and hand-written code.
2. Change the model first for states, transitions, requirements, events or policies.
3. Run \`npx dt fmt\`, then \`npx dt check\` until clean. Use the starting commit as \`<base>\`.
   Run \`npx dt questions --base <base> --ask\` and ask about every topic on the sheet, including existing ones,
   using the printed questions. Let the requester make the business decisions.
   Model the agreed outcome as behaviour where the DSL can express it.
   If the DSL cannot yet express the agreed outcome, leave the model unchanged, tell the requester the topic
   will keep appearing, and mention it in the change summary.
   After model edits, recheck the model and ask about any new topics.
4. Run \`npx dt generate ts\`. It lists export changes after the first run. Use \`npx dt show <Aggregate>.<command>\`
   (e.g. \`npx dt show Order.confirm\`) for generated names, declarations and locations.
5. Update the hand-written code until the type check passes. The compiler points at affected handlers, policies and views.
   Then run the tests and read the failures.`;
