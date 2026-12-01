# Order implementation packet

The packet compares two supplied implementation contexts for the same order and customer use cases. Both use the root `REQUIREMENTS.md`, `ports.ts`, and `app.ts` entry point. The private acceptance suite calls only those exports and injected ports.

## Model context

The files in `model/` express the model that is provided with the second context. Run `dt -r model guide` for documentation, `dt -r model check --for-generation --no-knowledge` to check it, and `dt -r model generate ts` to regenerate its TypeScript. Static model errors exit 2, configuration and I/O failures exit 3, and open decisions use the default reporting policy. The generated runtime is local under `model/generated`; imports are relative, so the copied packet needs no repository alias or `domaintrail/testing` package import.

The hand-written implementation under `reference-model/` adapts the generated code to the shared root app entry. The implementation-only handlers and verifications are private and never staged. This is the strongest expected result for that context: it probes the generated `requires` decision to determine whether credit is needed, rather than copying the threshold into the application layer.

## Run protocol

Initialize an empty run directory outside every repository for the original pilot:

```sh
bun scripts/trial-impl/run.ts init /tmp/dt-cx10/impl-run --phase pilot --seed 123 --allow-dirty
```

The packet tree must be clean unless `--allow-dirty` is supplied. Initialization freezes hashes for the build and all packet files, the exact prompts, model settings, and seeded randomized schedule. The pilot has six attempts: context (a) has two Claude and one Codex attempt; context (b) has one Claude and two Codex attempts. Keep this `pilot` phase unchanged for comparison with the original measurement.

The re-measure phase adds context (c), without changing (a) or (b): it is context (b), plus the `AGENTS.md` created by the frozen build's `dt init --apply` in an empty directory, copied to each work directory's root. Claude attempts also receive the generated `CLAUDE.md`, whose one line is `@AGENTS.md`; `run.json` records that file and content. The generated guidance references the current build's guide topics. The re-measure schedules three context (c) attempts (one Claude and two Codex), with the same requirements, hidden acceptance suite and model settings:

```sh
bun scripts/trial-impl/run.ts init /tmp/dt-cx11/impl-remeasure --phase remeasure --seed 123 --allow-dirty
bun scripts/trial-impl/run.ts run /tmp/dt-cx11/impl-remeasure --dry-run-reference
bun scripts/trial-impl/score.ts /tmp/dt-cx11/impl-remeasure
```

The dry run installs the context (b) reference implementation in each (c) workspace and runs the normal staging and scoring pipeline. Use it to validate the re-measure harness before scheduling agents; agent measurements are then run without `--dry-run-reference` in a fresh run directory.

Run scheduled attempts with `bun scripts/trial-impl/run.ts run /tmp/dt-cx10/impl-run`, optionally adding `--only <ID>`. `status` reports completion. `--dry-run-reference` substitutes the reference implementation and exercises the same stage, copy-back, and scoring pipeline without starting agents. A run directory is permanently marked as either agent or dry-run mode; the modes cannot be mixed. An unfinished attempt without `attempt.json` is staged from scratch on resume. Each attempt receives a fresh `mkdtemp` workspace under the configured operating-system temp directory; its completed source and transcript are copied to the run directory afterward. No hidden tests or reference files are staged to an agent workspace.

Claude uses `claude -p`, model `claude-sonnet-5-5`, project settings, strict MCP config, and work-directory-scoped Read/Write/Edit/Glob/Grep tools. Bash is limited to `bun run typecheck`, `bun run test`, `bun test:*`, and `dt:*`. Codex uses `codex exec`, `gpt-6.2-sol`, medium reasoning, and workspace-write with user config and rules ignored. Codex workspace-write does not sandbox reads from other filesystem paths. The hidden suite remains repository-local and must not be pushed until all trials finish. Agents receive one task prompt and can make one implementation turn; no repair prompt is sent.

For each attempt, the frozen package scripts provide `bun run typecheck` and `bun run test`; the latter permits a clean pass when no visible tests have been added. Context (b) also receives the frozen `dt` CLI and copied runtime dependencies through a local shim. No repository `node_modules` link is made available.

## Prompt text

The common prompt wrapper is identical for both contexts:

```text
You are implementing the supplied business requirements in TypeScript. Read REQUIREMENTS.md, ports.ts, and app.ts. Implement the use cases registerCustomer, changeEmail, and confirmOrder through those shared interfaces. Use the supplied ports for external operations. Implement the exports in the root `app.ts`; use the supplied model files when present. You may run bun run typecheck and bun run test in this directory. When finished, summarize the files changed and checks run.

Business requirements:

{the exact text of REQUIREMENTS.md}
```

When the model files are supplied, contexts (b) and (c) append only this sentence to the common prompt:

```text
The `dt guide` command is available for DomainTrail documentation.
```

## Scoring

Run `bun scripts/trial-impl/score.ts <run-dir>`. The private suite runs with its working directory in a harness directory, not the attempt workspace, so an agent-provided `bunfig.toml` or preload cannot affect it. Bun's JUnit results produce U1–U4 outcomes and the overall pass result. Spy reports count credit calls below the threshold and after inventory shortage; counts are captured before test assertions. A missing root `app.ts` produces `NA` for measured outcomes.

The TypeScript compiler API scans every non-generated source file for numeric, bigint, string, template, and constant-folded numeric threshold values. `score.json` records file and line for every hit. It separately scans the root app and recursively imported non-domain files for app-layer leaks, LOC, and branch count. The unchanged state-comparison metric counts narrowing to read a state's fields as well as command-availability checks; it is reported for contexts (b) and (c), so pilot numbers remain comparable. `results.csv` has one row per attempt; `summary.md` reports mean and median per metric and context, rather than totals.
