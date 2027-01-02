## やったこと

- Set a 30-second timeout in `capabilities/analysis/src/core/mutations.test.ts`, matching the mutation CLI tests. Each fixture runs a full model analysis for every mutant, and the host reported elapsed times of 5.15–8.65 seconds for three tests under the five-second default.
- Kept the per-mutant analysis assertions. All ten tests passed in isolation before and after the timeout change.

## 実行した検査とその結果

- Exit 0 — `bun run fmt`, `bun run build`, `bun run typecheck`, `bun ./bin/dt.ts -r examples/shop generate ts`, `bun run lint`, and `bun run fmt:check`.
- Exit 0 — `bun test capabilities/analysis/src/core/mutations.test.ts` (10 passed before and after the change, including all three host failures).
- Exit 1 — `rg -n --hidden -g '!.git' -g '!.git/**' -g '!**/.env*' '^(<{7}|={7}|>{7})([ \t].*)?$' .` found no conflict markers.

## やっていないこと・判断に迷ったこと・残るリスク

ホストの全体実行時の負荷は WORKER の単体実行では再現しませんでした。30 秒の設定での全体検査はホスト側に残っています。

## コミットメッセージの案

feat(modeling): record undecided rules for requester review

Show the current command, function, or state rule beside the requester's words.
Use the target context's open policy and flag direct and indirect changes during base review.
Publish declaration diff schema version 5 for open rule changes.
Give the mutation fixtures time to reanalyze each variant on a loaded runner.
