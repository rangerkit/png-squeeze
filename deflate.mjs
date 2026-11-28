// deflateOptimal: a zopfli-style optimal-parse DEFLATE compressor (RFC 1951) with a zlib
// wrapper, written for this entry. Node's zlib at level 9 leaves several percent on the table:
// it commits to matches greedily (with lazy evaluation) under a fixed cost model. Here we
//   1. take a first lazy parse to learn the data's symbol statistics,
//   2. run a shortest-path (dynamic programming) parse under smoothed statistical bit costs,
//      where a token's price is its Huffman code length plus its extra bits,
//   3. recount the chosen parse's statistics and repeat the optimal parse (once more for
//      large streams, twice for small ones), so the cost model matches the parse it makes,
//   4. emit the tokens as DEFLATE blocks (dynamic or fixed Huffman per block, whichever is
//      smaller, with block splits tried at a few fixed strides), keeping the smallest result.
// The search effort depends only on the input bytes, never on the clock, so runs are
// deterministic. Returns a Uint8Array holding a complete zlib stream, or null when the input
// is too small to bother (the caller then keeps its zlib stream).

// ------------------------------------------------------------------ RFC 1951 code tables
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

// length (3..258) -> symbol index 0..28 and extra bits
const LEN_SYM = new Int16Array(259);
const LEN_EXT = new Int16Array(259);
for (let s = 0; s < 29; s++) {
  const hi = s === 28 ? 258 : LEN_BASE[s] + (1 << LEN_EXTRA[s]) - 1;
  for (let l = LEN_BASE[s]; l <= hi && l <= 258; l++) { LEN_SYM[l] = s; LEN_EXT[l] = LEN_EXTRA[s]; }
}
// distance (1..32768) -> symbol index 0..29 and extra bits
const DIST_SYM = new Int16Array(32769);
const DIST_EXT = new Int16Array(32769);
for (let s = 0; s < 30; s++) {
  const hi = DIST_BASE[s] + (1 << DIST_EXTRA[s]) - 1;
  for (let d = DIST_BASE[s]; d <= hi && d <= 32768; d++) { DIST_SYM[d] = s; DIST_EXT[d] = DIST_EXTRA[s]; }
}

// Lengths worth trying in the optimal parse for a match of a given maximum length: every
// length up to 10, then the starts of the length-code bands (where the extra-bit price steps),
// plus the maximum itself. A longer match at the same distance is never worse than a shorter
// one inside the same band, so the optimum is always at one of these lengths.
const TRY_LENGTHS = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];

// ------------------------------------------------------------------ length-limited Huffman
/** Huffman code lengths (max `maxBits`) for `counts` via package-merge. Zero counts stay 0. */
function huffmanLengths(counts, maxBits) {
  const n = counts.length;
  const lengths = new Int32Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (counts[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) { lengths[used[0]] = 1; return lengths; }
  // Two-queue Huffman: repeatedly merge the two lightest nodes, tracking leaf depths.
  const leafQueue = used.map((i) => ({ w: counts[i], sym: i })).sort((a, b) => a.w - b.w || a.sym - b.sym);
  const innerQueue = [];
  const parent = new Map();
  let leafIdx = 0;
  const takeMin = () => {
    const a = leafIdx < leafQueue.length ? leafQueue[leafIdx] : null;
    const b = innerQueue.length ? innerQueue[0] : null;
    if (a && (!b || a.w <= b.w)) { leafIdx++; return a; }
    return innerQueue.shift();
  };
  for (let k = 0; k < leafQueue.length - 1; k++) {
    const x = takeMin(), y = takeMin();
    const node = { w: x.w + y.w, sym: -1 };
    parent.set(x, node); parent.set(y, node);
    innerQueue.push(node);
  }
  const depth = new Int32Array(n);
  for (const leaf of leafQueue) {
    let d = 0, cur = leaf;
    while (parent.has(cur)) { cur = parent.get(cur); d++; }
    depth[leaf.sym] = d;
  }
  // Clamp to maxBits with zlib's overflow repair (gen_bitlen): each repair step preserves
  // the Kraft sum exactly, so the result is still a complete code, then lengths are handed
  // back out longest-first to the least frequent symbols.
  const blCount = new Int32Array(maxBits + 1);
  let overflow = 0;
  for (const i of used) {
    if (depth[i] > maxBits) { depth[i] = maxBits; overflow++; }
    blCount[depth[i]]++;
  }
  while (overflow > 0) {
    let bits = maxBits - 1;
    while (bits > 0 && blCount[bits] === 0) bits--;
    if (bits === 0) break; // cannot happen for a valid Huffman tree
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    overflow -= 2;
  }
  const avail = [];
  for (let b = 1; b <= maxBits; b++) for (let k = 0; k < blCount[b]; k++) avail.push(b);
  const byCountAsc = used.slice().sort((a, b) => counts[a] - counts[b] || a - b);
  for (let i = 0; i < byCountAsc.length; i++) lengths[byCountAsc[i]] = avail[avail.length - 1 - i];
  return lengths;
}

/** Canonical codes from lengths: returns {codes, lengths} with codes as bit-reversed-ready ints. */
function canonicalCodes(lengths) {
  const maxBits = Math.max(...lengths, 0);
  const blCount = new Int32Array(maxBits + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  return codes;
}

function reverseBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>= 1; }
  return r;
}

// ------------------------------------------------------------------ bit writer (or counter)
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; this.count = 0; }
  bits(value, len) {
    this.count += len;
    if (len === 0) return;
    this.acc |= value << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>= 8;
      this.nbits -= 8;
    }
  }
  finish() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
    return Uint8Array.from(this.bytes);
  }
}

// ------------------------------------------------------------------ LZ77 match finding
const HBITS = 16;
const HSIZE = 1 << HBITS;

class Matcher {
  constructor(data, maxChain = 128) {
    this.data = data;
    this.maxChain = maxChain;
    this.head = new Int32Array(HSIZE).fill(-1);
    this.prev = new Int32Array(data.length).fill(-1);
    this.inserted = 0;
  }
  /** Insert positions [this.inserted, upto) into the hash chains. */
  insertTo(upto) {
    const { data, head, prev } = this;
    const lim = Math.min(upto, data.length - 2);
    for (let i = this.inserted; i < lim; i++) {
      const h = ((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2]) * 2654435761 >>> (32 - HBITS);
      prev[i] = head[h];
      head[h] = i;
    }
    if (upto > this.inserted) this.inserted = Math.max(this.inserted, Math.min(upto, data.length));
  }
  /**
   * Candidate matches at position i: fills `out` ([dist, maxlen] pairs, at most 8) and returns
   * how many. Prefers longer matches, then shorter distances; all shorter lengths of a kept
   * match are implicitly available (a prefix of a match is a match at the same distance).
   */
  candidates(i, out) {
    const { data, head, prev } = this;
    const n = data.length;
    const maxLen = Math.min(258, n - i);
    if (maxLen < 3) return 0;
    const h = ((data[i] << 16) ^ (data[i + 1] << 8) ^ data[i + 2]) * 2654435761 >>> (32 - HBITS);
    let j = head[h];
    let best = 2;
    let count = 0;
    let examined = 0;
    while (j !== -1 && examined < this.maxChain) {
      examined++;
      const dist = i - j;
      if (dist <= 0 || dist > 32768) break;
      // Quick reject: a candidate only matters if it beats `best`, which needs byte best to match.
      if (best < maxLen && data[j + best] === data[i + best]) {
        let l = 0;
        while (l < maxLen && data[j + l] === data[i + l]) l++;
        if (l > best) {
          best = l;
          if (count < 8) { out[count * 2] = dist; out[count * 2 + 1] = l; count++; }
          else {
            // Full: replace the weakest kept candidate when this one is strictly longer.
            let weak = 0;
            for (let k = 1; k < count; k++) if (out[k * 2 + 1] < out[weak * 2 + 1]) weak = k;
            if (l > out[weak * 2 + 1]) { out[weak * 2] = dist; out[weak * 2 + 1] = l; }
          }
          if (best >= maxLen) break;
          if (best >= 128 && examined >= 24) break;
          if (best >= 32 && examined >= 32) break;
        }
      }
      j = prev[j];
    }
    return count;
  }
}

/** Length of the longest match at i (greedy helper for the seed parse), and its distance. */
function longestMatch(matcher, i) {
  const out = new Int32Array(16);
  const c = matcher.candidates(i, out);
  let bestLen = 0, bestDist = 0;
  for (let k = 0; k < c; k++) {
    if (out[k * 2 + 1] > bestLen) { bestLen = out[k * 2 + 1]; bestDist = out[k * 2]; }
  }
  return [bestLen, bestDist];
}

// ------------------------------------------------------------------ parses
// Tokens: parallel arrays; kind 0 = literal (a = byte), kind 1 = match (a = length, b = dist).
// Narrow element types on purpose: a whole set runs in a 512 MB sandbox, and these arrays
// are sized by the input, so a 3.7 MB stream's parse state stays near 100 MB, not 200.
function newTokens(n) {
  return { kind: new Uint8Array(n + 1), a: new Uint16Array(n + 1), b: new Uint16Array(n + 1), pos: new Int32Array(n + 1), count: 0 };
}

/** A simple lazy parse used to seed the cost model. */
function seedParse(data, matcher) {
  const toks = newTokens(data.length);
  const n = data.length;
  let i = 0;
  while (i < n) {
    matcher.insertTo(i);
    let [len, dist] = i + 2 < n ? longestMatch(matcher, i) : [0, 0];
    if (len >= 3 && i + 1 < n) {
      // Lazy: if the next position starts a clearly longer match, emit a literal instead.
      matcher.insertTo(i + 1);
      const [len2] = i + 3 < n ? longestMatch(matcher, i + 1) : [0, 0];
      if (len2 > len + 1) len = 0;
    }
    if (len >= 3) {
      toks.kind[toks.count] = 1; toks.a[toks.count] = len; toks.b[toks.count] = dist; toks.pos[toks.count] = i; toks.count++;
      i += len;
    } else {
      toks.kind[toks.count] = 0; toks.a[toks.count] = data[i]; toks.pos[toks.count] = i; toks.count++;
      i += 1;
    }
  }
  return toks;
}

/** Symbol statistics of a token list: [litCounts(286), distCounts(30)]. */
function statsOf(toks) {
  const lit = new Float64Array(286);
  const dist = new Float64Array(30);
  for (let t = 0; t < toks.count; t++) {
    if (toks.kind[t] === 0) lit[toks.a[t]]++;
    else {
      lit[257 + LEN_SYM[toks.a[t]]]++;
      dist[DIST_SYM[toks.b[t]]]++;
    }
  }
  lit[256]++; // end of block
  return [lit, dist];
}

/** Smoothed statistical bit costs from symbol counts: [litCost(286), lenCost(259), distCost(32769)]. */
function costsOf(litCounts, distCounts) {
  let litTotal = 0, distTotal = 0;
  for (const c of litCounts) litTotal += c;
  for (const c of distCounts) distTotal += c;
  const litCost = new Float64Array(286);
  for (let s = 0; s < 286; s++) litCost[s] = -Math.log2((litCounts[s] + 1) / (litTotal + 286));
  const lenCost = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenCost[l] = litCost[257 + LEN_SYM[l]] + LEN_EXT[l];
  const distCost = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distCost[d] = -Math.log2((distCounts[DIST_SYM[d]] + 1) / (distTotal + 30)) + DIST_EXT[d];
  return [litCost, lenCost, distCost];
}

/**
 * The optimal (shortest-path) parse of `data` under the given costs. cost[i] is the cheapest
 * price in bits of encoding data[..i); from each reached position we relax a literal and every
 * candidate match at the band-boundary lengths. Backpointers give the token list.
 */
function optimalParse(data, matcher, litCost, lenCost, distCost) {
  const n = data.length;
  const cost = new Float32Array(n + 1).fill(Infinity);
  const backPos = new Int32Array(n + 1);
  const backLen = new Uint16Array(n + 1);
  const backDist = new Uint16Array(n + 1);
  cost[0] = 0;
  const cand = new Int32Array(16);
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    matcher.insertTo(i);
    // Literal.
    const lc = ci + litCost[data[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; backPos[i + 1] = i; backLen[i + 1] = 0; backDist[i + 1] = 0; }
    // Matches.
    if (i + 2 < n) {
      const c = matcher.candidates(i, cand);
      for (let k = 0; k < c; k++) {
        const dist = cand[k * 2];
        const maxL = cand[k * 2 + 1];
        const dc = ci + distCost[dist];
        for (let li = 0; li < TRY_LENGTHS.length; li++) {
          const l = TRY_LENGTHS[li];
          if (l > maxL) break;
          const nc = dc + lenCost[l];
          if (nc < cost[i + l]) { cost[i + l] = nc; backPos[i + l] = i; backLen[i + l] = l; backDist[i + l] = dist; }
        }
        // The maximum length itself as well (a duplicate relax is harmless).
        const ncMax = dc + lenCost[maxL];
        if (ncMax < cost[i + maxL]) { cost[i + maxL] = ncMax; backPos[i + maxL] = i; backLen[i + maxL] = maxL; backDist[i + maxL] = dist; }
      }
    }
  }
  // Walk back from n (twice: count, then fill), so the token list needs no scratch array
  // whose size grows with the token count — that spike matters under the 512 MB sandbox.
  const toks = newTokens(n);
  let count = 0;
  for (let at = n; at > 0; at = backPos[at]) count++;
  toks.count = count;
  let at = n;
  for (let t = count - 1; t >= 0; t--) {
    const p = backPos[at];
    const len = backLen[at];
    if (len === 0) { toks.kind[t] = 0; toks.a[t] = data[p]; }
    else { toks.kind[t] = 1; toks.a[t] = len; toks.b[t] = backDist[at]; }
    toks.pos[t] = p;
    at = p;
  }
  return toks;
}

// ------------------------------------------------------------------ block encoding
const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

/** Fixed-Huffman code lengths (RFC 1951 3.2.6). */
function fixedLengths() {
  const lit = new Int32Array(288);
  for (let i = 0; i < 288; i++) lit[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  const dist = new Int32Array(30).fill(5);
  return [lit, dist];
}

/**
 * Dynamic-Huffman tables for one block's tokens: code lengths for lit/len and dist alphabets,
 * with the degenerate cases padded so every decoder accepts them (a literal alphabet with a
 * single used symbol gains a dummy; a distance alphabet with fewer than two used symbols is
 * written as two 1-bit codes, the second possibly unused).
 */
function dynamicLengths(toks, from, to) {
  const [litCounts, distCounts] = statsOfRange(toks, from, to);
  const lit = huffmanLengths(litCounts, 15);
  let dist = huffmanLengths(distCounts, 15);
  // Literal alphabet: guarantee at least two used symbols.
  let usedLit = 0, lastLit = -1;
  for (let i = 0; i < 286; i++) if (lit[i] > 0) { usedLit++; lastLit = i; }
  if (usedLit === 1) { lit[lastLit] = 1; lit[lastLit === 0 ? 1 : 0] = 1; }
  // Distance alphabet: guarantee a complete-or-single code decoders accept.
  let usedDist = 0, lastDist = -1;
  for (let i = 0; i < 30; i++) if (dist[i] > 0) { usedDist++; lastDist = i; }
  if (usedDist === 0) { dist = new Int32Array(30); dist[0] = 1; dist[1] = 1; }
  else if (usedDist === 1) { const keep = dist[lastDist]; dist = new Int32Array(30); dist[lastDist] = 1; dist[lastDist === 0 ? 1 : 0] = 1; void keep; }
  return [lit, dist];
}

function statsOfRange(toks, from, to) {
  const lit = new Float64Array(286);
  const dist = new Float64Array(30);
  for (let t = from; t < to; t++) {
    if (toks.kind[t] === 0) lit[toks.a[t]]++;
    else { lit[257 + LEN_SYM[toks.a[t]]]++; dist[DIST_SYM[toks.b[t]]]++; }
  }
  lit[256]++;
  return [lit, dist];
}

/** Run-length encode a code-length sequence into [symbol, extraValue, extraBits] triples. */
function rleLengths(seq) {
  const out = [];
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); out.push([18, take - 11, 7]); r -= take; }
      while (r >= 3) { const take = Math.min(r, 10); out.push([17, take - 3, 3]); r -= take; }
      while (r > 0) { out.push([0, 0, 0]); r--; }
    } else {
      out.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); out.push([16, take - 3, 2]); r -= take; }
      while (r > 0) { out.push([v, 0, 0]); r--; }
    }
    i += run;
  }
  return out;
}

/** Exact bit count of a block written with the given tables (dynamic header included). */
function blockBits(toks, from, to, litLen, distLen, dynamic) {
  let bits = 3;
  let rle = null;
  if (dynamic) {
    let hlit = 286;
    while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    const seq = [...litLen.slice(0, hlit), ...distLen.slice(0, hdist)];
    rle = rleLengths(seq);
    const clCounts = new Float64Array(19);
    for (const [s] of rle) clCounts[s]++;
    const clLen = huffmanLengths(clCounts, 7);
    let usedCl = 0;
    for (const l of clLen) if (l > 0) usedCl++;
    if (usedCl === 1) { /* a single code-length symbol: pad like the distance case */ }
    let hclen = 19;
    while (hclen > 4 && clLen[CLEN_ORDER[hclen - 1]] === 0) hclen--;
    bits += 5 + 5 + 4 + hclen * 3;
    for (const [s, , eb] of rle) bits += clLen[s] + eb;
  }
  for (let t = from; t < to; t++) {
    if (toks.kind[t] === 0) bits += litLen[toks.a[t]];
    else {
      bits += litLen[257 + LEN_SYM[toks.a[t]]] + LEN_EXT[toks.a[t]];
      bits += distLen[DIST_SYM[toks.b[t]]] + DIST_EXT[toks.b[t]];
    }
  }
  bits += litLen[256];
  return bits;
}

/** Write one block (BFINAL per `last`) with the given tables into bw. */
function writeBlock(bw, toks, from, to, litLen, distLen, dynamic, last) {
  bw.bits(last ? 1 : 0, 1);
  bw.bits(dynamic ? 2 : 1, 2);
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  if (dynamic) {
    let hlit = 286;
    while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
    let hdist = 30;
    while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
    bw.bits(hlit - 257, 5);
    bw.bits(hdist - 1, 5);
    const seq = [...litLen.slice(0, hlit), ...distLen.slice(0, hdist)];
    const rle = rleLengths(seq);
    const clCounts = new Float64Array(19);
    for (const [s] of rle) clCounts[s]++;
    const clLen = huffmanLengths(clCounts, 7);
    // Guarantee the code-length alphabet is decodable: at least two used symbols.
    let usedCl = 0, lastCl = -1;
    for (let i = 0; i < 19; i++) if (clLen[i] > 0) { usedCl++; lastCl = i; }
    if (usedCl === 1) { clLen[lastCl] = 1; clLen[lastCl === 0 ? 1 : 0] = 1; }
    const clCodes = canonicalCodes(clLen);
    let hclen = 19;
    while (hclen > 4 && clLen[CLEN_ORDER[hclen - 1]] === 0) hclen--;
    bw.bits(hclen - 4, 4);
    for (let i = 0; i < hclen; i++) bw.bits(clLen[CLEN_ORDER[i]], 3);
    for (const [s, ev, eb] of rle) {
      bw.bits(reverseBits(clCodes[s], clLen[s]), clLen[s]);
      if (eb > 0) bw.bits(ev, eb);
    }
  }
  for (let t = from; t < to; t++) {
    if (toks.kind[t] === 0) {
      bw.bits(reverseBits(litCodes[toks.a[t]], litLen[toks.a[t]]), litLen[toks.a[t]]);
    } else {
      const len = toks.a[t], dist = toks.b[t];
      const ls = 257 + LEN_SYM[len];
      bw.bits(reverseBits(litCodes[ls], litLen[ls]), litLen[ls]);
      if (LEN_EXT[len] > 0) bw.bits(len - LEN_BASE[LEN_SYM[len]], LEN_EXT[len]);
      const ds = DIST_SYM[dist];
      bw.bits(reverseBits(distCodes[ds], distLen[ds]), distLen[ds]);
      if (DIST_EXT[dist] > 0) bw.bits(dist - DIST_BASE[ds], DIST_EXT[dist]);
    }
  }
  bw.bits(reverseBits(litCodes[256], litLen[256]), litLen[256]);
}

/** Encode all tokens, trying a few block layouts; returns the deflate stream bytes. */
function encodeTokens(toks, dataLen) {
  const layouts = [[Infinity]]; // single block
  for (const stride of [1 << 18, 1 << 16]) {
    const cuts = [];
    for (let p = stride; p < dataLen; p += stride) cuts.push(p);
    if (cuts.length) layouts.push(cuts);
  }
  let best = null;
  for (const cuts of layouts) {
    // Block token ranges: tokens whose start position falls in each byte range.
    const bounds = [0];
    let ti = 0;
    for (const cut of cuts) {
      while (ti < toks.count && toks.pos[ti] < cut) ti++;
      bounds.push(ti);
    }
    bounds.push(toks.count);
    let totalBits = 0;
    const plan = [];
    for (let b = 0; b + 1 < bounds.length; b++) {
      const from = bounds[b], to = bounds[b + 1];
      if (to === from) continue;
      const [dlit, ddist] = dynamicLengths(toks, from, to);
      const [flit, fdist] = fixedLengths();
      const dBits = blockBits(toks, from, to, dlit, ddist, true);
      const fBits = blockBits(toks, from, to, flit, fdist, false);
      if (dBits <= fBits) { plan.push([from, to, dlit, ddist, true]); totalBits += dBits; }
      else { plan.push([from, to, flit, fdist, false]); totalBits += fBits; }
    }
    if (best === null || totalBits < best.totalBits) best = { plan, totalBits };
  }
  const bw = new BitWriter();
  best.plan.forEach(([from, to, lit, dist, dyn], idx) => {
    writeBlock(bw, toks, from, to, lit, dist, dyn, idx === best.plan.length - 1);
  });
  return bw.finish();
}

// ------------------------------------------------------------------ zlib wrapper + entry
function adler32(data) {
  let a = 1, b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

export function deflateOptimal(data) {
  if (data.length < 64) return null;
  // Effort is a function of the input size only (never the clock): big streams get a shorter
  // chain and a single optimal parse, small ones a longer chain and two, so the whole set of
  // eight stays well inside its wall on any of the contest's instance sizes.
  const big = data.length > 2_000_000;
  const chain = big ? 64 : 128;
  const iterations = big ? 1 : 2;
  let toks = seedParse(data, new Matcher(data, chain));
  for (let iter = 0; iter < iterations; iter++) {
    const [litCounts, distCounts] = statsOf(toks);
    const [litCost, lenCost, distCost] = costsOf(litCounts, distCounts);
    toks = optimalParse(data, new Matcher(data, chain), litCost, lenCost, distCost);
  }
  const deflate = encodeTokens(toks, data.length);
  const out = new Uint8Array(deflate.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  out.set(deflate, 2);
  const ad = adler32(data);
  out[deflate.length + 2] = (ad >>> 24) & 255;
  out[deflate.length + 3] = (ad >>> 16) & 255;
  out[deflate.length + 4] = (ad >>> 8) & 255;
  out[deflate.length + 5] = ad & 255;
  return out;
}
