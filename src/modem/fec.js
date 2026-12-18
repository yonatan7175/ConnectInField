// Forward error correction: CRC-32, K=7 rate-1/2 convolutional code with soft
// Viterbi decoding, a fixed pseudo-random interleaver, and a PRBS scrambler.
import { mulberry32 } from '../dsp/rng.js';

// ---------- CRC-32 (IEEE) ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes, start = 0, end = bytes.length) {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------- bits <-> bytes ----------
export function bytesToBits(bytes) {
  const bits = new Uint8Array(bytes.length * 8);
  for (let i = 0; i < bytes.length; i++)
    for (let b = 0; b < 8; b++) bits[i * 8 + b] = (bytes[i] >> (7 - b)) & 1;
  return bits;
}

export function bitsToBytes(bits) {
  const bytes = new Uint8Array(bits.length >> 3);
  for (let i = 0; i < bytes.length; i++) {
    let v = 0;
    for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b];
    bytes[i] = v;
  }
  return bytes;
}

// ---------- convolutional code, K=7, polynomials 171/133 (octal) ----------
const G1 = 0o171;
const G2 = 0o133;
const K = 7;
export const TAIL = K - 1;
const NSTATES = 1 << (K - 1);

const parity = (v) => {
  v ^= v >> 4;
  v ^= v >> 2;
  v ^= v >> 1;
  return v & 1;
};

// OUT[state*2 + inputBit] = (out1 << 1) | out2
const OUT = new Uint8Array(NSTATES * 2);
for (let s = 0; s < NSTATES; s++)
  for (let b = 0; b < 2; b++) {
    const reg = (b << 6) | s;
    OUT[s * 2 + b] = (parity(reg & G1) << 1) | parity(reg & G2);
  }

/** Encodes bits plus a zero tail; output length 2 * (bits.length + 6). */
export function convEncode(bits) {
  const n = bits.length + TAIL;
  const out = new Uint8Array(n * 2);
  let s = 0;
  for (let i = 0; i < n; i++) {
    const b = i < bits.length ? bits[i] : 0;
    const o = OUT[s * 2 + b];
    out[2 * i] = o >> 1;
    out[2 * i + 1] = o & 1;
    s = ((b << 6) | s) >> 1;
  }
  return out;
}

/**
 * Soft-decision Viterbi. soft[i] > 0 means coded bit i is likely 1; magnitude is
 * confidence. Returns the decoded bits including the tail.
 */
export function viterbiDecode(soft) {
  const n = soft.length >> 1;
  let pm = new Float64Array(NSTATES).fill(-1e18);
  let npm = new Float64Array(NSTATES);
  pm[0] = 0;
  const dec = new Uint8Array(n * NSTATES);
  for (let t = 0; t < n; t++) {
    const s1 = soft[2 * t];
    const s2 = soft[2 * t + 1];
    let best = -1e300;
    for (let ns = 0; ns < NSTATES; ns++) {
      const b = ns >> 5;
      const base = (ns & 31) << 1;
      let m0, m1;
      {
        const o = OUT[base * 2 + b];
        m0 = pm[base] + (o & 2 ? s1 : -s1) + (o & 1 ? s2 : -s2);
      }
      {
        const ps = base | 1;
        const o = OUT[ps * 2 + b];
        m1 = pm[ps] + (o & 2 ? s1 : -s1) + (o & 1 ? s2 : -s2);
      }
      if (m1 > m0) {
        npm[ns] = m1;
        dec[t * NSTATES + ns] = 1;
      } else {
        npm[ns] = m0;
        dec[t * NSTATES + ns] = 0;
      }
      if (npm[ns] > best) best = npm[ns];
    }
    for (let i = 0; i < NSTATES; i++) npm[i] -= best;
    const tmp = pm;
    pm = npm;
    npm = tmp;
  }
  const bits = new Uint8Array(n);
  let s = 0; // the tail forces the encoder back to state 0
  for (let t = n - 1; t >= 0; t--) {
    bits[t] = s >> 5;
    const x = dec[t * NSTATES + s];
    s = ((s & 31) << 1) | x;
  }
  return bits;
}

// ---------- interleaver ----------
const permCache = new Map();
/** Fixed pseudo-random permutation of length n (same on both sides). */
export function permutation(n) {
  let p = permCache.get(n);
  if (p) return p;
  p = new Uint32Array(n);
  for (let i = 0; i < n; i++) p[i] = i;
  const r = mulberry32(0x5e7e4 + n);
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    const t = p[i];
    p[i] = p[j];
    p[j] = t;
  }
  permCache.set(n, p);
  return p;
}

export function interleave(bits) {
  const p = permutation(bits.length);
  const out = new Uint8Array(bits.length);
  for (let i = 0; i < bits.length; i++) out[i] = bits[p[i]];
  return out;
}

export function deinterleaveSoft(soft) {
  const p = permutation(soft.length);
  const out = new Float64Array(soft.length);
  for (let i = 0; i < soft.length; i++) out[p[i]] = soft[i];
  return out;
}

// ---------- scrambler: PRBS9 (x^9 + x^5 + 1) ----------
// Whitens the data so every tone is used about equally, even for runs of zeros.
const PRBS = (() => {
  const out = new Uint8Array(8192);
  let r = 0x1ff;
  for (let i = 0; i < out.length; i++) {
    const b = ((r >> 8) ^ (r >> 4)) & 1;
    out[i] = b;
    r = ((r << 1) | b) & 0x1ff;
  }
  return out;
})();
export const prbs = (i) => PRBS[i % PRBS.length];
