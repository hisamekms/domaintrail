export const CHANGE_LOOP = `The loop for a change:
1. Read the relevant \`.dt\` files and hand-written code.
2. Change the model first for states, transitions, requirements, events or policies.
3. Run \`npx dt fmt\`, then \`npx dt check\` until clean. Use the starting commit as \`<base>\`.
   Run \`npx dt questions --base <base> --ask\` and ask the requester each open item on the sheet.
   Use the printed questions for both orders. Let the requester make the business decisions.
   Model the agreed outcome as behaviour or a \`rule\` where the DSL can express it.
   Use \`never\` for forbidden coexistence or refused steps and \`settled\` for the final outcome after both actions succeed.
   The report marks these answers stated, not tested. Implement and test each agreed rule.
   Record the requester's words for any decision the DSL cannot express.
   After model edits, run \`npx dt questions --base <base>\` and report open topics and binding changes.
4. Run \`npx dt generate ts\`. It lists export changes after the first run. Use \`npx dt show <Aggregate>.<command>\`
   (e.g. \`npx dt show Order.confirm\`) for generated names, declarations and locations.
5. Update the hand-written code until the type check passes. The compiler points at affected handlers, policies and views.
   Then run the tests and read the failures.`;
