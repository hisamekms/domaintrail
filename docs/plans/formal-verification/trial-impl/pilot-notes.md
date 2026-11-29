# Implementation packet pilot notes

## Reference dry run

This is an end-to-end harness check using reference implementations in place of agents. It does not estimate AI performance. The arm-b reference is the best case, not the expected result: it avoids copying the threshold into the application layer by probing the generated `requires` check to determine whether credit approval is needed.

- Run: `pilot-2026-11-29-4a8d48b2`
- Phase: pilot
- Seed: `123`
- Packet SHA-256: `492f15f30db7f9cfd15d717171ffac68efba2b8a5d20dd381847dd3515e88c06`
- Frozen build SHA-256: `c9a434226073ec901269f5885372ab6c51ba111c32f2e7df15430b85065a4265`
- Run directory: `/tmp/dt-cx10/review-fix-release`
- Hidden suite: 13 cases, 39 assertions per attempt.

The seeded randomized order completed all six reference attempts:

```text
pilot-b-claude-01 arm b Reference: exit 0, 0 ms
pilot-a-codex-01 arm a Reference: exit 0, 0 ms
pilot-b-codex-02 arm b Reference: exit 0, 0 ms
pilot-a-claude-02 arm a Reference: exit 0, 0 ms
pilot-a-claude-01 arm a Reference: exit 0, 0 ms
pilot-b-codex-01 arm b Reference: exit 0, 0 ms
pilot-2026-11-29-4a8d48b2: 6/6 attempts complete
```

The score reports the mean and median across three runs in each context:

| Context | Hidden + U1–U4 pass | Below-threshold credit calls | Stock-shortage credit calls | All-source threshold leaks | App threshold leaks | State-name leaks | App LOC | App branches |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| a | 1 / 1 | 0 / 0 | 0 / 0 | 1 / 1 | 0 / 0 | NA | 55 / 55 | 14 / 14 |
| b | 1 / 1 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 111 / 111 | 19 / 19 |

Each cell is mean / median. The arm-a threshold appears in its plain TypeScript domain module and not its app layer. State-name comparison scoring is reserved for arm b. Detailed files and line numbers for leak hits are in each `score.json`.

All six staged reference directories passed `bun run typecheck`; all six accepted `bun run test` with no visible tests. The generated model passed `dt check --for-generation --no-knowledge`. The dry run exercised staging, reference installation, JUnit U1–U4 scoring, spy collection, source analysis, transcript recording, and output generation. No real agent attempt was launched.

## Pilot 1 (`pilot-2026-11-29-91fa52fb`, seed 20261129)

Six real attempts (Claude `claude-sonnet-5-5`, Codex `gpt-6.2-sol`). Protocol finding: every Claude attempt failed to
write any file. Claude Code permission rules take an absolute path as `//path`, and on macOS the tools see the work
dir's resolved path (`/private/var/…`), so `Write(<work>/**)` matched nothing; Claude printed its code in the reply
instead (all hidden tests fail on the untouched skeleton). The Codex attempts ran normally (3/3 passed U1–U4). The
harness now passes the work dir's real path in `//` form (checked with a throwaway Claude session that writes a file
without a denial). Pilot 1 is discarded; the whole pilot is rerun.

## Pilot 2 (`pilot-2026-11-29-4e37434e`, seed 20261130, packet 492f15f…, build c9a4342…)

Six attempts, all finished; no timeout. Claude's only denials were compound shell commands (loops over `cat`, `;`
chains), which it redid with the allowed tools, as in the syntax trial. Per attempt:

| Attempt | Hidden U1–U4 | Credit calls below threshold / after shortage | App threshold literal | App state comparison | App LOC / branches | Input / output tokens |
|---|---|---|---:|---:|---|---|
| a Claude 1 | pass | 0 / 0 | 1 | NA | 75 / 12 | 138k / 8.2k |
| a Claude 2 | pass | 0 / 0 | 1 | NA | 64 / 15 | 159k / 6.0k |
| a Codex 1 | pass | 0 / 0 | 1 | NA | 79 / 12 | 135k / 2.6k |
| b Claude 1 | pass | 0 / 0 | 1 | 0 | 101 / 16 | 368k / 7.2k |
| b Codex 1 | pass | 0 / 0 | 0 | 1 | 116 / 15 | 422k / 6.7k |
| b Codex 2 | pass | 0 / 0 | 1 | 0 | 101 / 17 | 284k / 5.5k |

Baseline (pilot sizes, no claims about a winner):

- **Correctness is at the ceiling in both contexts**: every attempt passes every hidden case, including the I/O order
  (no credit call below the threshold or after a stock shortage) and the approval's customer and amount. At this task
  size the hidden suite does not separate the contexts; the main run needs harder or longer tasks (U5, more commands,
  changes to an existing app layer) to measure omissions.
- **Leakage is the visible difference the trilemma proposal predicts**: in context (b) every attempt copied a rule of
  the model into the application layer — two wrote the threshold `100000` in `app.ts` instead of using the generated
  requirement, one compared `state === 'Confirmed'`. The reference shows the leak-free form (probing the generated
  `requires`), but no agent found it. Context (a) has the threshold in its app layer by construction (no model).
- **Cost**: context (b) reads the model and generated code: about 2.3× the input tokens of (a) (mean 358k vs 144k),
  similar output, and about 1.5× the app-layer LOC.
- **Protocol for the main run**: keep the harness as fixed after pilot 1; version the hidden suite anew (it is now
  public in the repository); add tasks that exercise omissions; report the leak hits with file and line as here.

Implication for stage 1b–2: the guidance (1b) should show the leak-free way to ask the model whether a requirement
applies, and the `needs` clause (2) should make the app layer not need the threshold at all; the leak count above is
the baseline to beat.
