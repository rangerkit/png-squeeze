// PNG Squeeze: losslessly re-encode each 1280x720 RGBA screenshot into the smallest PNG we can.
//
// How it works, per instance:
//   1. Decode the stored input PNG to raw RGBA pixels (own decoder below; the contest input is a
//      colour-type-6 stored PNG, but the decoder accepts every 8-bit non-interlaced form the
//      contest's checker accepts, so nothing about the input layout is assumed).
//   2. Analyse the pixels and build every colour form that holds them exactly: a palette form
//      (type 3) when the image has at most 256 distinct RGBA colours, grey (0) / grey+alpha (4)
//      when every pixel is grey, RGB (2) / RGBA (6) otherwise, with a tRNS key instead of an
//      alpha channel when a single fully transparent value is the only transparency.
//   3. For each form, filter its rows several ways (fixed filters and a per-row minimum
//      signed sum choice), screen the streams with zlib at level 6, then brute-force the
//      winning form's filters: each row's filter is the one whose real deflate, in context,
//      is smallest.
//   4. Run our own optimal-parse deflate (deflate.mjs) over the brute stream and the best
//      screened stream; it usually beats zlib by several percent. Keep whichever of all
//      the streams tried — brute, screened, optimal parses, zlib level 9 — is smallest.
//   5. Write the PNG with only the chunks the checker accepts: IHDR, PLTE, tRNS, IDAT, IEND.
//
// Everything is deterministic: the work a search does depends only on the pixels, never on the
// clock, so two runs write byte-identical outputs. The whole set is budgeted by construction:
// the expensive searches run on the smallest forms first and each stage is linear in the data.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { deflateOptimal } from './deflate.mjs';

// --------------------------------------------------------------------------- CRC32 + PNG writing
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
export function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(data.length + 12);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function ihdr(width, height, colourType) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d; // compression, filter, interlace all 0
}

function pngOf(width, height, form, idat) {
  const parts = [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), chunk('IHDR', ihdr(width, height, form.colourType))];
  if (form.plte) parts.push(chunk('PLTE', form.plte));
  if (form.trns) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// --------------------------------------------------------------------------- PNG decoding
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decode an 8-bit non-interlaced PNG (any colour type the checker accepts) to RGBA bytes. */
export function decodePng(buf) {
  if (buf.length < 8 || buf[0] !== 137 || buf[1] !== 80) throw new Error('not a PNG');
  let pos = 8;
  let width = 0, height = 0, colourType = 6, plte = null, trns = null;
  const idat = [];
  while (pos + 8 <= buf.length) {
    const len = new DataView(buf.buffer, buf.byteOffset + pos).getUint32(0);
    const type = String.fromCharCode(buf[pos + 4], buf[pos + 5], buf[pos + 6], buf[pos + 7]);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      const dv = new DataView(buf.buffer, buf.byteOffset + pos + 8);
      width = dv.getUint32(0); height = dv.getUint32(4);
      if (data[8] !== 8) throw new Error('bit depth not 8');
      colourType = data[9];
      if (data[12] !== 0) throw new Error('interlaced');
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const ch = CHANNELS[colourType];
  const raw = inflateSync(Buffer.concat(idat.map((d) => Buffer.from(d))));
  const stride = width * ch;
  const px = new Uint8Array(stride * height);
  let rp = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[rp++];
    const rowAt = y * stride;
    const upAt = rowAt - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[rp++];
      const left = x >= ch ? px[rowAt + x - ch] : 0;
      const up = y > 0 ? px[upAt + x] : 0;
      const upLeft = y > 0 && x >= ch ? px[upAt + x - ch] : 0;
      let out;
      if (f === 0) out = v;
      else if (f === 1) out = v + left;
      else if (f === 2) out = v + up;
      else if (f === 3) out = v + ((left + up) >> 1);
      else out = v + paeth(left, up, upLeft);
      px[rowAt + x] = out & 0xff;
    }
  }
  // Expand to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) rgba.set(px);
  else if (colourType === 2) {
    let key = null;
    if (trns) key = [(trns[0] << 8) | trns[1], (trns[2] << 8) | trns[3], (trns[4] << 8) | trns[5]];
    for (let i = 0, d = 0; i < px.length; i += 3, d += 4) {
      rgba[d] = px[i]; rgba[d + 1] = px[i + 1]; rgba[d + 2] = px[i + 2];
      rgba[d + 3] = key && px[i] === key[0] && px[i + 1] === key[1] && px[i + 2] === key[2] ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns ? (trns[0] << 8) | trns[1] : -1;
    for (let i = 0, d = 0; i < px.length; i++, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = px[i];
      rgba[d + 3] = px[i] === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, d = 0; i < px.length; i += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = px[i];
      rgba[d + 3] = px[i + 1];
    }
  } else { // palette
    for (let i = 0, d = 0; i < px.length; i++, d += 4) {
      const idx = px[i];
      rgba[d] = plte[idx * 3]; rgba[d + 1] = plte[idx * 3 + 1]; rgba[d + 2] = plte[idx * 3 + 2];
      rgba[d + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { rgba, width, height };
}

// --------------------------------------------------------------------------- filtering
/** Filter one row of `cur` (previous row `prev`, may be null) with filter `type` into `out`. */
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  for (let x = 0; x < n; x++) {
    const left = x >= bpp ? cur[x - bpp] : 0;
    const up = prev ? prev[x] : 0;
    const upLeft = prev && x >= bpp ? prev[x - bpp] : 0;
    let pred;
    if (type === 1) pred = left;
    else if (type === 2) pred = up;
    else if (type === 3) pred = (left + up) >> 1;
    else pred = paeth(left, up, upLeft);
    out[x] = (cur[x] - pred) & 0xff;
  }
}

const signedAbs = (v) => (v < 128 ? v : 256 - v);

/**
 * Build the filtered streams of `samples` for several choices in one pass over the rows:
 * each choice is a fixed filter number or a per-row heuristic ('minsum', 'pairs', 'entropy').
 * Returns a Map from choice to its stream. One pass matters: filtering is the screening
 * stage's main cost, and every choice needs the same five trial rows anyway.
 */
function filteredAll(samples, width, height, bpp, choices) {
  const stride = width * bpp;
  const rowBytes = stride + 1;
  const streams = new Map();
  for (const c of choices) streams.set(c, new Uint8Array(height * rowBytes));
  const fixed = choices.filter((c) => typeof c === 'number');
  const heuristic = choices.filter((c) => typeof c !== 'number');
  const trials = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride));
  const seen = new Int32Array(65536);
  const hist = new Float64Array(256);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * rowBytes;
    for (let t = 0; t < 5; t++) filterRow(t, cur, prev, bpp, trials[t]);
    for (const c of fixed) {
      const out = streams.get(c);
      out[at] = c;
      out.set(trials[c], at + 1);
    }
    for (const c of heuristic) {
      let type = 0, best = Infinity;
      for (let t = 0; t < 5; t++) {
        const row = trials[t];
        let cost = 0;
        if (c === 'minsum') {
          for (let i = 0; i < stride; i++) cost += signedAbs(row[i]);
        } else if (c === 'pairs') {
          stamp++;
          let distinct = 0;
          for (let i = 1; i < stride; i++) {
            const pair = (row[i - 1] << 8) | row[i];
            if (seen[pair] !== stamp) { seen[pair] = stamp; distinct++; }
          }
          cost = distinct;
        } else { // 'entropy': sum of -log2 p(byte) over the row
          hist.fill(0);
          for (let i = 0; i < stride; i++) hist[row[i]]++;
          cost = 0;
          for (let i = 0; i < 256; i++) if (hist[i] > 0) cost -= hist[i] * Math.log2(hist[i] / stride);
        }
        if (cost < best) { best = cost; type = t; }
      }
      const out = streams.get(c);
      out[at] = type;
      out.set(trials[type], at + 1);
    }
  }
  return streams;
}

// --------------------------------------------------------------------------- colour forms
/** Analyse pixels: all-opaque? all-grey? the distinct colours when there are at most 256. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.entries()].map(([c, count]) => ({
    rgba: [(c >>> 24) & 255, (c >>> 16) & 255, (c >>> 8) & 255, c & 255], word: c, count,
  }));
  return { opaque, grey, colours };
}

/** The single fully transparent value usable as a tRNS key, or null. */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

/** Palette entries: transparent ones first (so tRNS stays short), then by `order`. */
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return 0; // stable sort keeps first-seen order within each alpha class
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]);
  }
  return { plte, trns, indices };
}

/** Every colour form that holds the image exactly: [{colourType, bpp, samples, plte, trns}]. */
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance', 'first']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, palette: true });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, (key >>> 16) & 255, 0, (key >>> 8) & 255, 0, key & 255);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, palette: false });
  return forms;
}

// --------------------------------------------------------------------------- squeeze one image
const FILTER_CHOICES = [0, 1, 2, 4, 'minsum'];
const PALETTE_CHOICES = [0, 'minsum'];

function squeeze(rgba, width, height) {
  let best = null; // {form, idat, bytes}
  const consider = (form, idat) => {
    const bytes = idat.length + (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
    if (best === null || bytes < best.bytes) best = { form, idat, bytes };
  };
  // Screen every form's filter choices with zlib at level 6 (cheap; the ranking it gives
  // matches level 9's closely), and remember the two smallest filtered streams overall.
  const finalists = []; // {form, data, zlen}
  const overhead = (form) => (form.plte ? 12 + form.plte.length : 0) + (form.trns ? 12 + form.trns.length : 0);
  let bestForm = null, bestFormBytes = Infinity;
  for (const form of formsOf(rgba)) {
    const streams = filteredAll(form.samples, width, height, form.bpp, form.palette ? PALETTE_CHOICES : FILTER_CHOICES);
    for (const data of streams.values()) {
      const z = deflateSync(data, { level: 6 });
      finalists.push({ form, data, zlen: z.length });
      finalists.sort((a, b) => a.zlen - b.zlen);
      if (finalists.length > 2) finalists.pop();
      if (z.length + overhead(form) < bestFormBytes) { bestFormBytes = z.length + overhead(form); bestForm = form; }
    }
  }
  // Brute-force filter the winning form. Its stream is always a finalist for the optimal
  // parse, regardless of how it screens at level 6: brute rows are chosen for a stronger
  // compressor than zlib, so the screen underrates them (on the practice set the brute
  // stream screens mid-pack yet wins the optimal parse on most images).
  let bruteFinalist = null;
  if (bestForm !== null) {
    const data = filteredBrute(bestForm.samples, width, height, bestForm.bpp);
    const z = deflateSync(data, { level: 6 });
    bruteFinalist = { form: bestForm, data, zlen: z.length };
  }
  // The best screened stream at level 9 is the fallback the optimal parse must beat.
  let screenedZ9 = Infinity;
  if (finalists.length) {
    const z = deflateSync(finalists[0].data, { level: 9 });
    screenedZ9 = z.length;
    consider(finalists[0].form, new Uint8Array(z.buffer, z.byteOffset, z.length));
  }
  // Our optimal-parse deflate over the finalist streams usually beats zlib outright. The
  // brute stream always gets a run. The best screened stream gets one too, unless the
  // brute stream's parse already beats the screened stream's level-9 size by a wide
  // margin (8%): on the practice set the screened parse never came back from that far
  // behind, and skipping it keeps the whole set comfortably inside its wall. Every part
  // of this decision depends only on the pixels, so runs stay byte-identical.
  let bruteBytes = Infinity;
  if (bruteFinalist !== null) {
    const z = deflateOptimal(bruteFinalist.data);
    if (z !== null) { bruteBytes = z.length; consider(bruteFinalist.form, z); }
  }
  if (finalists.length && bruteBytes > screenedZ9 * 0.92) {
    const z = deflateOptimal(finalists[0].data);
    if (z !== null) consider(finalists[0].form, z);
  }
  return pngOf(width, height, best.form, best.idat);
}

// --------------------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(rgba, width, height));
}

// --------------------------------------------------------------------------- brute-force filtering
/**
 * The brute-force filtered stream: each row's filter is chosen by actually deflating the
 * row (at level 4, with the stream's previous 32 KiB as dictionary) under all five filters
 * and keeping the smallest. Expensive — about a second a form — so it runs only on the
 * form that screened best, but it beats every heuristic above by a wide margin, because it
 * prices a filter by what the compressor will really pay for the row in context.
 */
function filteredBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const rowBytes = stride + 1;
  const raw = new Uint8Array(height * rowBytes);
  const trial = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * rowBytes;
    const before = raw.subarray(Math.max(0, at - 32768), at);
    let type = 0, best = Infinity;
    for (let t = 0; t < 5; t++) {
      trial[0] = t;
      filterRow(t, cur, prev, bpp, trial.subarray(1));
      const z = before.length === 0
        ? deflateSync(trial, { level: 4, memLevel: 9 })
        : deflateSync(trial, { level: 4, memLevel: 9, dictionary: before });
      if (z.length < best) { best = z.length; type = t; }
    }
    raw[at] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}
