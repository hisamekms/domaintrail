export const CHANGE_LOOP = `The loop for a change:
1. Read the relevant \`.dt\` files and the hand-written code the change touches.
2. Change the model first when the change is about states, transitions, requirements, events or policies.
3. \`npx dt fmt\`, then \`npx dt check\` until clean. Review ordering conflicts with \`npx dt questions --base <base>\`
   (the starting commit). Use \`npx dt questions --base <base> --ask\` to ask the requester once per topic
   using the printed questions verbatim. Use \`--lang ja\` for Japanese or \`--lang en\` for English (the default).
   Leave business decisions to the requester. Record each reply verbatim
   in commit trailers (Decision, Asked, Answer, Answered-By). See \`npx dt guide questions\`.
4. \`npx dt generate ts\`. It lists export changes after the first run. \`npx dt show <Aggregate>.<command>\`
   (e.g. \`npx dt show Order.confirm\`) shows the generated names, declarations and locations to implement against.
5. Update the hand-written code until the type check passes: the compiler points at the handlers, policies and views whose
   types the model change affects; the tests catch the rest. Then run the tests (read only the failures).`;
