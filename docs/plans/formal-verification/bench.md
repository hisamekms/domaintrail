# Generated runtime checks benchmark

The tables below record the runtime before decisions started checking aggregate invariants. The current carried-list
workload includes the result invariants. See [ADR 0057](../../adr/0057-check-result-invariants-in-decisions.md) for
measurements of that workload.

The harness uses `Bun.nanoseconds()`: 3 warm-up rounds, 7 measured rounds, 150 calls per round, median ns/call. Values
are single-process microbenchmark medians on macOS arm64 with Bun 1.4.5 (2026-11-29), not CI timing gates.

The previous **before** table used a different harness. Its carried/rebuilt rows timed equality checks directly, its
choice row called a requirements check, and some rebuilt fixtures shared nested objects. Only the shop `checkOrder`
row is a valid before/after comparison: it changed from O(n²), 5.7 ms at n=1,000, to O(n), 41 µs in that run. The
current corrected harness measures the complete bound decision for the carried-list row, deep-rebuilds value objects
and owned entities for structural comparisons, and calls a generated choice check from a model with choice rules.

To establish comparable baselines for the other rows, I copied this harness into an archive of
`origin/feat/formal-verification` (`8aa846899db1e3fa04d427f67cdc8b73cca0dad4`) and ran it with that branch's
generator and generated shop code. The tables below compare that run with the current generator using the same harness.
“Hand” is the equivalent handwritten operation. Rebuilt entities receive new objects recursively through `unitPrice`;
the Decimal amounts are represented as strings in this model, so the deep copy preserves their values while replacing
all enclosing value objects. Identity is measured separately as “carried by reference.”

| Workload | n | Origin generated (ns/call) | Current generated (ns/call) | Hand (ns/call) |
|---|---:|---:|---:|---:|
| bound decision carrying list by reference | 10 | 606 | 631 | 61 |
| bound decision carrying list by reference | 100 | 563 | 566 | 28 |
| bound decision carrying list by reference | 1,000 | 319 | 298 | 28 |
| decide rebuilt Decimal value list ensures | 10 | 4,310 | 1,344 | 333 |
| decide rebuilt Decimal value list ensures | 100 | 26,681 | 5,841 | 2,002 |
| decide rebuilt Decimal value list ensures | 1,000 | 265,603 | 51,523 | 20,397 |
| shop Order invariants (distinct/unique) | 10 | 606 | 649 | 518 |
| shop Order invariants (distinct/unique) | 100 | 5,559 | 6,517 | 4,615 |
| shop Order invariants (distinct/unique) | 1,000 | 46,996 | 49,414 | 40,126 |
| structural equality of rebuilt owned entities | 10 | 2,196 | 774 | 508 |
| structural equality of rebuilt owned entities | 100 | 22,891 | 1,903 | 1,238 |
| structural equality of rebuilt owned entities | 1,000 | 217,044 | 15,113 | 14,735 |
| union equality of rebuilt values | 10 | 158 | 164 | 147 |
| union equality of rebuilt values | 100 | 1,186 | 1,263 | 1,260 |
| union equality of rebuilt values | 1,000 | 6,401 | 7,573 | 9,362 |
| generated requirements check | 10 | 266 | 271 | 136 |
| generated requirements check | 100 | 1,749 | 1,614 | 691 |
| generated requirements check | 1,000 | 16,181 | 22,278 | 5,033 |
| generated choice check | 10 | 38 | 31 | 18 |
| generated choice check | 100 | 30 | 32 | 9 |
| generated choice check | 1,000 | 16 | 18 | 12 |
| carried by reference equality | 10 | 23 | 24 | 11 |
| carried by reference equality | 100 | 9 | 9 | 5 |
| carried by reference equality | 1,000 | 9 | 9 | 6 |

### Acceptance thresholds

The thresholds from the first run are: carried-by-reference overhead at most 1 µs; rebuilt worst-case list work at
n=1,000 at most 100 µs; and no super-linear work on the `decide` path. The corrected current rows meet each threshold:

| Workload row | n=1,000 | Threshold result |
|---|---:|---|
| bound decision carrying list by reference (includes postconditions) | 0.298 µs | Pass: ≤ 1 µs |
| carried by reference equality | 0.009 µs | Pass: ≤ 1 µs |
| rebuilt Decimal-list bound decision | 51.5 µs | Pass: ≤ 100 µs |
| rebuilt owned-entity equality | 15.1 µs | Pass: ≤ 100 µs |
| rebuilt union equality | 7.6 µs | Pass: ≤ 100 µs |
| shop Order invariants (distinct/unique) | 49.4 µs | Pass: ≤ 100 µs |
| generated requirements check | 22.3 µs | Pass: linear scan; below 100 µs |
| generated choice check | 0.018 µs | Pass: constant work in this fixture |

The `decide` rows scale approximately linearly: the rebuilt Decimal-list decision rises from 1.34 µs at n=10 to
51.5 µs at n=1,000 (about 38× for 100× the list length); the carried-list decision stays below 0.7 µs. The prior
Decimal-list result was about 257 µs and rebuilt-owned equality about 218 µs, so both exceeded the 100 µs ceiling.
The exact-string Decimal fast path and removal of redundant `String()` conversions reduced them to 51.5 µs and
15.1 µs respectively. Decimal values that differ in spelling, such as `1.5` and `1.50`, still take the exact full
comparison path and remain equal by value.

The old “before” table used a different harness; only its shop `checkOrder` row is a valid old before/after comparison:
O(n²), 5.7 ms at n=1,000, to O(n), 41 µs. The origin comparison above runs the corrected harness against an archive
of the committed `origin/feat/formal-verification` generator at the recorded ref, not a worktree, so it did not
modify repository branches or commits.

## CLI check time

After `bun run build`, run `bun run bench:check`. It launches the built CLI three times each on shop and the
five-file X4q change-trial model in `test/fixtures/decisions-x4q`. Each run includes process startup and decision
analysis. The median of the three runs for each fixture must be at most 1.0 seconds.
