export const CHANGE_LOOP = `The loop for a change:
1. Read the relevant \`.dt\` files and the hand-written code the change touches.
2. Change the model first when the change is about states, transitions, requirements, events or policies.
3. \`npx dt fmt\`, then \`npx dt check\` until it reports no errors. After changing policies or states, run \`npx dt questions\`
   and answer each new question in the model. Ask the user when the answer is a business decision.
4. \`npx dt generate ts\`. It lists export changes after the first run. \`npx dt show <Aggregate>.<command>\`
   (e.g. \`npx dt show Order.confirm\`) shows the generated names, declarations and locations to implement against.
5. Update the hand-written code until the type check passes: the compiler points at the handlers, policies and views whose
   types the model change affects; the tests catch the rest. Then run the tests (read only the failures).`;
