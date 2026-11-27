# Diff two texts faster — make.fun bounty entry

[![make.fun bounty](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/oxizbinance-aox/diff-speed-20261126/rank.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/oxizbinance-aox/diff-speed-20261126/reward.svg)](https://make.fun/bounty/diff-speed-01-run-20261126)

An exact, fast drop-in for **makefun-diff 1.0.0**, built for the
[make.fun "Diff two texts faster" bounty](https://make.fun/bounty/diff-speed-01-run-20261126)
($100 pot, closes 29 November 2026). It returns make.fun's own patch of two
texts — byte-identical to the house baseline on every case — in a fraction of
the baseline's CPU time.

## Method

The reference is exact but slow: it builds a linked list of edit components
for every path it explores (millions of small objects per case) and copies
every line into its own string. This entry runs the reference's search exactly
— same diagonals, same furthest-reaching rule, same deletion-preferred
tie-break, same "no move past either text's end" rule — but with the inner
loop in WebAssembly:

- **Zero-copy line tables.** Each text is scanned once for `\n` offsets; a
  line is a (start, end) range into the original string, never a copy. The
  middle slice the search runs on is a pair of index ranges.
- **Two independent 32-bit hashes per line** (FNV-1a, two seeds), computed in
  a single pass. Two lines are compared by hash first and, on a match,
  verified code unit by code unit — a hash collision can never lie its way
  into an answer.
- **The forward search runs in WASM** (an embedded 751-byte module). Branchless
  choice (`x = max(byDel, byIns)`, invalid source = -1, deletion winning ties),
  inlined snake with hash-A-first short-circuit (99.9% of visits the first
  comparison fails), `-1` sentinels around every V row so the loop has no
  boundary logic, and termination checked once per depth (only diagonal
  `k == N-M` can finish). The V table is written flat into the module's linear
  memory.
- **Exactness is verified, not assumed.** The backtrack walks the WASM V table
  with the same tie-break, and every kept line is verified code unit by code
  unit against the raw texts. If a hash collision ever moved the search, the
  verification fails and the exact pure-JS search (same flat layout, exact
  line equality) is run instead — so the answer is always exact.
- **The patch** is assembled from the runs with the reference's hunk and
  context rules, writing each covered line straight out of the raw texts.

Each case is answered alone: the compiled WASM module and its instance are
code and scratch memory, not case data — every search re-copies the hash
arrays and rewrites the V table from row 0, and nothing is carried from one
case to the next.

## Practice-set timings

Measured on the kit's practice set (4 cases, ~21k–32k lines each), same
machine, `node --no-incremental-marking`. CPU time is what the bounty ranks
on; lower is better.

| case | baseline CPU | this entry CPU |
| --- | --- | --- |
| g-0001 | 414.9 ms | 164.4 ms |
| g-0002 | 378.5 ms | 101.9 ms |
| g-0003 | 360.3 ms | 64.1 ms |
| g-0004 | 367.1 ms | 63.4 ms |
| **total** | **1520.8 ms** | **393.9 ms** |

**3.86× faster than the house baseline (makefun-diff 1.0.0) on total CPU time,
byte-exact on all 4 practice cases.**

## Files

- `solve.js` — the entry: `run(input)` returns the patch as one string.
- `main.ts` — the program the harness runs (`node /bot/main.ts`): reads
  `/input/cases.json`, answers each case alone, writes `/output/answers.json`.
  It sets `--no-incremental-marking` before importing `solve.js`, the same V8
  flag the house baseline runs under.

## Claims

- Byte-exact against makefun-diff 1.0.0 on every practice case.
- Faster than the house baseline on total CPU time (see table above).
- No fee to enter; no cross-case caching; no network; JS/TS source only.
