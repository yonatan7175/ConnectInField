// LDPC error correction for the OFDM modes: about 2 dB better than the K=7 convolutional code
// of the FSK modes, and within ~1 dB of the theoretical limit.
//
// The code is built from a rule, not from tables, so any size and rate work. It is an
// "irregular repeat-accumulate" code: check c says that a few data bits plus check bit c-1
// add up to check bit c. A few data bits sit in many checks and pull the others along.
// Bits come in blocks of Z that share one pattern, shifted by one step per bit.
import { mulberry32 } from '../dsp/rng.js';

const Z = 72;
const HEAVY = 0.22, HEAVY_CHECKS = 10, LIGHT_CHECKS = 3; // share of data bits in many checks

const cache = new Map();
/** The code with k data bits and n bits in total (k and n - k are multiples of 72). */
export function ldpc(k, n) {
  const key = `${k}/${n}`;
  if (!cache.has(key)) cache.set(key, build(k, n - k));
  return cache.get(key);
}

function build(k, m) {
  const step = m / Z, blocks = k / Z;
  if (!Number.isInteger(step) || !Number.isInteger(blocks)) throw new Error(`LDPC size ${k}+${m}`);
  const checksOf = Array.from({ length: k + m }, () => []); // bit -> its checks
  const bitsOf = Array.from({ length: m }, () => []); // check -> its bits
  const link = (bit, check) => { checksOf[bit].push(check); bitsOf[check].push(bit); };
  for (let c = 0; c < m; c++) {
    link(k + c, c);
    if (c + 1 < m) link(k + c, c + 1);
  }
  const rnd = mulberry32(1);
  const load = new Uint16Array(step); // data bits per check, the same for checks a step apart
  const heavyFrom = blocks - Math.round(blocks * HEAVY);
  for (let b = 0; b < blocks; b++) {
    const bit = b * Z;
    for (let e = 0; e < (b < heavyFrom ? LIGHT_CHECKS : HEAVY_CHECKS); e++) {
      // Next check for this bit: far away in the graph (short loops hurt decoding), lightly used.
      const far = distances(bit, checksOf, bitsOf, m);
      let best = 0, top = -Infinity;
      for (let c = 0; c < m; c++) {
        const score = Math.min(far[c], 4) * 100 - load[c % step] * 60 + 5 * rnd();
        if (far[c] > 0 && score > top) { top = score; best = c; }
      }
      for (let j = 0; j < Z; j++) link(bit + j, (best + j * step) % m);
      load[best % step]++;
    }
  }
  const start = new Uint32Array(m + 1); // the graph as one flat list, check by check
  bitsOf.forEach((l, c) => (start[c + 1] = start[c] + l.length));
  return { k, m, start, bits: Uint32Array.from(bitsOf.flat()) };
}

/** Steps through the graph from one bit to every check: 0 = already linked, 9 = not connected. */
function distances(bit, checksOf, bitsOf, m) {
  const d = new Uint8Array(m).fill(9);
  const seen = new Set([bit]);
  let front = checksOf[bit];
  for (const c of front) d[c] = 0;
  for (let depth = 1; front.length && depth < 4; depth++) {
    const next = [];
    for (const c of front) for (const v of bitsOf[c]) {
      if (seen.has(v)) continue;
      seen.add(v);
      for (const u of checksOf[v]) if (d[u] === 9) { d[u] = depth; next.push(u); }
    }
    front = next;
  }
  return d;
}

/** Data bits -> data bits followed by check bits. */
export function ldpcEncode(code, data) {
  const { k, m, start, bits } = code;
  const out = new Uint8Array(k + m);
  out.set(data);
  for (let c = 0, p = 0; c < m; c++) {
    for (let e = start[c]; e < start[c + 1]; e++) if (bits[e] < k) p ^= out[bits[e]];
    out[k + c] = p;
  }
  return out;
}

const corr = (x) => (x < 2.5 ? 0.6 - 0.24 * x : 0); // ~ln(1 + e^-x)
/** Combined log-likelihood of the XOR of two bits. */
function xorLlr(a, b) {
  const v = Math.min(Math.abs(a), Math.abs(b));
  return (a < 0 === b < 0 ? v : -v) + corr(Math.abs(a + b)) - corr(Math.abs(a - b));
}

/**
 * Belief propagation, check by check. soft[i] > 0 means bit i is likely 1.
 * Returns { broken, soft }: the share of checks that do not hold (0 = decoded), and the improved
 * confidence of every bit.
 */
export function ldpcDecode(code, soft, rounds = 30) {
  const { m, start, bits } = code;
  const q = Float64Array.from(soft, (v) => -v); // here > 0 means 0, as XOR needs
  const msg = new Float64Array(bits.length);
  const t = new Float64Array(64), fwd = new Float64Array(64), bwd = new Float64Array(64);
  const check = () => {
    let bad = 0;
    for (let c = 0; c < m; c++) {
      let odd = 0;
      for (let e = start[c]; e < start[c + 1]; e++) if (q[bits[e]] < 0) odd ^= 1;
      bad += odd;
    }
    return bad / m;
  };
  let broken = check();
  for (let r = 0; r < rounds && broken; r++) {
    for (let c = 0; c < m; c++) {
      const a = start[c], w = start[c + 1] - a;
      for (let i = 0; i < w; i++) t[i] = q[bits[a + i]] - msg[a + i];
      fwd[0] = t[0];
      for (let i = 1; i < w; i++) fwd[i] = xorLlr(fwd[i - 1], t[i]);
      bwd[w - 1] = t[w - 1];
      for (let i = w - 2; i >= 0; i--) bwd[i] = xorLlr(bwd[i + 1], t[i]);
      for (let i = 0; i < w; i++) { // what all the other bits of the check say about bit i
        const v = i === 0 ? bwd[1] : i === w - 1 ? fwd[w - 2] : xorLlr(fwd[i - 1], bwd[i + 1]);
        msg[a + i] = v;
        q[bits[a + i]] = t[i] + v;
      }
    }
    broken = check();
  }
  return { broken, soft: q.map((v) => -v) };
}
