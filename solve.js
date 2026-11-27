// solve.js — a fast, exact drop-in for makefun-diff 1.0.0.
//
// What it does: run(input) returns make.fun's own patch of { old, new }, two
// texts, as one JSON string — byte-identical to makefun-diff 1.0.0 on every input.
//
// How it is fast: the reference (vendor/makefun-diff/index.js in the kit) is exact
// but slow because it builds a linked list of edit components for every path it
// explores — millions of small objects per case — and copies every line into its
// own string. This module runs the reference's search exactly — same diagonals,
// same furthest-reaching rule, same deletion-preferred tie-break, same "no move
// past either text's end" rule — but the inner loop runs in WebAssembly:
//
//   * Lines are never copied. Each text is scanned once for '\n' offsets, and a
//     line is a (start, end) range into the original string. The middle slice the
//     search runs on is a pair of index ranges, not a copied array.
//   * Each line gets two independent 32-bit hashes (FNV-1a with two seeds) over
//     its code units. Two lines are compared by hash first and, on a match,
//     verified code unit by code unit, so equality is exact — a hash collision
//     can never lie its way into an answer.
//   * The forward search runs in WASM (an embedded 751-byte module, branchless
//     choice, inlined snake, -1 sentinels so the loop has no boundary logic, and
//     termination checked once per depth because only diagonal k == N-M can
//     finish). It writes the V table flat into its own linear memory; the
//     backtrack then walks that table with the same tie-break the forward
//     search used, and every kept line is verified code unit by code unit
//     against the raw texts — if a hash collision ever moved the search, the
//     verification fails and the exact pure-JS search (same layout, exact line
//     equality) is run instead, so the answer is always exact.
//   * The patch is assembled from the runs with the reference's hunk and context
//     rules, writing each covered line straight out of the raw texts.
//
// No state is kept between calls: every run(input) is answered alone, nothing is
// cached from one case to the next (the compiled WASM module and its instance
// are code and scratch memory, not case data; every search re-copies the hash
// arrays and rewrites the V table from row 0).

const UNDEF = -1;
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

// The forward Myers search, compiled to WebAssembly (751 bytes). Base64 of the
// module; it exports `mem` (linear memory) and `search(aA, aB, bA, bB, N, M,
// vBase, out)` which runs the greedy search on the two hash arrays and writes
// dStar/kStar to `out` plus the flat V table at `vBase`. See the build notes
// for the WAT source and the layout (row d = [-1][d+1 values][-1]).
const WASM_B64 = 'AGFzbQEAAAABEgJgAX8Bf2AIf39/f39/f38BfwMDAgABBQQBAIAIBxACA21lbQIABnNlYXJjaAABCrMFAjEBAX8/AEGAgARsIQEgACABSwRAIAAgAWtB//8DakGAgARuQABBf0YEQEF/DwsLQQAL/gQBFX8gBkF/NgIAIAZBCGpBfzYCAEEAIRlBACEaA0AgGSAESSAaIAVJcQRAIAAgGUECdGooAgAgAiAaQQJ0aigCAEYEQCABIBlBAnRqKAIAIAMgGkECdGooAgBGBEAgGUEBaiEZIBpBAWohGgwDCwsLCyAGQQRqIBk2AgAgGSAERiAaIAVGcQRAIAdBADYCACAHQQRqQQA2AgBBAA8LQQMhCkEBIQggBCAFayEJAkADQCAGIAogCEEDampBAnRqIRwgHBAAQX9GBEBBfw8LIAYgCkECdGohCyALQQRqIQ0gCyAIQQJqQQJ0a0EEaiEMIAtBfzYCACALIAhBAmpBAnRqQX82AgBBfyEbIAggCWpBAXFBAEYEQCAIIAlqQQF1IRsgG0EASCAbIAhKcgRAQX8hGwsLIAxBBGshECAMIREgDSESQQAhDgNAIA5BAXQgCGshDyAQKAIAIRMgESgCACEUIBNBf0cgEyAESXEhFSAUIA9rIRogFEF/RyAaIAVNcSEWIBNBAWpBfyAVGyEXIBRBfyAWGyEYIBcgGCAXIBhOGyEZIBlBf0cEQCAZIA9rIRoDQCAZIARJIBogBUlxBEAgACAZQQJ0aigCACACIBpBAnRqKAIARgRAIAEgGUECdGooAgAgAyAaQQJ0aigCAEYEQCAZQQFqIRkgGkEBaiEaDAMLCwsLCyASIBk2AgAgEEEEaiEQIBFBBGohESASQQRqIRIgDkEBaiEOIA4gCE0NAAsgG0F/RwRAIA0gG0ECdGooAgAgBEYEQCAHIAg2AgAgB0EEaiAJNgIAQQAPCwsgCiAIQQNqaiEKIAhBAWohCCAIIAQgBWpNDQALC0F/Cw==';

/** The compiled WASM module, or null when WebAssembly is unavailable. Compiled once (code, not case data); every case gets a fresh instance. */
let wasmModule = null;
let wasmUnavailable = false;
function getWasmModule() {
  if (wasmModule !== null) return wasmModule;
  if (wasmUnavailable) return null;
  try {
    const bytes = Uint8Array.from(atob(WASM_B64), (c) => c.charCodeAt(0));
    wasmModule = new WebAssembly.Module(bytes);
  } catch {
    wasmUnavailable = true;
  }
  return wasmModule;
}

/**
 * One WASM instance, reused across cases (its memory is scratch, not case
 * data: every search re-copies the hash arrays and rewrites the V table from
 * row 0, so no case's answer can depend on a previous case). Reusing it keeps
 * the search's compiled code warm and avoids re-allocating its memory per case.
 */
let wasmInstance = null;
function getWasmInstance() {
  if (wasmInstance !== null) return wasmInstance;
  const mod = getWasmModule();
  if (mod === null) return null;
  try {
    wasmInstance = new WebAssembly.Instance(mod, {});
  } catch {
    wasmUnavailable = true;
    return null;
  }
  return wasmInstance;
}

/**
 * A text's line table: starts[i] is where line i begins, starts[n] is the text
 * length, so line i is text[starts[i]..starts[i+1]). Two hash arrays per line
 * (independent FNV-1a seeds) make a line comparison a pair of integer compares.
 */
function lineTable(text) {
  const starts = [0];
  let pos = 0;
  for (;;) {
    const nl = text.indexOf('\n', pos);
    if (nl === -1) break;
    starts.push(nl + 1);
    pos = nl + 1;
  }
  if (pos < text.length) starts.push(text.length);
  const n = starts.length - 1;
  const startArr = new Int32Array(starts);
  const hashA = new Int32Array(n);
  const hashB = new Int32Array(n);
  // Both independent FNV-1a hashes in a single pass over each line's code units.
  for (let i = 0; i < n; i++) {
    let ha = 2166136261;
    let hb = 0x811c9dc5 ^ 0x9e3779b9;
    for (let t = startArr[i], e = startArr[i + 1]; t < e; t++) {
      const c = text.charCodeAt(t);
      ha ^= c;
      ha = Math.imul(ha, 16777619);
      hb ^= c;
      hb = Math.imul(hb, 16777619);
    }
    hashA[i] = ha;
    hashB[i] = hb;
  }
  return { text, n, starts: startArr, hashA, hashB };
}

/** make.fun's own patch of input.old into input.new. */
function diffPatch(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldT = lineTable(input.old);
  const newT = lineTable(input.new);
  const n = oldT.n;
  const m = newT.n;
  const oldText = input.old;
  const newText = input.new;
  const oStarts = oldT.starts;
  const nStarts = newT.starts;
  const oHashA = oldT.hashA;
  const oHashB = oldT.hashB;
  const nHashA = newT.hashA;
  const nHashB = newT.hashB;

  /** Exact line equality: both hashes, then the lengths, then every code unit. */
  function linesEqual(i, j) {
    if (oHashA[i] !== nHashA[j] || oHashB[i] !== nHashB[j]) return false;
    const s1 = oStarts[i];
    const s2 = nStarts[j];
    const e1 = oStarts[i + 1];
    if (e1 - s1 !== nStarts[j + 1] - s2) return false;
    for (let t = s1, u = s2; t < e1; t++, u++) {
      if (oldText.charCodeAt(t) !== newText.charCodeAt(u)) return false;
    }
    return true;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && linesEqual(prefix, prefix)) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && linesEqual(n - 1 - suffix, m - 1 - suffix)) suffix++;

  const a0 = prefix;
  const a1 = n - suffix;
  const b0 = prefix;
  const b1 = m - suffix;
  const N = a1 - a0;
  const M = b1 - b0;

  // Views of the middle slice: relative indices, no copies.
  const aS = oStarts.subarray(a0, a1 + 1);
  const bS = nStarts.subarray(b0, b1 + 1);
  const aHA = oHashA.subarray(a0, a1);
  const aHB = oHashB.subarray(a0, a1);
  const bHA = nHashA.subarray(b0, b1);
  const bHB = nHashB.subarray(b0, b1);

  /**
   * Middle-slice line equality: both hashes, then the lengths, then every code
   * unit, verified against the raw texts.
   */
  function midEqual(i, j) {
    if (aHA[i] !== bHA[j] || aHB[i] !== bHB[j]) return false;
    const s1 = aS[i];
    const s2 = bS[j];
    const e1 = aS[i + 1];
    if (e1 - s1 !== bS[j + 1] - s2) return false;
    for (let t = s1, u = s2; t < e1; t++, u++) {
      if (oldText.charCodeAt(t) !== newText.charCodeAt(u)) return false;
    }
    return true;
  }

  /**
   * The snake from (x, y): follow every run of lines equal in both as far as
   * it goes. Returns the new x (y follows as x - k on the caller's diagonal).
   */
  function snake(x, y) {
    while (x < N && y < M && midEqual(x, y)) {
      x++;
      y++;
    }
    return x;
  }

  // The V table is flat: row d is [-1][d+1 values][-1], so V[d][j] lives at
  // flat[flatOff(d) + 1 + j] and the boundary reads (j = 0 deletion source,
  // j = d insertion source) hit the -1 sentinels on their own. Coordinates
  // are lines consumed (x old, y new, k = x - y): a deletion takes x to x + 1
  // and an insertion keeps x while y grows by one.
  const flatOff = (d) => (d * (d + 1)) / 2 + 2 * d;

  /**
   * The forward search in WASM. Copies the middle slice's hash arrays into a
   * fresh instance's memory and runs the greedy search there; returns the flat
   * V table (a view of that instance's memory) plus dStar/kStar, or null when
   * WebAssembly is unavailable or the search reports failure.
   */
  function wasmSearch() {
    const inst = getWasmInstance();
    if (inst === null) return null;
    try {
      const mem = inst.exports.mem;
      const search = inst.exports.search;
      const u32 = new Uint32Array(mem.buffer);
      // u32 layout: aHA @0, aHB @N, bHA @2N, bHB @2N+M, out @2N+2M, vBase @2N+2M+4.
      u32.set(aHA, 0);
      u32.set(aHB, N);
      u32.set(bHA, 2 * N);
      u32.set(bHB, 2 * N + M);
      const out = 2 * N + 2 * M;
      const vBase = out + 4;
      const rc = search(0, N * 4, 2 * N * 4, (2 * N + M) * 4, N, M, vBase * 4, out * 4);
      if (rc !== 0) return null;
      // Fresh views: the search may have grown the memory, detaching the old one.
      const view = new Uint32Array(mem.buffer);
      const dStar = view[out];
      let kStar = view[out + 1];
      if (kStar >= 0x80000000) kStar -= 0x100000000;
      const flatV = new Int32Array(mem.buffer, vBase * 4);
      return { flatV, dStar, kStar };
    } catch {
      return null;
    }
  }

  /**
   * The forward search in pure JS — the exact fallback. Same flat layout and
   * same choice as the WASM search, but the snake uses exact line equality
   * (hashes, then every code unit), so its answer is exact by construction.
   */
  function jsSearch() {
    let cap = 1 << 20;
    let flat = new Int32Array(cap);
    const ensure = (endEntries) => {
      if (endEntries <= cap) return;
      let nc = cap;
      while (nc < endEntries) nc *= 2;
      const nf = new Int32Array(nc);
      nf.set(flat);
      flat = nf;
      cap = nc;
    };
    ensure(3);
    flat[0] = UNDEF;
    flat[2] = UNDEF;
    const x0 = snake(0, 0);
    flat[1] = x0;
    if (x0 === N && x0 === M) return { flatV: flat, dStar: 0, kStar: 0 };
    let offD = 3; // flatOff(1)
    for (let d = 1; d <= N + M; d++) {
      ensure(offD + d + 3);
      const curBase = offD;
      const prevData = curBase - d - 1; // flatOff(d-1) + 1
      flat[curBase] = UNDEF;
      flat[curBase + d + 2] = UNDEF;
      const kStar = N - M;
      let jTerm = -1;
      if (((d + kStar) & 1) === 0) {
        jTerm = (d + kStar) / 2;
        if (jTerm < 0 || jTerm > d) jTerm = -1;
      }
      for (let j = 0; j <= d; j++) {
        const k = 2 * j - d;
        const xDel = flat[prevData + j - 1];
        const xIns = flat[prevData + j];
        const canDel = xDel !== UNDEF && xDel < N;
        // xIns - k is the insertion source's y plus one, so the reference's
        // canAdd (source y < M) is (xIns - k) <= M.
        const canIns = xIns !== UNDEF && xIns - k <= M;
        const byDel = canDel ? xDel + 1 : -1;
        const byIns = canIns ? xIns : -1;
        let xx = byDel >= byIns ? byDel : byIns;
        if (xx !== -1) xx = snake(xx, xx - k);
        flat[curBase + 1 + j] = xx;
      }
      if (jTerm !== -1 && flat[curBase + 1 + jTerm] === N) {
        return { flatV: flat, dStar: d, kStar };
      }
      offD += d + 3;
    }
    throw new Error('makefun-diff: the search ended without reaching both ends');
  }

  /**
   * Walk the winning path backwards over a flat V table. At each depth the
   * predecessor is the one the forward step chose: the same furthest-into-
   * the-old-text comparison, deletion winning the tie, with the same "no move
   * past the end" guards. Returns the merged middle-slice runs.
   */
  function buildMidRuns(flatV, dStar, kStar) {
    const midRuns = [];
    let x = flatV[flatOff(dStar) + 1 + (kStar + dStar) / 2];
    let k = kStar;
    for (let d = dStar; d >= 1; d--) {
      const j = (k + d) / 2;
      const prevData = flatOff(d - 1) + 1;
      const xDel = flatV[prevData + j - 1];
      const xIns = flatV[prevData + j];
      const canDel = xDel !== UNDEF && xDel < N;
      const canIns = xIns !== UNDEF && xIns - k <= M;
      let xe;
      let kind;
      if (canDel && (!canIns || xDel + 1 >= xIns)) {
        kind = DELETE;
        xe = xDel + 1;
        x = xDel;
        k = k - 1;
      } else {
        kind = INSERT;
        xe = xIns;
        x = xIns;
        k = k + 1;
      }
      const kept = flatV[flatOff(d) + 1 + j] - xe;
      if (kept > 0) midRuns.push({ kind: KEEP, count: kept });
      midRuns.push({ kind, count: 1 });
    }
    if (x > 0) midRuns.push({ kind: KEEP, count: x });
    midRuns.reverse();
    const merged = [];
    for (const r of midRuns) {
      const last = merged[merged.length - 1];
      if (last !== undefined && last.kind === r.kind) last.count += r.count;
      else merged.push({ kind: r.kind, count: r.count });
    }
    return merged;
  }

  /**
   * Verify every kept line of the middle-slice runs against the raw texts,
   * code unit by code unit. The WASM search trusts the 64-bit line hashes;
   * this catches the (negligible) case where a collision moved the search.
   */
  function verifyMidRuns(midRuns) {
    let o = a0;
    let p = b0;
    for (const r of midRuns) {
      if (r.kind === KEEP) {
        for (let i = 0; i < r.count; i++) {
          if (!linesEqual(o + i, p + i)) return false;
        }
        o += r.count;
        p += r.count;
      } else if (r.kind === DELETE) {
        o += r.count;
      } else {
        p += r.count;
      }
    }
    return o === a1 && p === b1;
  }

  // Prefer the WASM search; fall back to the exact JS search when WASM is
  // unavailable, when it reports failure, or when verification finds a kept
  // line that is not truly equal.
  let merged = null;
  const w = wasmSearch();
  if (w !== null) {
    const cand = buildMidRuns(w.flatV, w.dStar, w.kStar);
    if (verifyMidRuns(cand)) merged = cand;
  }
  if (merged === null) {
    const j = jsSearch();
    merged = buildMidRuns(j.flatV, j.dStar, j.kStar);
  }

  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  runs.push(...merged);
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 6 kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 6) h.push(c);
    else hunks.push([c]);
  }

  const oldBare = n > 0 && oldText[oldText.length - 1] !== '\n';
  const newBare = m > 0 && newText[newText.length - 1] !== '\n';
  /** A covered line as the patch writes it, with '%' after a line that ends its text with no newline. */
  function written(op, text, starts, idx, bare) {
    const line = text.slice(starts[idx], starts[idx + 1]);
    return bare ? `${op}${line}\n%\n` : `${op}${line}`;
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - 3);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(3, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', oldText, oStarts, at, oldBare && at === n - 1));
      for (let i = 0; i < c.dels; i++) out.push(written('-', oldText, oStarts, c.o + i, oldBare && c.o + i === n - 1));
      for (let i = 0; i < c.ins; i++) out.push(written('+', newText, nStarts, c.p + i, newBare && c.p + i === m - 1));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', oldText, oStarts, at, oldBare && at === n - 1));
  }
  return out.join('');
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  return diffPatch(input);
}
