// Nonogram solver for make.fun nonogram-solver-01-run-20261202.
//
// One program answers all 10 instances of a set in a single run:
//   node /bot/main.ts            (reads /input/<id>/puzzle.txt, writes /output/<id>/solution.txt)
// Local runs can point it elsewhere with MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR.
//
// Method (all my own code, written for this competition):
//   * exact line solving: a forward/backward dynamic program over each line's
//     block clues, counting placements and fixing every cell all placements
//     agree on. Lines are re-solved only when a crossing cell changes.
//   * probing: a single unknown cell (or one whole line, when it has few
//     placements) is tried both ways; a value that contradicts is ruled out,
//     and cells both trials agree on are kept. Probing runs only where it is
//     cheap, i.e. when few cells are still unknown.
//   * depth-first search over block positions: the branch is a block of the
//     most constrained line, tried at each of its possible starts, most
//     completions first. A block start fixes a whole block plus its
//     separators, so each branch prunes most of that line's placements.
//     Single-cell branching is the fallback when a line's blocks all have
//     many starts.
//   * every decision is budgeted by counted work (line solves), never by the
//     wall clock, so two runs on the same set write identical bytes.
//   * a puzzle the search cannot finish inside its work share is answered
//     with its best partial grid (unknown cells empty): always in format,
//     even when it earns nothing.
//
// No network, no clock, no environment reads, no files outside /bot, /input,
// /output, /tmp. Node 22, built-in modules only.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;
const CAP = 1000000; // saturating cap for placement counts (zero vs non-zero is exact)

// Total counted work for the whole set. A work unit is roughly one DP cell
// of a line solve, so a 70-cell line with ~18 blocks costs ~1,300 units.
// Calibrated so a full practice run stays far inside the 60 s wall.
const TOTAL_WORK = 450000000;
// A line with at most this many placements is branched over as a whole line.
const LINE_BRANCH_MAX = 24;
// A block with at most this many starts is branched over by start position.
const BLOCK_BRANCH_MAX = 10;
// Cell probing only runs while a puzzle has at most this many unknowns.
const PROBE_MAX_UNKNOWN = 600;
// Line probing only runs on lines with at most this many placements.
const LINE_PROBE_MAX = 16;

// ---------------------------------------------------------------------------
// Puzzle input
// ---------------------------------------------------------------------------

function readPuzzle(text) {
  const lines = text.split('\n');
  const [W, H] = lines[0].trim().split(/\s+/).map(Number);
  const parse = (s) => {
    const t = (s ?? '').trim();
    return t === '' || t === '0' ? [] : t.split(/\s+/).map(Number);
  };
  const rows = [];
  const cols = [];
  for (let y = 0; y < H; y++) rows.push(parse(lines[1 + y]));
  for (let x = 0; x < W; x++) cols.push(parse(lines[1 + H + x]));
  return { W, H, rows, cols };
}

function gridText(puz, grid) {
  const { W, H } = puz;
  const out = [];
  for (let y = 0; y < H; y++) {
    let s = '';
    for (let x = 0; x < W; x++) s += grid[y * W + x] === FILLED ? '#' : '.';
    out.push(s);
  }
  return out.join('\n') + '\n';
}

function verifyPuzzle(puz, grid) {
  const { W, H, rows, cols } = puz;
  const clueOf = (cells) => {
    const out = [];
    let run = 0;
    for (const c of cells) {
      if (c === FILLED) run++;
      else if (run > 0) { out.push(run); run = 0; }
    }
    if (run > 0) out.push(run);
    return out;
  };
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  for (let y = 0; y < H; y++) {
    if (!same(clueOf(grid.subarray(y * W, (y + 1) * W)), rows[y])) return false;
  }
  for (let x = 0; x < W; x++) {
    const col = new Array(H);
    for (let y = 0; y < H; y++) col[y] = grid[y * W + x];
    if (!same(clueOf(col), cols[x])) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Line analysis: forward/backward placement DP over one line.
//
// cells: Uint8Array-ish of length L, values UNKNOWN/FILLED/EMPTY.
// clue:  array of block lengths.
// Writes into the shared result S:
//   S.out[c]   forced value of cell c (UNKNOWN when undecided)
//   S.fill[c]  placements covering c (capped), S.empty[c] placements leaving c empty
//   S.total    placements of the line (capped); -1 when no placement fits
//   S.starts   when wantStarts: per block, the list of possible start positions
// Returns S.total, or -1 on contradiction.
// ---------------------------------------------------------------------------

const S = {
  ePre: new Int32Array(256),
  fPre: new Int32Array(256),
  fwd: new Float64Array(256 * 256),
  bwd: new Float64Array(256 * 256),
  diff: new Float64Array(256),
  out: new Uint8Array(256),
  fill: new Float64Array(256),
  empty: new Float64Array(256),
  startCnt: new Int32Array(256),
  startList: new Int32Array(256 * 256),
  startW: new Float64Array(256 * 256),
  total: 0,
};

function ensureScratch(L, k) {
  const need = (k + 1) * (L + 1);
  if (S.fwd.length < need) {
    S.fwd = new Float64Array(need * 2);
    S.bwd = new Float64Array(need * 2);
  }
  if (S.ePre.length < L + 1) {
    S.ePre = new Int32Array((L + 1) * 2);
    S.fPre = new Int32Array((L + 1) * 2);
    S.diff = new Float64Array((L + 1) * 2);
    S.out = new Uint8Array((L + 1) * 2);
    S.fill = new Float64Array((L + 1) * 2);
    S.empty = new Float64Array((L + 1) * 2);
  }
  if (S.startList.length < k * (L + 1)) {
    S.startList = new Int32Array(k * (L + 1) * 2);
    S.startW = new Float64Array(k * (L + 1) * 2);
  }
  if (S.startCnt.length < k) S.startCnt = new Int32Array(k * 2);
}

function analyzeLine(cells, clue, wantStarts) {
  const L = cells.length;
  const k = clue.length;
  ensureScratch(L, k);
  const W1 = L + 1;
  const { ePre, fPre, fwd, bwd, diff, out, fill, empty } = S;
  for (let i = 0; i < L; i++) {
    ePre[i + 1] = ePre[i] + (cells[i] === EMPTY ? 1 : 0);
    fPre[i + 1] = fPre[i] + (cells[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a, b) => ePre[b] - ePre[a] === 0;
  const noFilled = (a, b) => fPre[b] - fPre[a] === 0;
  // fwd[j][i]: placements of blocks 0..j-1 inside [0, i).
  for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const row = j * W1;
    const prev = (j - 1) * W1;
    fwd[row] = 0;
    for (let i = 1; i <= L; i++) {
      let v = cells[i - 1] !== FILLED ? fwd[row + i - 1] : 0;
      const s = i - len;
      if (s >= 0 && noEmpty(s, i)) {
        if (j === 1) v += fwd[s];
        else if (s >= 1 && cells[s - 1] !== FILLED) v += fwd[prev + s - 1];
      }
      fwd[row + i] = v > CAP ? CAP : v;
    }
  }
  const total = fwd[k * W1 + L];
  if (total === 0) { S.total = -1; return -1; }
  // bwd[j][i]: placements of blocks j..k-1 inside [i, L).
  for (let i = 0; i <= L; i++) bwd[k * W1 + i] = noFilled(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    const row = j * W1;
    const next = (j + 1) * W1;
    bwd[row + L] = 0;
    for (let i = L - 1; i >= 0; i--) {
      let v = cells[i] !== FILLED ? bwd[row + i + 1] : 0;
      const e = i + len;
      if (e <= L && noEmpty(i, e)) {
        if (j === k - 1) v += bwd[k * W1 + e];
        else if (e < L && cells[e] !== FILLED) v += bwd[next + e + 1];
      }
      bwd[row + i] = v > CAP ? CAP : v;
    }
  }
  // Placements covering each cell, via a difference array over block starts.
  for (let i = 0; i <= L; i++) diff[i] = 0;
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    const frow = j * W1;
    const brow = (j + 1) * W1;
    for (let s = 0; s + len <= L; s++) {
      if (!noEmpty(s, s + len)) continue;
      const left = j === 0 ? fwd[s] : (s >= 1 && cells[s - 1] !== FILLED ? fwd[frow + s - 1] : 0);
      if (left === 0) continue;
      const e = s + len;
      const right = j === k - 1 ? bwd[k * W1 + e] : (e < L && cells[e] !== FILLED ? bwd[brow + e + 1] : 0);
      if (right === 0) continue;
      let w = left * right;
      if (w > CAP) w = CAP;
      diff[s] += w;
      diff[e] -= w;
    }
  }
  // Placements leaving each cell empty: blocks 0..j-1 before c, blocks j..
  // after c, so c sits in a gap. A cell fixed FILLED can never sit in a gap.
  for (let c = 0; c < L; c++) {
    if (cells[c] === FILLED) { empty[c] = 0; continue; }
    let v = 0;
    for (let j = 0; j <= k; j++) {
      const a = fwd[j * W1 + c];
      if (a === 0) continue;
      const b = bwd[j * W1 + c + 1];
      if (b === 0) continue;
      v += a * b;
      if (v > CAP) { v = CAP; break; }
    }
    empty[c] = v;
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += diff[c];
    fill[c] = run > CAP ? CAP : run;
    const f = fill[c];
    const e = empty[c];
    if (cells[c] !== UNKNOWN) {
      out[c] = cells[c];
      if (cells[c] === FILLED && f === 0) { S.total = -1; return -1; }
      if (cells[c] === EMPTY && e === 0) { S.total = -1; return -1; }
    } else {
      if (f === 0 && e === 0) { S.total = -1; return -1; }
      out[c] = f === 0 ? EMPTY : e === 0 ? FILLED : UNKNOWN;
    }
  }
  // Possible starts per block, with a completion weight each.
  if (wantStarts) {
    for (let j = 0; j < k; j++) {
      const len = clue[j];
      const frow = j * W1;
      const brow = (j + 1) * W1;
      let n = 0;
      for (let s = 0; s + len <= L; s++) {
        if (!noEmpty(s, s + len)) continue;
        const left = j === 0 ? fwd[s] : (s >= 1 && cells[s - 1] !== FILLED ? fwd[frow + s - 1] : 0);
        if (left === 0) continue;
        const e = s + len;
        const right = j === k - 1 ? bwd[k * W1 + e] : (e < L && cells[e] !== FILLED ? bwd[brow + e + 1] : 0);
        if (right === 0) continue;
        let w = left * right;
        if (w > CAP) w = CAP;
        S.startList[j * W1 + n] = s;
        S.startW[j * W1 + n] = w;
        n++;
      }
      S.startCnt[j] = n;
    }
  }
  S.total = total;
  return total;
}

// Enumerate every placement of a line consistent with its cells, as an
// array of Uint8Array rows (1 filled, 0 empty), or null when there are more
// than `cap` of them.
function enumPlacements(cells, clue, cap) {
  const L = cells.length;
  const k = clue.length;
  const res = [];
  const cur = new Uint8Array(L);
  const fPre = S.fPre;
  const ePre = S.ePre;
  for (let i = 0; i < L; i++) {
    ePre[i + 1] = ePre[i] + (cells[i] === EMPTY ? 1 : 0);
    fPre[i + 1] = fPre[i] + (cells[i] === FILLED ? 1 : 0);
  }
  const hasFilled = (a, b) => fPre[b] - fPre[a] > 0;
  const noEmpty = (a, b) => ePre[b] - ePre[a] === 0;
  const rec = (j, pos) => {
    if (res.length > cap) return;
    if (j === k) {
      if (hasFilled(pos, L)) return;
      for (let i = pos; i < L; i++) cur[i] = 0;
      res.push(cur.slice());
      return;
    }
    const len = clue[j];
    let minRest = 0;
    for (let t = j + 1; t < k; t++) minRest += clue[t] + 1;
    for (let s = pos; s + len + minRest <= L; s++) {
      if (hasFilled(pos, s)) break;
      if (!noEmpty(s, s + len)) continue;
      const e = s + len;
      if (j < k - 1 && (e >= L || cells[e] === FILLED)) continue;
      for (let i = pos; i < s; i++) cur[i] = 0;
      for (let i = s; i < e; i++) cur[i] = 1;
      if (e < L) cur[e] = 0;
      rec(j + 1, j === k - 1 ? e : e + 1);
      if (res.length > cap) return;
    }
  };
  rec(0, 0);
  return res.length > cap ? null : res;
}

// ---------------------------------------------------------------------------
// Propagation: line solving to a fixed point.
// work: { n, limit } counted work; returns 'solved' | 'stuck' |
// 'contradiction' | 'budget'. initRows/initCols are arrays of line indexes
// to start dirty, or null for all lines.
// ---------------------------------------------------------------------------

const P = {
  rDirty: new Uint8Array(256),
  cDirty: new Uint8Array(256),
  rStack: new Int32Array(256),
  cStack: new Int32Array(256),
  rowBuf: new Uint8Array(256),
  colBuf: new Uint8Array(256),
};

function ensurePropScratch(W, H) {
  if (P.rDirty.length < H) P.rDirty = new Uint8Array(H * 2);
  if (P.cDirty.length < W) P.cDirty = new Uint8Array(W * 2);
  if (P.rStack.length < H) P.rStack = new Int32Array(H * 2);
  if (P.cStack.length < W) P.cStack = new Int32Array(W * 2);
  if (P.rowBuf.length < W) P.rowBuf = new Uint8Array(W * 2);
  if (P.colBuf.length < H) P.colBuf = new Uint8Array(H * 2);
}

function propagate(puz, grid, work, initRows, initCols) {
  const { W, H, rows, cols } = puz;
  ensurePropScratch(W, H);
  const { rDirty, cDirty, rStack, cStack, rowBuf, colBuf } = P;
  rDirty.fill(0, 0, H);
  cDirty.fill(0, 0, W);
  let rTop = 0;
  let cTop = 0;
  if (initRows) {
    for (let i = 0; i < initRows.length; i++) {
      const y = initRows[i];
      if (!rDirty[y]) { rDirty[y] = 1; rStack[rTop++] = y; }
    }
  } else {
    for (let y = 0; y < H; y++) { rDirty[y] = 1; rStack[rTop++] = y; }
  }
  if (initCols) {
    for (let i = 0; i < initCols.length; i++) {
      const x = initCols[i];
      if (!cDirty[x]) { cDirty[x] = 1; cStack[cTop++] = x; }
    }
  } else {
    for (let x = 0; x < W; x++) { cDirty[x] = 1; cStack[cTop++] = x; }
  }
  while (rTop > 0 || cTop > 0) {
    while (rTop > 0) {
      const y = rStack[--rTop];
      rDirty[y] = 0;
      const base = y * W;
      let unk = 0;
      for (let x = 0; x < W; x++) {
        const v = grid[base + x];
        rowBuf[x] = v;
        if (v === UNKNOWN) unk++;
      }
      if (unk === 0) continue;
      work.n += (rows[y].length + 1) * (W + 1);
      if (work.n > work.limit) return 'budget';
      const sub = rowBuf.subarray(0, W);
      if (analyzeLine(sub, rows[y], false) < 0) return 'contradiction';
      for (let x = 0; x < W; x++) {
        const nv = S.out[x];
        if (nv !== sub[x]) {
          grid[base + x] = nv;
          if (!cDirty[x]) { cDirty[x] = 1; cStack[cTop++] = x; }
        }
      }
    }
    while (cTop > 0) {
      const x = cStack[--cTop];
      cDirty[x] = 0;
      let unk = 0;
      for (let y = 0; y < H; y++) {
        const v = grid[y * W + x];
        colBuf[y] = v;
        if (v === UNKNOWN) unk++;
      }
      if (unk === 0) continue;
      work.n += (cols[x].length + 1) * (H + 1);
      if (work.n > work.limit) return 'budget';
      const sub = colBuf.subarray(0, H);
      if (analyzeLine(sub, cols[x], false) < 0) return 'contradiction';
      for (let y = 0; y < H; y++) {
        const nv = S.out[y];
        if (nv !== sub[y]) {
          grid[y * W + x] = nv;
          if (!rDirty[y]) { rDirty[y] = 1; rStack[rTop++] = y; }
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return 'solved';
}

// ---------------------------------------------------------------------------
// Probing
// ---------------------------------------------------------------------------

function countUnknown(grid) {
  let n = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) n++;
  return n;
}

// One cell-probing pass over the grid (changed in place). Tries both values
// of every unknown cell, in row-major order, with line solving only.
// Returns 'solved' | 'stuck' | 'contradiction' | 'budget' | 'changed'.
function probeCellPass(puz, grid, work) {
  const { W, H } = puz;
  let changedAny = false;
  for (let cell = 0; cell < grid.length; cell++) {
    if (grid[cell] !== UNKNOWN) continue;
    if (work.n > work.limit) return 'budget';
    const y = (cell / W) | 0;
    const x = cell % W;
    let solvedGrid = null;
    let contra = 0;
    const trials = [null, null];
    for (let vi = 0; vi < 2; vi++) {
      const v = vi === 0 ? FILLED : EMPTY;
      const g = grid.slice();
      g[cell] = v;
      const st = propagate(puz, g, work, [y], [x]);
      if (st === 'budget') return 'budget';
      if (st === 'solved') { solvedGrid = g; break; }
      if (st === 'contradiction') { contra++; continue; }
      trials[vi] = g;
    }
    if (solvedGrid) {
      grid.set(solvedGrid);
      return 'solved';
    }
    if (contra === 2) return 'contradiction';
    if (contra === 1) {
      // The trial that did not contradict is forced (it may have deduced more).
      const g = trials[0] ?? trials[1];
      grid.set(g);
      changedAny = true;
      continue;
    }
    // Both trials stuck: keep the cells they agree on.
    const [a, b] = trials;
    let changed = false;
    for (let i = 0; i < grid.length; i++) {
      if (grid[i] === UNKNOWN && a[i] !== UNKNOWN && a[i] === b[i]) {
        grid[i] = a[i];
        changed = true;
      }
    }
    if (changed) {
      changedAny = true;
      const st = propagate(puz, grid, work, null, null);
      if (st === 'solved') return 'solved';
      if (st === 'contradiction') return 'contradiction';
      if (st === 'budget') return 'budget';
    }
  }
  return changedAny ? 'changed' : 'stuck';
}

// Probe one line (row when isRow, else column): try each of its placements,
// drop the ones that contradict, keep cells all survivors agree on.
// Returns 'solved' | 'stuck' | 'contradiction' | 'budget' | 'changed' | 'skip'.
function probeLine(puz, grid, work, isRow, idx) {
  const { W, H, rows, cols } = puz;
  const L = isRow ? W : H;
  const clue = isRow ? rows[idx] : cols[idx];
  const buf = new Uint8Array(L);
  if (isRow) {
    for (let x = 0; x < W; x++) buf[x] = grid[idx * W + x];
  } else {
    for (let y = 0; y < H; y++) buf[y] = grid[y * W + idx];
  }
  const total = analyzeLine(buf, clue, false);
  if (total < 0) return 'contradiction';
  if (total === 0 || total > LINE_PROBE_MAX) return 'skip';
  const placements = enumPlacements(buf, clue, LINE_PROBE_MAX);
  if (!placements) return 'skip';
  const survivors = [];
  for (const pl of placements) {
    const g = grid.slice();
    if (isRow) {
      for (let x = 0; x < W; x++) g[idx * W + x] = pl[x] === 1 ? FILLED : EMPTY;
    } else {
      for (let y = 0; y < H; y++) g[y * W + idx] = pl[y] === 1 ? FILLED : EMPTY;
    }
    const allCols = [];
    for (let x = 0; x < W; x++) allCols.push(x);
    const allRows = [];
    for (let y = 0; y < H; y++) allRows.push(y);
    const st = propagate(puz, g, work, isRow ? [idx] : allRows, isRow ? allCols : [idx]);
    if (st === 'budget') return 'budget';
    if (st === 'solved') { grid.set(g); return 'solved'; }
    if (st === 'contradiction') continue;
    survivors.push(g);
  }
  if (survivors.length === 0) return 'contradiction';
  if (survivors.length === placements.length) return 'stuck';
  let changed = false;
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] !== UNKNOWN) continue;
    const v = survivors[0][i];
    if (v === UNKNOWN) continue;
    let agree = true;
    for (let s = 1; s < survivors.length; s++) {
      if (survivors[s][i] !== v) { agree = false; break; }
    }
    if (agree) { grid[i] = v; changed = true; }
  }
  if (!changed) return 'stuck';
  const st = propagate(puz, grid, work, null, null);
  if (st === 'solved') return 'solved';
  if (st === 'contradiction') return 'contradiction';
  if (st === 'budget') return 'budget';
  return 'changed';
}

// ---------------------------------------------------------------------------
// Depth-first search
// ---------------------------------------------------------------------------

// Choose the branch: the most constrained line (fewest unknown cells), and
// inside it the block with the fewest possible starts, or a cell when no
// block is branchable. Returns {kind:'block', isRow, idx, block, starts[]}
// or {kind:'cell', cell, value} or null when nothing is unknown.
function chooseBranch(puz, grid) {
  const { W, H, rows, cols } = puz;
  let bestLine = -1;
  let bestIsRow = true;
  let bestUnk = Infinity;
  for (let y = 0; y < H; y++) {
    let n = 0;
    let first = -1;
    for (let x = 0; x < W; x++) {
      if (grid[y * W + x] === UNKNOWN) { n++; if (first < 0) first = y * W + x; }
    }
    if (n > 0 && n < bestUnk) { bestUnk = n; bestLine = y; bestIsRow = true; }
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < H; y++) {
      if (grid[y * W + x] === UNKNOWN) { n++; if (first < 0) first = y * W + x; }
    }
    if (n > 0 && n < bestUnk) { bestUnk = n; bestLine = x; bestIsRow = false; }
  }
  if (bestLine < 0) return null;
  const L = bestIsRow ? W : H;
  const clue = bestIsRow ? rows[bestLine] : cols[bestLine];
  const buf = new Uint8Array(L);
  if (bestIsRow) {
    for (let x = 0; x < W; x++) buf[x] = grid[bestLine * W + x];
  } else {
    for (let y = 0; y < H; y++) buf[y] = grid[y * W + bestLine];
  }
  const total = analyzeLine(buf, clue, true);
  if (total < 0) return { kind: 'contradiction' };
  // Whole-line branching when placements are few.
  if (total > 0 && total <= LINE_BRANCH_MAX) {
    const placements = enumPlacements(buf, clue, LINE_BRANCH_MAX);
    if (placements) return { kind: 'line', isRow: bestIsRow, idx: bestLine, placements };
  }
  // Block branching: the block with the fewest starts (>1).
  const W1 = L + 1;
  let bestBlock = -1;
  let bestStarts = null;
  let bestCount = Infinity;
  for (let j = 0; j < clue.length; j++) {
    const n = S.startCnt[j];
    if (n > 1 && n < bestCount) {
      bestCount = n;
      bestBlock = j;
      bestStarts = [];
      for (let i = 0; i < n; i++) {
        bestStarts.push({ s: S.startList[j * W1 + i], w: S.startW[j * W1 + i] });
      }
    }
  }
  if (bestBlock >= 0 && bestCount <= BLOCK_BRANCH_MAX) {
    bestStarts.sort((a, b) => b.w - a.w || a.s - b.s);
    return { kind: 'block', isRow: bestIsRow, idx: bestLine, block: bestBlock, starts: bestStarts.map((o) => o.s) };
  }
  // Cell branching: the unknown cell of this line whose fill/empty split is
  // most even, trying the more frequent value first.
  let bestCell = -1;
  let bestScore = -1;
  let bestVal = FILLED;
  for (let c = 0; c < L; c++) {
    if (buf[c] !== UNKNOWN) continue;
    const f = S.fill[c];
    const e = S.empty[c];
    const score = Math.min(f, e);
    if (score > bestScore) {
      bestScore = score;
      bestCell = bestIsRow ? bestLine * W + c : c * W + bestLine;
      bestVal = f >= e ? FILLED : EMPTY;
    }
  }
  if (bestCell < 0) return null;
  return { kind: 'cell', cell: bestCell, value: bestVal };
}

// Build the i-th child grid of a branch, from the (already propagated)
// parent grid, plus the dirty lines the child should start from.
function childOf(puz, grid, br, i) {
  const { W, H, rows, cols } = puz;
  const g = grid.slice();
  if (br.kind === 'line') {
    const pl = br.placements[i];
    if (br.isRow) {
      for (let x = 0; x < W; x++) g[br.idx * W + x] = pl[x] === 1 ? FILLED : EMPTY;
      const allCols = [];
      for (let x = 0; x < W; x++) allCols.push(x);
      return { grid: g, initRows: [br.idx], initCols: allCols };
    }
    for (let y = 0; y < H; y++) g[y * W + br.idx] = pl[y] === 1 ? FILLED : EMPTY;
    const allRows = [];
    for (let y = 0; y < H; y++) allRows.push(y);
    return { grid: g, initRows: allRows, initCols: [br.idx] };
  }
  if (br.kind === 'block') {
    const s = br.starts[i];
    const len = (br.isRow ? rows[br.idx] : cols[br.idx])[br.block];
    if (br.isRow) {
      const y = br.idx;
      const base = y * W;
      for (let x = s; x < s + len; x++) g[base + x] = FILLED;
      if (s > 0) g[base + s - 1] = EMPTY;
      if (s + len < W) g[base + s + len] = EMPTY;
      const allCols = [];
      for (let x = 0; x < W; x++) allCols.push(x);
      return { grid: g, initRows: [y], initCols: allCols };
    }
    const x = br.idx;
    for (let y = s; y < s + len; y++) g[y * W + x] = FILLED;
    if (s > 0) g[(s - 1) * W + x] = EMPTY;
    if (s + len < H) g[(s + len) * W + x] = EMPTY;
    const allRows = [];
    for (let y = 0; y < H; y++) allRows.push(y);
    return { grid: g, initRows: allRows, initCols: [x] };
  }
  // Cell branch: the chosen value first, then the other.
  const v = i === 0 ? br.value : br.value === FILLED ? EMPTY : FILLED;
  const y = (br.cell / W) | 0;
  const x = br.cell % W;
  g[br.cell] = v;
  return { grid: g, initRows: [y], initCols: [x] };
}

function branchChildCount(br) {
  if (br.kind === 'line') return br.placements.length;
  if (br.kind === 'block') return br.starts.length;
  return 2;
}

// Depth-first search with an explicit stack (a block branch fixes only a
// few cells, so a recursive search can run thousands of levels deep and
// overflow the call stack). Returns a solved grid, or null.
function dfs(puz, rootGrid, work) {
  const stack = [{ grid: rootGrid, depth: 0, initRows: null, initCols: null, br: null, next: 0 }];
  while (stack.length > 0) {
    const fr = stack[stack.length - 1];
    if (!fr.br) {
      const st = propagate(puz, fr.grid, work, fr.initRows, fr.initCols);
      if (st === 'solved') return fr.grid;
      if (st !== 'stuck') { stack.pop(); continue; }
      // Cheap probing at shallow depth, only while unknowns are few.
      if (fr.depth <= 1 && countUnknown(fr.grid) <= PROBE_MAX_UNKNOWN) {
        const ps = probeCellPass(puz, fr.grid, work);
        if (ps === 'solved') return fr.grid;
        if (ps === 'contradiction' || ps === 'budget') { stack.pop(); continue; }
        if (ps === 'changed') {
          const st2 = propagate(puz, fr.grid, work, null, null);
          if (st2 === 'solved') return fr.grid;
          if (st2 !== 'stuck') { stack.pop(); continue; }
        }
      }
      const br = chooseBranch(puz, fr.grid);
      if (!br || br.kind === 'contradiction') { stack.pop(); continue; }
      fr.br = br;
      fr.next = 0;
    }
    if (work.n > work.limit) return null;
    if (fr.next >= branchChildCount(fr.br)) { stack.pop(); continue; }
    const ch = childOf(puz, fr.grid, fr.br, fr.next++);
    stack.push({ grid: ch.grid, depth: fr.depth + 1, initRows: ch.initRows, initCols: ch.initCols, br: null, next: 0 });
  }
  return null;
}

// ---------------------------------------------------------------------------
// One puzzle, within its work share.
// ---------------------------------------------------------------------------

function solvePuzzle(puz, work) {
  const grid = new Uint8Array(puz.W * puz.H);
  let st = propagate(puz, grid, work, null, null);
  if (st === 'solved') return grid;
  if (st === 'budget') return grid;
  // Settle: line probing over lines with few placements, then cell probing,
  // until a full round moves nothing. Cell probing is the engine that cracks
  // the medium puzzles: it runs even with many unknowns left, bounded only
  // by the work share.
  for (let round = 0; round < 12; round++) {
    let moved = false;
    for (let y = 0; y < puz.H; y++) {
      if (work.n > work.limit) return grid;
      const r = probeLine(puz, grid, work, true, y);
      if (r === 'solved') return grid;
      if (r === 'contradiction' || r === 'budget') return grid;
      if (r === 'changed') moved = true;
    }
    for (let x = 0; x < puz.W; x++) {
      if (work.n > work.limit) return grid;
      const r = probeLine(puz, grid, work, false, x);
      if (r === 'solved') return grid;
      if (r === 'contradiction' || r === 'budget') return grid;
      if (r === 'changed') moved = true;
    }
    const ps = probeCellPass(puz, grid, work);
    if (ps === 'solved') return grid;
    if (ps === 'contradiction' || ps === 'budget') return grid;
    if (ps === 'changed') moved = true;
    st = propagate(puz, grid, work, null, null);
    if (st === 'solved') return grid;
    if (st !== 'stuck') return grid;
    if (!moved) break;
  }
  const solved = dfs(puz, grid, work);
  if (solved) return solved;
  return grid;
}

// ---------------------------------------------------------------------------
// Main: one run over the whole set. Only when this file is the entry point,
// so the solver's pieces can be imported and unit-tested without side effects.
// ---------------------------------------------------------------------------

export { UNKNOWN, FILLED, EMPTY, analyzeLine, enumPlacements, propagate, probeCellPass, probeLine, dfs, solvePuzzle, readPuzzle, gridText, verifyPuzzle, countUnknown, S };

import { pathToFileURL } from 'node:url';

const isMain = (() => {
  try {
    return !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
  } catch {
    return false;
  }
})();

if (isMain) {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

  const ids = readdirSync(I).sort();
  let remaining = TOTAL_WORK;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const puz = readPuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
    const share = Math.floor(remaining / (ids.length - i));
    const work = { n: 0, limit: share };
    const grid = solvePuzzle(puz, work);
    remaining -= work.n;
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), gridText(puz, grid));
  }
}
