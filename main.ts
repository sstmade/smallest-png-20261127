// main.ts -- Squeeze screenshots into the smallest PNG (make.fun bounty
// png-squeeze-01-run-20261127). One program, run as `node /bot/main.ts`.
// Reads /input/<id>/image.png (or $MAKEFUN_INPUT_DIR), writes the smallest
// lossless PNG it can to /output/<id>/image.png (or $MAKEFUN_OUTPUT_DIR).
// Pure JavaScript in a .ts file (erasable syntax only), no dependencies,
// no network, no clock reads: two runs write byte-identical outputs.
// Method: colour-form reduction (palette / grey / RGB / RGBA / tRNS key),
// per-row filter choice (minimum signed sum, plus best fixed filter),
// weighed by zlib-6; then a zopfli-style optimal-parse DEFLATE encoder
// (shortest-path LZ77 with entropy costs, block splitting, keep-best
// across passes), with plain zlib-9 as a safety floor.
// MIT License (see LICENSE).

import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { inflateSync, deflateSync } from 'node:zlib';
import { join } from 'node:path';

// PNG core for the entry: decode, colour-form reduction, filtering, PNG writing.
// Written for this entry (standard PNG algorithms); no kit code copied.

const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) { const end = Math.min(bytes.length, i + 5552); for (; i < end; i++) { a += bytes[i]; b += a; } a %= 65521; b %= 65521; }
  return ((b << 16) | a) >>> 0;
}
function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  v.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}
function pngOf(chunks) {
  let size = 8;
  for (const c of chunks) size += c.length;
  const out = new Uint8Array(size);
  out.set(SIGNATURE, 0);
  let at = 8;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  d[8] = 8; d[9] = colourType;
  return d;
}
function pngOfForm(width, height, form, idat) {
  const parts = [chunk('IHDR', ihdrOf(width, height, form.colourType))];
  if (form.plte !== null) parts.push(chunk('PLTE', form.plte));
  if (form.trns !== null) parts.push(chunk('tRNS', form.trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  return pngOf(parts);
}
function zlibWrap(rawDeflate, orig) {
  const out = new Uint8Array(rawDeflate.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  out.set(rawDeflate, 2);
  new DataView(out.buffer).setUint32(out.length - 4, adler32(orig));
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) { out.set(cur); return; }
  if (type === 1) { for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0); return; }
  if (type === 2) { if (prev === null) { out.set(cur); return; } for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i]; return; }
  if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    return;
  }
  for (let i = 0; i < n; i++) {
    const a = i >= bpp ? cur[i - bpp] : 0;
    const b = prev === null ? 0 : prev[i];
    const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
    out[i] = cur[i] - paeth(a, b, c);
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}

// ---- decode a PNG (any accepted colour type) to RGBA ----
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('bad signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, header = null, palette = null, trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error('bad CRC ' + type);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], compression: data[10], filter: data[11], interlace: data[12] };
      if (header.depth !== 8 || header.interlace !== 0 || header.compression !== 0 || header.filter !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error('unexpected chunk ' + type);
  }
  if (!ended || idat.length === 0) throw new Error('no IEND/IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat));
  if (raw.length !== height * (stride + 1)) throw new Error('bad inflate length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1, o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0); }
    else if (ft === 2) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0); }
    else if (ft === 3) { for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1); }
    else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error('bad filter ' + ft);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i]; rgba[d] = rgba[d + 1] = rgba[d + 2] = g; rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3]; rgba[d + 1] = palette[e * 3 + 1]; rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---- analysis + colour forms ----
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) { if (counts.size === 256) many = true; else counts.set(c, 1); }
      else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}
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
const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
function orderPalette(colours, order) {
  const arr = [...colours];
  if (order === 'nn') {
    // greedy nearest-neighbour in RGB space from the most frequent colour
    const byCount = [...arr].sort((x, y) => y.count - x.count || x.word - y.word);
    const used = new Uint8Array(arr.length);
    const idxOf = new Map(arr.map((c, i) => [c.word, i]));
    const out = [];
    let cur = byCount[0];
    const trans = arr.filter((c) => c.rgba[3] !== 255).sort((x, y) => x.rgba[3] - y.rgba[3] || x.word - y.word);
    const opaq = arr.filter((c) => c.rgba[3] === 255);
    // transparent entries first (by alpha), then NN walk over opaque
    for (const c of trans) { out.push(c); used[idxOf.get(c.word)] = 1; }
    const rest = opaq.filter((c) => !used[idxOf.get(c.word)]);
    if (rest.length > 0) {
      cur = rest.sort((x, y) => y.count - x.count || x.word - y.word)[0];
      while (rest.length > 0) {
        let bi = 0, bd = Infinity;
        for (let i = 0; i < rest.length; i++) {
          const c = rest[i];
          const dr = c.rgba[0] - cur.rgba[0], dg = c.rgba[1] - cur.rgba[1], db = c.rgba[2] - cur.rgba[2];
          const dd = dr * dr + dg * dg + db * db;
          if (dd < bd) { bd = dd; bi = i; }
        }
        cur = rest.splice(bi, 1)[0];
        out.push(cur);
      }
    }
    return out;
  }
  return arr.sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}
function paletteForm(rgba, colours, order) {
  const entries = orderPalette(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, n);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push({ ...paletteForm(rgba, colours, 'count'), order: 'count' });
    forms.push({ ...paletteForm(rgba, colours, 'luminance'), order: 'luminance' });
    forms.push({ ...paletteForm(rgba, colours, 'nn'), order: 'nn' });
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, order: 'channels' });
  return forms;
}
function chunkBytes(form) {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// Optimal-parse DEFLATE encoder (zopfli-style), pure JS, no deps.
// Input: Uint8Array (already filtered PNG scanlines). Output: raw DEFLATE stream.

// ---- length / distance code tables (RFC 1951) ----
const LEN_BASE = [3,4,5,6,7,8,9,10,11,13,15,17,19,23,27,31,35,43,51,59,67,83,99,115,131,163,195,227,258];
const LEN_EXTRA = [0,0,0,0,0,0,0,0,1,1,1,1,2,2,2,2,3,3,3,3,4,4,4,4,5,5,5,5,0];
const DIST_BASE = [1,2,3,4,5,7,9,13,17,25,33,49,65,97,129,193,257,385,513,769,1025,1537,2049,3073,4097,6145,8193,12289,16385,24577];
const DIST_EXTRA = [0,0,0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7,8,8,9,9,10,10,11,11,12,12,13,13];
const LEN_SYM = new Int16Array(259);
const LEN_EXT = new Int16Array(259);
for (let s = 0; s < 29; s++) {
  const base = LEN_BASE[s];
  const next = s === 28 ? 259 : LEN_BASE[s + 1];
  for (let l = base; l < next; l++) { LEN_SYM[l] = 257 + s; LEN_EXT[l] = LEN_EXTRA[s]; }
}
const DIST_SYM = new Int16Array(32769);
const DIST_EXT = new Int16Array(32769);
for (let s = 0; s < 30; s++) {
  const base = DIST_BASE[s];
  const next = s === 29 ? 32769 : DIST_BASE[s + 1];
  for (let d = base; d < next; d++) { DIST_SYM[d] = s; DIST_EXT[d] = DIST_EXTRA[s]; }
}
// Candidate match lengths to try in the DP: every length-code boundary + 258.
// Candidate match lengths to try in the DP: every length-code bucket's base
// and end (both landings matter: same code bits, different landing position),
// plus 258. Bases and ends interleaved, ascending.
const LEN_CANDS = [3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,22,23,26,27,30,31,34,35,42,43,50,51,58,59,66,67,82,83,98,99,114,115,130,131,162,163,194,195,226,227,257,258];
const CL_ORDER = [16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15];
const IS_CAND = new Uint8Array(259);
for (const l of LEN_CANDS) IS_CAND[l] = 1;

// ---- fixed Huffman lengths ----
const FIXED_LITLEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LITLEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST = new Uint8Array(30).fill(5);

// ---- bit writer (LSB-first) ----
class BitWriter {
  constructor(cap) { this.buf = new Uint8Array(cap); this.pos = 0; this.bitbuf = 0; this.bitcnt = 0; }
  write(code, len) {
    this.bitbuf |= (code << this.bitcnt);
    this.bitcnt += len;
    while (this.bitcnt >= 8) { this.buf[this.pos++] = this.bitbuf & 0xff; this.bitbuf >>>= 8; this.bitcnt -= 8; }
  }
  align() { if (this.bitcnt > 0) { this.buf[this.pos++] = this.bitbuf & 0xff; this.bitbuf = 0; this.bitcnt = 0; } }
  bytes() { return this.buf.subarray(0, this.pos); }
}
function rev(code, len) { let r = 0; for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>>= 1; } return r; }

// ---- Huffman: build length-limited code lengths from frequencies ----
// Returns Uint8Array lengths. Uses heap Huffman + zlib-style overflow fix.
function buildLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let used = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) used++;
  if (used === 0) return lengths;
  if (used === 1) {
    for (let i = 0; i < n; i++) if (freq[i] > 0) { lengths[i] = 1; break; }
    // add a dummy second symbol of length 1 so the code is complete
    for (let i = 0; i < n; i++) if (freq[i] === 0) { lengths[i] = 1; break; }
    return lengths;
  }
  // --- heap Huffman (min-heap by freq, tie by depth) ---
  // nodes: leaves 0..n-1, internal nodes n.. ; arrays: w (weight), depth, parent
  const maxNodes = 2 * n;
  const w = new Float64Array(maxNodes);
  const depth = new Int32Array(maxNodes);
  const parent = new Int32Array(maxNodes).fill(-1);
  for (let i = 0; i < n; i++) w[i] = freq[i];
  // heap of node indices (1-based array)
  const heap = new Int32Array(maxNodes + 2);
  let heapSize = 0;
  const smaller = (a, b) => w[a] < w[b] || (w[a] === w[b] && depth[a] <= depth[b]);
  const heapPush = (v) => {
    heap[++heapSize] = v;
    let i = heapSize;
    while (i > 1) { const p = i >> 1; if (smaller(heap[i], heap[p])) { const t = heap[i]; heap[i] = heap[p]; heap[p] = t; i = p; } else break; }
  };
  const heapPop = () => {
    const top = heap[1]; heap[1] = heap[heapSize--];
    let i = 1;
    for (;;) {
      let c = i << 1; if (c > heapSize) break;
      if (c + 1 <= heapSize && smaller(heap[c + 1], heap[c])) c++;
      if (smaller(heap[c], heap[i])) { const t = heap[i]; heap[i] = heap[c]; heap[c] = t; i = c; } else break;
    }
    return top;
  };
  for (let i = 0; i < n; i++) if (freq[i] > 0) heapPush(i);
  let next = n;
  const order = []; // nodes in extraction order (leaves only, increasing freq)
  while (heapSize > 1) {
    const a = heapPop(), b = heapPop();
    const v = next++;
    w[v] = w[a] + w[b];
    depth[v] = Math.max(depth[a], depth[b]) + 1;
    parent[a] = v; parent[b] = v;
    heapPush(v);
  }
  // depths of leaves by walking parents
  const blCount = new Int32Array(maxBits + 2);
  let overflow = 0;
  for (let i = 0; i < n; i++) {
    if (freq[i] === 0) continue;
    let d = 0, v = i;
    while (parent[v] !== -1) { d++; v = parent[v]; }
    if (d > maxBits) { d = maxBits; overflow++; }
    lengths[i] = d;
    blCount[d]++;
  }
  if (overflow === 0) return lengths;
  // zlib-style overflow fix on blCount
  do {
    let bits = maxBits - 1;
    while (blCount[bits] === 0) bits--;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxBits]--;
    overflow -= 2;
  } while (overflow > 0);
  // reassign: least frequent symbols get the longest lengths.
  // order leaves by frequency ascending (stable by symbol)
  const leaves = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) leaves.push(i);
  leaves.sort((a, b) => freq[a] - freq[b] || a - b);
  let idx = 0;
  for (let bits = maxBits; bits >= 1; bits--) {
    let c = blCount[bits];
    while (c-- > 0) lengths[leaves[idx++]] = bits;
  }
  return lengths;
}

// canonical codes from lengths; returns {codes: Int32Array, revCodes: Int32Array}
function canonicalCodes(lengths) {
  const n = lengths.length;
  const maxBits = Math.max(1, ...lengths);
  const blCount = new Int32Array(maxBits + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) { code = (code + blCount[b - 1]) << 1; nextCode[b] = code; }
  const codes = new Int32Array(n);
  const revCodes = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l > 0) { codes[i] = nextCode[l]++; revCodes[i] = rev(codes[i], l); }
  }
  return { codes, revCodes };
}

// ---- match finding ----
const HASH_BITS = 15, HASH_SIZE = 1 << HASH_BITS, HASH_MASK = HASH_SIZE - 1;
function hash3(d, i) {
  return ((((d[i] << 10) ^ (d[i + 1] << 5) ^ d[i + 2]) * 2654435761) >>> 17) & HASH_MASK;
}
function matchLen(d, a, b, maxLen) {
  let len = 0; // verify from byte 0: the 3-byte hash can collide
  const end = maxLen - 3;
  while (len < end) {
    if (d[a + len] !== d[b + len] || d[a + len + 1] !== d[b + len + 1] ||
        d[a + len + 2] !== d[b + len + 2] || d[a + len + 3] !== d[b + len + 3]) break;
    len += 4;
  }
  while (len < maxLen && d[a + len] === d[b + len]) len++;
  return len;
}

// ---- DP shortest-path parse of one block ----
// litCost[256], lenPart[3..258], distPart[1..32768] are costs in bits.
function dpParse(d, litCost, lenPart, distPart, opts) {
  const n = d.length;
  const SKIP = opts.skip;
  const SKIP_DIST = opts.skipDist ?? 32768;
  const MAX_CHAIN = opts.maxChain;
  const NICE = opts.nice;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const prev = new Int32Array(n + 1);
  const prevLen = new Int32Array(n + 1);
  const prevDist = new Int32Array(n + 1);
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prevPos = new Int32Array(n).fill(-1);
  const candLen = new Int32Array(24);
  const candDist = new Int32Array(24);
  const sublenArr = new Int32Array(259);
  cost[0] = 0;
  let i = 0;
  while (i < n) {
    const ci = cost[i];
    if (ci === Infinity) { i++; continue; }
    // longest match at i, plus the closest match per length (sublen):
    // for each match length, the smallest distance achieving it, so a
    // short close match can beat a long far one.
    let bestLen = 0, bestDist = 0, nCand = 0;
    const maxLen = Math.min(258, n - i);
    if (maxLen >= 3) {
      const h = hash3(d, i);
      let pos = head[h];
      let steps = 0, chainCap = MAX_CHAIN;
      while (pos >= 0 && steps < chainCap) {
        steps++;
        const dist = i - pos;
        if (dist > 32768) break;
        const len = matchLen(d, pos, i, maxLen);
        if (len >= 3) {
          if (nCand < 24) { candLen[nCand] = len; candDist[nCand] = dist; nCand++; }
          if (len > bestLen) {
            bestLen = len; bestDist = dist;
            if (len >= 32 && chainCap > 16) chainCap = 16;
            if (len >= NICE || len >= maxLen) break;
          }
        }
        pos = prevPos[pos];
      }
    }
    // literal
    const lc = ci + litCost[d[i]];
    if (lc < cost[i + 1]) { cost[i + 1] = lc; prev[i + 1] = i; prevLen[i + 1] = 0; }
    if (bestLen >= 3) {
      if (bestLen >= SKIP && bestDist <= SKIP_DIST) {
        const c = ci + lenPart[bestLen] + distPart[bestDist];
        if (c < cost[i + bestLen]) { cost[i + bestLen] = c; prev[i + bestLen] = i; prevLen[i + bestLen] = bestLen; prevDist[i + bestLen] = bestDist; }
        // insert every skipped position into the chains (cheap) so later
        // matches keep small distances; only the DP work is skipped.
        const end = i + bestLen;
        for (let j = i; j < end && j + 2 < n; j++) {
          const h = hash3(d, j);
          prevPos[j] = head[h]; head[h] = j;
        }
        i = end;
        continue;
      }
      // Full sublen: for every length L in 3..bestLen, the smallest
      // distance achieving a match of at least L. Candidates arrive in
      // ascending distance order, so the first one long enough wins each L.
      // Then relax every length (zopfli-style): all landings matter.
      let cj = 0;
      for (let L = 3; L <= bestLen; L++) {
        while (cj < nCand && candLen[cj] < L) cj++;
        sublenArr[L] = cj < nCand ? candDist[cj] : bestDist;
      }
      for (let L = 3; L <= bestLen; L++) {
        const c = ci + lenPart[L] + distPart[sublenArr[L]];
        if (c < cost[i + L]) { cost[i + L] = c; prev[i + L] = i; prevLen[i + L] = L; prevDist[i + L] = sublenArr[L]; }
      }
    }
    const h = hash3(d, i);
    prevPos[i] = head[h]; head[h] = i;
    i++;
  }
  // backtrack
  const ops = [];
  let p = n;
  while (p > 0) {
    const pl = prevLen[p];
    const pp = prev[p];
    if (pl === 0) ops.push(d[pp]);
    else ops.push(prevDist[p], -pl); // pushed dist-first: reverse() restores (-len, dist)
    p = pp;
  }
  ops.reverse();
  return ops;
}

// ---- entropy costs from symbol frequencies (zopfli-style) ----
// cost(symbol) = log2(total) - log2(count); unseen symbols cost log2(total)
// (as if count 1). Smooth, finite for every symbol, and a much better guide
// for the DP than integer Huffman lengths (which also wrongly price unused
// symbols at 0).
function entropyCosts(freq, n) {
  let sum = 0;
  for (let i = 0; i < n; i++) sum += freq[i];
  const log2sum = Math.log2(sum === 0 ? n : sum);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = freq[i] === 0 ? log2sum : log2sum - Math.log2(freq[i]);
  return out;
}
function costsFromFreqs(litFreq, distFreq) {
  const ll = entropyCosts(litFreq, 286);
  const dd = entropyCosts(distFreq, 30);
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = ll[b];
  const lenPart = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenPart[l] = ll[LEN_SYM[l]] + LEN_EXT[l];
  const distPart = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) distPart[d] = dd[DIST_SYM[d]] + DIST_EXT[d];
  return { litCost, lenPart, distPart };
}

// ---- costs from code lengths ----
function costsFromLengths(litLen, distLen) {
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = litLen[b];
  const lenPart = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenPart[l] = litLen[LEN_SYM[l]] + LEN_EXT[l];
  const distPart = new Float64Array(32769);
  for (let dd = 1; dd <= 32768; dd++) distPart[dd] = distLen[DIST_SYM[dd]] + DIST_EXT[dd];
  return { litCost, lenPart, distPart };
}
function fixedCosts() {
  const litCost = new Float64Array(256);
  for (let b = 0; b < 256; b++) litCost[b] = b < 144 ? 8 : 9;
  const lenPart = new Float64Array(259);
  for (let l = 3; l <= 258; l++) lenPart[l] = FIXED_LITLEN[LEN_SYM[l]] + LEN_EXT[l];
  const distPart = new Float64Array(32769);
  for (let dd = 1; dd <= 32768; dd++) distPart[dd] = 5 + DIST_EXT[dd];
  return { litCost, lenPart, distPart };
}
const FIXED_COSTS = fixedCosts();

// ---- frequencies from ops ----
function freqsOf(ops) {
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  for (let k = 0; k < ops.length; k++) {
    const o = ops[k];
    if (o >= 0) litFreq[o]++;
    else { const len = -o; const dist = ops[++k]; litFreq[LEN_SYM[len]]++; distFreq[DIST_SYM[dist]]++; }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

// ---- encode one block's ops ----
// Plan for a dynamic block: header pieces + exact header bit cost.
function dynamicPlan(litLen, distLen) {
  let hlit = 286, hdist = 30;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seqLen = hlit + hdist;
  const seq = new Uint8Array(seqLen);
  seq.set(litLen.subarray(0, hlit), 0);
  seq.set(distLen.subarray(0, hdist), hlit);
  const clFreq = new Int32Array(19);
  const items = []; // [sym, extraVal, extraBits]
  let p = 0;
  while (p < seqLen) {
    const v = seq[p];
    let run = 1;
    while (p + run < seqLen && seq[p + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const t = Math.min(r, 138); items.push([18, t - 11, 7]); clFreq[18]++; r -= t; }
      if (r >= 3) { items.push([17, r - 3, 3]); clFreq[17]++; r = 0; }
      while (r-- > 0) { items.push([0, 0, 0]); clFreq[0]++; }
    } else {
      items.push([v, 0, 0]); clFreq[v]++;
      let r = run - 1;
      while (r >= 3) { const t = Math.min(r, 6); items.push([16, t - 3, 2]); clFreq[16]++; r -= t; }
      while (r-- > 0) { items.push([v, 0, 0]); clFreq[v]++; }
    }
    p += run;
  }
  const clLen = buildLengths(clFreq, 7);
  const { revCodes: clRev } = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  let headerBits = 3 + 5 + 5 + 4 + hclen * 3;
  for (const [s, ev, eb] of items) headerBits += clLen[s] + eb;
  return { hlit, hdist, hclen, clLen, clRev, items, headerBits };
}

function writeOp(w, opLen, opDist, litRev, litLen, distRev, distLen) {
  const ls = LEN_SYM[opLen], le = LEN_EXT[opLen];
  w.write(litRev[ls], litLen[ls]);
  if (le) w.write(opLen - LEN_BASE[ls - 257], le);
  const ds = DIST_SYM[opDist], de = DIST_EXT[opDist];
  w.write(distRev[ds], distLen[ds]);
  if (de) w.write(opDist - DIST_BASE[ds], de);
}

function opBits(ops, litLen, distLen) {
  let bits = litLen[256]; // end of block
  for (let k = 0; k < ops.length; k++) {
    const o = ops[k];
    if (o >= 0) bits += litLen[o];
    else {
      const len = -o, dist = ops[++k];
      bits += litLen[LEN_SYM[len]] + LEN_EXT[len] + distLen[DIST_SYM[dist]] + DIST_EXT[dist];
    }
  }
  return bits;
}

function encodeBlockDynamic(w, ops, isLast, litLen, distLen, plan) {
  const { hlit, hdist, hclen, clLen, clRev, items } = plan;
  w.write(isLast ? 1 : 0, 1);
  w.write(2, 2); // dynamic
  w.write(hlit - 257, 5);
  w.write(hdist - 1, 5);
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLen[CL_ORDER[k]], 3);
  for (const [s, ev, eb] of items) { w.write(clRev[s], clLen[s]); if (eb) w.write(ev, eb); }
  const { revCodes: litRev } = canonicalCodes(litLen);
  const { revCodes: distRev } = canonicalCodes(distLen);
  for (let k = 0; k < ops.length; k++) {
    const o = ops[k];
    if (o >= 0) w.write(litRev[o], litLen[o]);
    else { const len = -o, dist = ops[++k]; writeOp(w, len, dist, litRev, litLen, distRev, distLen); }
  }
  w.write(litRev[256], litLen[256]);
}

function encodeBlockFixed(w, ops, isLast) {
  const { revCodes: litRev } = canonicalCodes(FIXED_LITLEN);
  const { revCodes: distRev } = canonicalCodes(FIXED_DIST);
  w.write(isLast ? 1 : 0, 1);
  w.write(1, 2); // fixed
  for (let k = 0; k < ops.length; k++) {
    const o = ops[k];
    if (o >= 0) w.write(litRev[o], FIXED_LITLEN[o]);
    else { const len = -o, dist = ops[++k]; writeOp(w, len, dist, litRev, FIXED_LITLEN, distRev, FIXED_DIST); }
  }
  w.write(litRev[256], FIXED_LITLEN[256]);
}

// ---- block splitting (zopfli-style, no re-parse) ----
// Bits to encode a segment with the given frequencies and integer lengths.
function bitsFromFreqs(litFreq, distFreq, litLen, distLen) {
  let bits = litLen[256]; // end of block
  for (let i = 0; i < 286; i++) if (litFreq[i]) bits += litFreq[i] * litLen[i];
  for (let i = 0; i < 30; i++) if (distFreq[i]) bits += distFreq[i] * distLen[i];
  return bits;
}
// Cheapest cost of one segment (dynamic vs fixed), with its lengths.
function segmentCost(litFreq, distFreq) {
  const litLen = buildLengths(litFreq, 15);
  const distLen = buildLengths(distFreq, 15);
  const plan = dynamicPlan(litLen, distLen);
  const dyn = plan.headerBits + bitsFromFreqs(litFreq, distFreq, litLen, distLen);
  const fix = 3 + bitsFromFreqs(litFreq, distFreq, FIXED_LITLEN, FIXED_DIST);
  return dyn <= fix ? { bits: dyn, litLen, distLen, fixed: false } : { bits: fix, litLen: FIXED_LITLEN, distLen: FIXED_DIST, fixed: true };
}
// Frequencies of ops[start..end) (ops array: literal >= 0, match = (-len, dist)).
function freqsRange(ops, start, end) {
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  for (let k = start; k < end; k++) {
    const o = ops[k];
    if (o >= 0) litFreq[o]++;
    else { const len = -o; const dist = ops[++k]; litFreq[LEN_SYM[len]]++; distFreq[DIST_SYM[dist]]++; }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}
// Byte length of ops[start..end).
function bytesRange(ops, start, end) {
  let n = 0;
  for (let k = start; k < end; k++) { const o = ops[k]; if (o >= 0) n++; else { n += -o; k++; } }
  return n;
}
// Split a block's ops into segments where per-segment Huffman tables pay.
// Returns [{start, end, litLen, distLen, fixed}]. Splits only at op
// boundaries; a match's distance may still reference the previous segment
// (the DEFLATE window persists across blocks), so this is valid.
function splitOps(ops, depth = 2) {
  const total = freqsRange(ops, 0, ops.length);
  const whole = segmentCost(total.litFreq, total.distFreq);
  const out = [];
  function rec(start, end, d) {
    const nBytes = bytesRange(ops, start, end);
    if (d === 0 || nBytes < 16384 || end - start < 4) {
      const f = freqsRange(ops, start, end);
      const c = segmentCost(f.litFreq, f.distFreq);
      out.push({ start, end, litLen: c.litLen, distLen: c.distLen, fixed: c.fixed });
      return;
    }
    const fAll = freqsRange(ops, start, end);
    const unsplit = segmentCost(fAll.litFreq, fAll.distFreq);
    // candidate split points: op indices at byte positions >= 8192 from
    // each end, spaced >= 4096 bytes apart.
    let best = null;
    let bytePos = 0;
    let lastCand = -8192;
    const cands = [];
    for (let k = start; k < end; k++) {
      const o = ops[k];
      if (o >= 0) bytePos += 1; else { bytePos += -o; k++; }
      if (bytePos >= 8192 && bytePos <= nBytes - 8192 && bytePos - lastCand >= 4096) {
        cands.push(k + 1); // split AFTER op ending at k (k+1 is next op start; for a match k was incremented)
        lastCand = bytePos;
      }
    }
    // Note: for a match, k was incremented past dist, so k+1 is the next op.
    for (const c of cands) {
      if (c <= start || c >= end) continue;
      const fl = freqsRange(ops, start, c);
      const fr = freqsRange(ops, c, end);
      const cl = segmentCost(fl.litFreq, fl.distFreq);
      const cr = segmentCost(fr.litFreq, fr.distFreq);
      const tot = cl.bits + cr.bits;
      if (!best || tot < best.bits) best = { bits: tot, at: c };
    }
    if (best && best.bits < unsplit.bits - 32) {
      rec(start, best.at, d - 1);
      rec(best.at, end, d - 1);
    } else {
      out.push({ start, end, litLen: unsplit.litLen, distLen: unsplit.distLen, fixed: unsplit.fixed });
    }
  }
  rec(0, ops.length, depth);
  return out;
}

// ---- greedy lazy LZ77 parse (zopfli-style initial run) ----
// Returns ops in the same format as dpParse. Lazy matching: a match found
// at i is deferred one step; if the match at i+1 scores better by > 1, the
// literal at i is emitted and the better match is taken instead.
function greedyParse(d, opts) {
  const n = d.length;
  const MAX_CHAIN = opts.maxChain, NICE = opts.nice;
  const head = new Int32Array(HASH_SIZE).fill(-1);
  const prevPos = new Int32Array(n).fill(-1);
  const ops = [];
  const score = (len, dist) => dist > 1024 ? len - 1 : len;
  let prevLen = 0, prevDist = 0, avail = false;
  let i = 0;
  while (i < n) {
    // longest match at i
    let bestLen = 0, bestDist = 0;
    const maxLen = Math.min(258, n - i);
    if (maxLen >= 3) {
      const h = hash3(d, i);
      let pos = head[h];
      let steps = 0, chainCap = MAX_CHAIN;
      while (pos >= 0 && steps < chainCap) {
        steps++;
        const dist = i - pos;
        if (dist > 32768) break;
        const len = matchLen(d, pos, i, maxLen);
        if (len > bestLen) {
          bestLen = len; bestDist = dist;
          if (len >= 32 && chainCap > 16) chainCap = 16;
          if (len >= NICE || len >= maxLen) break;
        }
        pos = prevPos[pos];
      }
    }
    const sc = score(bestLen, bestDist);
    if (avail) {
      avail = false;
      const psc = score(prevLen, prevDist);
      if (sc > psc + 1) {
        ops.push(d[i - 1]);
        if (sc >= 3 && bestLen < 258) { avail = true; prevLen = bestLen; prevDist = bestDist; }
        else if (sc >= 3) { ops.push(bestDist, -bestLen); for (let j = 1; j < bestLen; j++) { i++; const h = hash3(d, i); prevPos[i] = head[h]; head[h] = i; } }
        else { /* literal at i handled below by falling through */ }
        if (avail || sc >= 3) { const h = hash3(d, i); prevPos[i] = head[h]; head[h] = i; i++; continue; }
      } else {
        ops.push(prevDist, -prevLen);
        for (let j = 2; j < prevLen; j++) { i++; const h = hash3(d, i); prevPos[i] = head[h]; head[h] = i; }
        const h = hash3(d, i); prevPos[i] = head[h]; head[h] = i; i++;
        continue;
      }
    } else if (sc >= 3 && bestLen < 258) {
      avail = true; prevLen = bestLen; prevDist = bestDist;
      const h = hash3(d, i); prevPos[i] = head[h]; head[h] = i; i++;
      continue;
    }
    // emit match or literal at i
    if (sc >= 3) {
      ops.push(bestDist, -bestLen);
      for (let j = 1; j < bestLen; j++) { i++; const h = hash3(d, i); prevPos[i] = head[h]; head[h] = i; }
    } else {
      ops.push(d[i]);
    }
    const h = hash3(d, i); prevPos[i] = head[h]; head[h] = i; i++;
  }
  return ops;
}

// ---- annealing: deterministic perturbation of the cost model ----
// Multiply-With-Carry PRNG (zopfli's Ran), fixed seeds => deterministic.
function makeRng(w = 1, z = 2) {
  let mw = w >>> 0, mz = z >>> 0;
  return function ran() {
    mz = (36969 * (mz & 65535) + (mz >>> 16)) >>> 0;
    mw = (18000 * (mw & 65535) + (mw >>> 16)) >>> 0;
    return (((mz << 16) + mw) >>> 0);
  };
}
function randomizeFreqs(freq, rng) {
  const n = freq.length;
  const out = Int32Array.from(freq);
  for (let i = 0; i < n; i++) {
    if (((rng() >>> 4) % 3) === 0) out[i] = freq[rng() % n];
  }
  return out;
}

// ---- top-level: optimal-parse deflate of a whole buffer ----
function deflateOptimal(data, opts = {}) {
  const BLOCK = opts.block || 131072;
  const passes = opts.passes || 2;
  const skip = opts.skip ?? 64;
  const maxChain = opts.maxChain ?? 128;
  const nice = opts.nice ?? 128;
  const w = new BitWriter(Math.ceil(data.length * 1.25) + 8192);
  const nBlocks = Math.max(1, Math.ceil(data.length / BLOCK));
  for (let b = 0; b < nBlocks; b++) {
    const from = b * BLOCK, to = Math.min(data.length, from + BLOCK);
    const block = data.subarray(from, to);
    const isLast = b === nBlocks - 1;
    // Pass 0: fixed costs. Later passes: entropy costs from the previous
    // parse's frequencies (zopfli-style). Keep the best parse by exact
    // estimated size (dynamic-vs-fixed header included).
    let bestOps = null, bestLitLen = null, bestDistLen = null, bestBits = Infinity;
    // Initial run: greedy lazy parse -> entropy costs (zopfli-style). The
    // greedy parse's symbol frequencies are a far better cost model than
    // fixed Huffman lengths for the first optimal run.
    let costs = FIXED_COSTS;
    if (opts.greedy !== false) {
      const gops = greedyParse(block, { maxChain, nice });
      const gf = freqsOf(gops);
      costs = costsFromFreqs(gf.litFreq, gf.distFreq);
      // also evaluate the greedy parse itself as a candidate
      const gl = buildLengths(gf.litFreq, 15);
      const gd = buildLengths(gf.distFreq, 15);
      const gplan = dynamicPlan(gl, gd);
      const gbits = Math.min(gplan.headerBits + opBits(gops, gl, gd), 3 + opBits(gops, FIXED_LITLEN, FIXED_DIST));
      if (gbits < bestBits) { bestBits = gbits; bestOps = gops; bestLitLen = gl; bestDistLen = gd; }
    }
    let lastFreqs = null;
    const evalParse = (ops) => {
      const { litFreq, distFreq } = freqsOf(ops);
      const litLen = buildLengths(litFreq, 15);
      const distLen = buildLengths(distFreq, 15);
      const plan = dynamicPlan(litLen, distLen);
      const dynBits = plan.headerBits + opBits(ops, litLen, distLen);
      const fixBits = 3 + opBits(ops, FIXED_LITLEN, FIXED_DIST);
      const bits = Math.min(dynBits, fixBits);
      if (bits < bestBits) { bestBits = bits; bestOps = ops; bestLitLen = litLen; bestDistLen = distLen; }
      return { litFreq, distFreq };
    };
    for (let pass = 0; pass < passes; pass++) {
      const ops = dpParse(block, costs.litCost, costs.lenPart, costs.distPart, { skip, maxChain, nice });
      lastFreqs = evalParse(ops);
      costs = costsFromFreqs(lastFreqs.litFreq, lastFreqs.distFreq);
    }
    // Annealing: perturb the cost model with a seeded PRNG and re-run; the
    // keep-best evaluation means a perturbed pass can only help. Mirrors
    // zopfli's randomization after the cost stabilizes.
    const anneal = opts.anneal || 0;
    if (anneal > 0 && lastFreqs) {
      const rng = makeRng(1, 2);
      for (let a = 0; a < anneal; a++) {
        const pl = randomizeFreqs(lastFreqs.litFreq, rng);
        const pd = randomizeFreqs(lastFreqs.distFreq, rng);
        pl[256] = 1;
        const c = costsFromFreqs(pl, pd);
        const ops = dpParse(block, c.litCost, c.lenPart, c.distPart, { skip, maxChain, nice });
        lastFreqs = evalParse(ops);
        costs = costsFromFreqs(lastFreqs.litFreq, lastFreqs.distFreq);
      }
    }
    if (opts.split) {
      const segs = splitOps(bestOps, 2);
      for (let s = 0; s < segs.length; s++) {
        const seg = segs[s];
        const segOps = bestOps.slice(seg.start, seg.end);
        const segLast = isLast && s === segs.length - 1;
        if (seg.fixed) encodeBlockFixed(w, segOps, segLast);
        else encodeBlockDynamic(w, segOps, segLast, seg.litLen, seg.distLen, dynamicPlan(seg.litLen, seg.distLen));
      }
    } else {
      const plan = dynamicPlan(bestLitLen, bestDistLen);
      const dynBits = plan.headerBits + opBits(bestOps, bestLitLen, bestDistLen);
      const fixBits = 3 + opBits(bestOps, FIXED_LITLEN, FIXED_DIST);
      if (dynBits <= fixBits) encodeBlockDynamic(w, bestOps, isLast, bestLitLen, bestDistLen, plan);
      else encodeBlockFixed(w, bestOps, isLast);
    }
  }
  w.align(); // only the final block ends on a byte boundary
  return w.bytes();
}

// ---- screening: colour form + per-block filter choice, weighed by zlib-6 ----
// Filter one form's samples with a block-brute filter choice: for each block
// of BLOCK_ROWS rows, try all five filters (fixed within the block) and keep
// the one whose zlib level-4 stream (after the previous 32 KiB as a
// dictionary) is smallest. A fixed filter over a block keeps the stream
// consistent for LZ77 matches, which the optimal-parse encoder below
// exploits; a per-row choice fragments those matches. (The kit's screen
// brute-forces per row for zlib; this block version is both faster and
// better for this encoder.)
const BLOCK_ROWS = 16;
const BRUTE_CONTEXT = 32768;
function filterBlockBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y0 = 0; y0 < height; y0 += BLOCK_ROWS) {
    const y1 = Math.min(height, y0 + BLOCK_ROWS);
    const nRows = y1 - y0;
    const before = raw.subarray(Math.max(0, y0 * (stride + 1) - BRUTE_CONTEXT), y0 * (stride + 1));
    const dict = before.length === 0 ? undefined : Buffer.from(before);
    let bestT = 0, bestLen = Infinity;
    const trials = [];
    for (let t = 0; t < 5; t++) {
      const block = new Uint8Array(nRows * (stride + 1));
      for (let y = y0; y < y1; y++) {
        const cur = samples.subarray(y * stride, (y + 1) * stride);
        const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
        const at = (y - y0) * (stride + 1);
        block[at] = t;
        filterRow(t, cur, prev, bpp, block.subarray(at + 1, at + 1 + stride));
      }
      trials.push(block);
      const opts = dict ? { level: 4, memLevel: 9, dictionary: dict } : { level: 4, memLevel: 9 };
      const len = deflateSync(block, opts).length;
      if (len < bestLen) { bestLen = len; bestT = t; }
    }
    raw.set(trials[bestT], y0 * (stride + 1));
  }
  return raw;
}
// The screen's winner for one image: its form and filtered data, weighed by
// zlib level 6 plus the PLTE/tRNS chunk bytes.
function screenImage(rgba, width, height) {
  const forms = formsOf(rgba);
  let best = null;
  for (const form of forms) {
    const data = filterBlockBrute(form.samples, width, height, form.bpp);
    const z = deflateSync(data, { level: 6, memLevel: 8 });
    const bytes = z.length + chunkBytes(form);
    if (best === null || bytes < best.bytes) best = { form, data, bytes };
  }
  return best;
}

// ---- encoder configuration (tuned on the practice set) ----
const ENC_CFG = { block: 262144, passes: 3, skip: 258, maxChain: 128, nice: 128, split: true, greedy: false, anneal: 0 };

// ---- driver ----
function main() {
  const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  const ids = readdirSync(inputDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  for (const id of ids) {
    const inPath = join(inputDir, id, 'image.png');
    const outDir = join(outputDir, id);
    mkdirSync(outDir, { recursive: true });
    const outPath = join(outDir, 'image.png');
    try {
      const img = decodePng(new Uint8Array(readFileSync(inPath)));
      const best = screenImage(img.rgba, img.width, img.height);
      const raw = deflateOptimal(best.data, ENC_CFG);
      const mine = zlibWrap(raw, best.data);
      // Safety floor: plain zlib level 9 on the same filtered data. The
      // optimal-parse stream should win; the floor only guards against a
      // pathological input where it does not.
      const z9 = deflateSync(best.data, { level: 9, memLevel: 9 });
      const idat = mine.length <= z9.length ? mine : new Uint8Array(z9);
      writeFileSync(outPath, pngOfForm(img.width, img.height, best.form, idat));
    } catch (err) {
      // Never fail the whole set for one image: copy the input through.
      // It is a valid PNG (the stored input) and decodes to the same pixels.
      writeFileSync(outPath, readFileSync(inPath));
    }
  }
}
main();
