// Unit tests for the line solver in ../main.ts: exhaustive brute force over
// all small lines. Run: node test/line_test.mjs
import { analyzeLine, enumPlacements, S, UNKNOWN, FILLED, EMPTY } from '../main.ts';

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rnd = mulberry32(20261202);
let checked = 0;
let failures = 0;

// All assignments of a line consistent with its fixed cells and clue.
function brute(cells, clue) {
  const L = cells.length;
  const out = [];
  for (let mask = 0; mask < (1 << L); mask++) {
    const a = new Uint8Array(L);
    let ok = true;
    for (let i = 0; i < L; i++) {
      a[i] = (mask >> i) & 1;
      if (cells[i] === FILLED && a[i] !== 1) ok = false;
      if (cells[i] === EMPTY && a[i] !== 0) ok = false;
    }
    if (!ok) continue;
    const runs = [];
    let r = 0;
    for (let i = 0; i < L; i++) {
      if (a[i]) r++;
      else if (r) { runs.push(r); r = 0; }
    }
    if (r) runs.push(r);
    if (runs.length === clue.length && runs.every((v, i) => v === clue[i])) out.push(a);
  }
  return out;
}

for (let trial = 0; trial < 4000; trial++) {
  const L = 1 + ((rnd() * 12) | 0);
  // Random clue: random blocks.
  const clue = [];
  let rem = L;
  while (rem > 0 && rnd() < 0.8) {
    const len = 1 + ((rnd() * Math.min(4, rem)) | 0);
    clue.push(len);
    rem -= len + 1;
    if (rem < 0) break;
  }
  // Random partial assignment, biased toward unknown.
  const cells = new Uint8Array(L);
  for (let i = 0; i < L; i++) {
    const r = rnd();
    cells[i] = r < 0.7 ? UNKNOWN : r < 0.85 ? FILLED : EMPTY;
  }
  const expected = brute(cells, clue);
  const total = analyzeLine(cells, clue, true);
  checked++;
  if (expected.length === 0) {
    if (total !== -1) { console.log('FAIL contradiction', { L, clue, cells: [...cells], total }); failures++; }
    continue;
  }
  if (total !== expected.length) {
    console.log('FAIL total', { L, clue, cells: [...cells], total, expected: expected.length });
    failures++;
    continue;
  }
  // Forced cells.
  for (let c = 0; c < L; c++) {
    const allFilled = expected.every((a) => a[c] === 1);
    const allEmpty = expected.every((a) => a[c] === 0);
    const want = allFilled ? FILLED : allEmpty ? EMPTY : UNKNOWN;
    if (cells[c] !== UNKNOWN) {
      if (S.out[c] !== cells[c]) { console.log('FAIL known cell', { L, clue, cells: [...cells], c }); failures++; }
    } else if (S.out[c] !== want) {
      console.log('FAIL forced', { L, clue, cells: [...cells], c, got: S.out[c], want });
      failures++;
    }
    // fill/empty counts.
    const nf = expected.filter((a) => a[c] === 1).length;
    const ne = expected.length - nf;
    if (S.fill[c] !== nf || S.empty[c] !== ne) {
      console.log('FAIL counts', { L, clue, cells: [...cells], c, fill: S.fill[c], nf, empty: S.empty[c], ne });
      failures++;
    }
  }
  // Possible starts per block.
  for (let j = 0; j < clue.length; j++) {
    const len = clue[j];
    const wantStarts = new Set();
    for (const a of expected) {
      let bi = -1;
      let i = 0;
      while (i < L) {
        if (a[i]) {
          let e = i;
          while (e < L && a[e]) e++;
          bi++;
          if (bi === j) wantStarts.add(i);
          i = e;
        } else i++;
      }
    }
    const got = new Set();
    for (let i = 0; i < S.startCnt[j]; i++) got.add(S.startList[j * (L + 1) + i]);
    if (got.size !== wantStarts.size || [...got].some((s) => !wantStarts.has(s))) {
      console.log('FAIL starts', { L, clue, cells: [...cells], j, got: [...got], want: [...wantStarts] });
      failures++;
    }
  }
  // Enumeration agreement.
  const placements = enumPlacements(cells, clue, 100000);
  if (!placements || placements.length !== expected.length) {
    console.log('FAIL enum count', { L, clue, cells: [...cells], got: placements?.length, want: expected.length });
    failures++;
  } else {
    const key = (a) => [...a].join('');
    const wantSet = new Set(expected.map(key));
    for (const p of placements) {
      if (!wantSet.has(key(p))) { console.log('FAIL enum member', { L, clue, cells: [...cells] }); failures++; break; }
    }
  }
  if (failures > 5) break;
}

console.log(`line_test: ${checked} lines checked, ${failures} failures`);
process.exit(failures === 0 ? 0 : 1);
