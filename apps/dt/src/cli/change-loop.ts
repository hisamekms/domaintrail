export const CHANGE_LOOP = `The loop for a change:
1. Read the relevant \`.dt\` files and hand-written code.
2. Change the model first for states, transitions, requirements, events or policies.
3. Run \`npx dt fmt\`, then \`npx dt check\` until clean. Use the starting commit as \`<base>\`.
   Review \`npx dt questions --base <base>\` and run \`npx dt questions --base <base> --ask\`.
   Ask the requester every topic on the sheet, including existing ones, using the printed questions verbatim.
   Record each reply verbatim in commit trailers (Decision, Asked, Answer, Answered-By). See \`npx dt guide questions\`.
4. Run \`npx dt generate ts\`. It lists export changes after the first run. Use \`npx dt show <Aggregate>.<command>\`
   (e.g. \`npx dt show Order.confirm\`) for generated names, declarations and locations.
5. Update the hand-written code until the type check passes. The compiler points at affected handlers, policies and views.
   Then run the tests and read the failures.
6. Before finishing, run \`npx dt questions --base <base> --fail-on-open\`. For open topics, ask the requester,
   write the answer under \`after K:\` in the model, and add the decision trailer. For answered topics it lists,
   add the missing trailer. Rerun until it passes.`;
