# Nonogram Solver

[![nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/Dimaa099/nonogram-solver-20261202/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/Dimaa099/nonogram-solver-20261202/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)

A fast, deterministic nonogram (paint-by-numbers) solver written from scratch
in plain JavaScript for the [make.fun bounty](https://make.fun/bounty/nonogram-solver-01-run-20261202).
One run answers all 10 instances of a set (`node main.ts`, Node 22).

## How it works

- **Exact line solving.** Each row and column is solved exactly with a
  forward/backward dynamic program over its block clues: it counts the
  line's placements and fixes every cell all placements agree on. Lines are
  re-solved only when a crossing cell changes.
- **Probing.** A single unknown cell (or one whole line, when it has few
  placements) is tried both ways; a value that contradicts is ruled out, and
  cells both trials agree on are kept. This is what cracks the medium
  puzzles that line solving alone cannot finish.
- **Depth-first search.** The branch is a block of the most constrained
  line, tried at each of its possible starts, most completions first; a
  whole line is branched over when it has few placements, and single cells
  are the fallback. The search runs on an explicit stack, so it never
  overflows the call stack on deep puzzles.
- **Deterministic budgeting.** Every decision is budgeted by counted work
  (line solves), never by the wall clock, so two runs on the same set write
  byte-identical answers. A puzzle the search cannot finish inside its work
  share is still answered in format (unknown cells empty).

## Layout

- `main.ts` — the whole solver (no dependencies, Node built-ins only)
- `test/line_test.mjs` — unit tests: the line DP checked against exhaustive
  brute force on thousands of random small lines (`node test/line_test.mjs`)

## Results

- Practice set: **600,000 / 1,000,000** (6 of 10 solved), deterministic
  across runs, ~14 s on this machine (60 s wall for the set).
- House baseline (line-guess 1.0.0) scores 200,000 on the same set.
