export const CHANGE_LOOP = `The loop for a change:
1. Read the relevant \`.dt\` files and the hand-written code the change touches.
2. Change the model first when the change is about states, transitions, requirements, events or policies.
3. \`npx dt fmt\`, then \`npx dt check\` until clean. After changing policies, states or event-emitting commands, run
   \`npx dt questions\`. Review new and touched scenarios with \`npx dt questions --base <base>\`, where <base> is the
   starting commit (e.g. \`git merge-base HEAD main\`). For each open scenario, ask the requester its business
   questions and record the answers in the model. Do not make business decisions yourself.
4. \`npx dt generate ts\`. It lists export changes after the first run. \`npx dt show <Aggregate>.<command>\`
   (e.g. \`npx dt show Order.confirm\`) shows the generated names, declarations and locations to implement against.
5. Update the hand-written code until the type check passes: the compiler points at the handlers, policies and views whose
   types the model change affects; the tests catch the rest. Then run the tests (read only the failures).`;
