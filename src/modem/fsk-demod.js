// Decodes one FSK frame (speeds 1-3): one tone at a time, and the receiver measures the energy
// of every tone a symbol may use. Steps: exact timing, equal gains and echo cancelling learned
// from the frame itself, soft bits, error correction, CRC.
import { SR } from './profiles.js';
import { softToFrameBytes, unpackFrame } from './frame.js';

const ECHO_MS = 60; // longest echo the receiver learns and cancels
const ENVELOPE_MS = 50; // the loudness of the signal is averaged over this time to each side
const BLANK = 0.02; // chance that a symbol holds no signal at all (dropout, squelch)
const MUTED = 0.15; // less energy than this share of the usual noise: the radio was silent
const MAX_SOFT = 20; // most confidence one bit can get
const SILENCE = 1e-12; // no energy is ever less than this, so nothing is divided by zero

const tables = new Map(); // profile -> one cosine and sine per tone
function toneTables(profile) {
  if (!tables.has(profile)) {
    const wave = (fn, f) => Float32Array.from({ length: profile.sps }, (_, n) => fn((2 * Math.PI * f * n) / SR));
    tables.set(profile, profile.tones.map((f) => ({ c: wave(Math.cos, f), s: wave(Math.sin, f) })));
  }
  return tables.get(profile);
}

/** Energy of the M tones symbol number `sym` may use, in the window starting at `start`. */
function symbolEnergies(x, start, sym, profile, out, offset) {
  const { sps, M, hop } = profile;
  const tabs = toneTables(profile);
  for (let k = 0; k < M; k++) {
    const { c, s } = tabs[k * hop + (sym % hop)];
    let re = 0, im = 0;
    for (let n = 0; n < sps; n++) {
      const j = start + n;
      const v = j >= 0 && j < x.length ? x[j] : 0;
      re += v * c[n];
      im += v * s[n];
    }
    out[offset + k] = re * re + im * im + SILENCE;
  }
}

/** The shift (up to ±R samples) that makes symbols from..to cleanest: strongest tone / all tones. */
function findTiming(x, start, from, to, R, profile) {
  const e = new Float64Array(profile.M);
  let best = -1, shift = 0;
  for (let off = -R; off <= R; off++) {
    let clean = 0;
    for (let s = from; s < to; s++) {
      symbolEnergies(x, start + off + s * profile.sps, s, profile, e, 0);
      let max = 0, sum = 0;
      for (const v of e) { sum += v; if (v > max) max = v; }
      clean += max / sum;
    }
    if (clean > best) { best = clean; shift = off; }
  }
  return shift;
}

/**
 * Per-tone gains (the audio path is not flat) and echoes (rooms and radio filters smear each tone
 * into the next symbols), both learned from the frame's own decisions d:
 *   E[s][k] = g_k · (P_s·[k = d_s] + Σ_j a_j · P_{s-j}·[k = d_{s-j}]) + noise
 * Returns the energies without the echoes, the gains and the decisions.
 */
function equalize(E, profile) {
  const { sps, M, hop, nSym } = profile;
  const J = Math.ceil(((ECHO_MS / 1000) * SR) / sps); // the same, in symbols
  const echo = new Float64Array(J + 1); // a_j: power of the echo j symbols later
  const gains = new Float64Array(M).fill(1);
  const dec = new Uint8Array(nSym);
  const P = new Float64Array(nSym); // power of each decided symbol, at equal gains
  const C = Float64Array.from(E); // energies without the echoes
  for (let iter = 0; iter < 5; iter++) {
    for (let s = 0; s < nSym; s++) {
      let top = -1;
      for (let k = 0; k < M; k++) if (C[s * M + k] / gains[k] > top) { top = C[s * M + k] / gains[k]; dec[s] = k; }
    }
    const sum = new Float64Array(M), count = new Uint32Array(M);
    for (let s = 0; s < nSym; s++) { sum[dec[s]] += C[s * M + dec[s]]; count[dec[s]]++; }
    const seen = Array.from(sum, (v, k) => v / count[k]).filter((_, k) => count[k] >= 2).sort((a, b) => a - b);
    const usual = seen.length ? seen[seen.length >> 1] : 1;
    for (let k = 0; k < M; k++) gains[k] = count[k] >= 2 ? sum[k] / count[k] : usual;
    for (let s = 0; s < nSym; s++) P[s] = E[s * M + dec[s]] / gains[dec[s]];
    if (iter === 4) break;

    // Noise: energy in the tones that no recent symbol used.
    let noise = 0, n = 0;
    for (let s = J; s < nSym; s++) {
      for (let k = 0; k < M; k++) {
        let used = k === dec[s];
        for (let j = hop; j <= J && !used; j += hop) used = dec[s - j] === k;
        if (!used) { noise += E[s * M + k] / gains[k]; n++; }
      }
    }
    if (n) noise /= n;
    // Echo j: energy left at the tone of j symbols ago, when no symbol since then used that tone.
    for (let j = hop; j <= J; j += hop) {
      let left = 0, sent = 0;
      for (let s = j; s < nSym; s++) {
        const k = dec[s - j];
        let clash = k === dec[s];
        for (let i = hop; i < j && !clash; i += hop) clash = dec[s - i] === k;
        if (clash) continue;
        left += Math.max(0, E[s * M + k] / gains[k] - noise);
        sent += P[s - j];
      }
      echo[j] = sent > 0 ? Math.min(0.9, left / sent) : 0;
    }
    C.set(E);
    for (let s = 0; s < nSym; s++) {
      for (let j = hop; j <= J && j <= s; j += hop) C[s * M + dec[s - j]] -= gains[dec[s - j]] * echo[j] * P[s - j];
      for (let k = 0; k < M; k++) C[s * M + k] = Math.max(C[s * M + k], SILENCE);
    }
  }
  const max = Math.max(...gains);
  return { C, dec, gains: gains.map((g) => Math.max(g / max, 1e-3)) };
}

/** ln I0(x), the Bessel function in the likelihood below. */
function lnI0(x) {
  if (x < 3.75) {
    const t = (x / 3.75) ** 2;
    return Math.log(1 + t * (3.5156229 + t * (3.0899424 + t * (1.2067492 + t * (0.2659732 + t * (0.0360768 + t * 0.0045813))))));
  }
  return x - 0.5 * Math.log(2 * Math.PI * x) + Math.log1p(1 / (8 * x));
}

/** Mean over ±w values. */
function smooth(v, w) {
  const out = new Float64Array(v.length);
  let sum = 0, lo = 0, hi = -1;
  for (let s = 0; s < v.length; s++) {
    while (hi < Math.min(v.length - 1, s + w)) sum += v[++hi];
    while (lo < s - w) sum -= v[lo++];
    out[s] = sum / (hi - lo + 1);
  }
  return out;
}

/** The audio path changes slowly with frequency: averages each tone with its neighbours (in dB). */
function smoothTones(v, weight) {
  return v.map((own, t) => {
    let a = 0, n = 0;
    for (let d = -2; d <= 2; d++) {
      if (!(v[t + d] > 0)) continue;
      const w = (weight[t + d] + 1) / (1 + Math.abs(d));
      a += w * Math.log(v[t + d]);
      n += w;
    }
    return n ? Math.exp(a / n) : own;
  });
}

/**
 * Maximum-likelihood soft bits (Proakis ch. 4.5). Model for symbol s at tone t:
 * C = |signal + noise|², with expected signal power S = h_t·A_s (tone gain × slow loudness:
 * fading) and noise power N = N_t·η_s (noise of the tone × noise burst: clicks, gunfire). Then
 *   ln I0(2√(C·S)/N) − S/N
 * is the log-likelihood that this tone was sent. Unlike dividing by the tone gain it never
 * amplifies the noise of weak tones, and symbols hit by a fade or a burst come out with low
 * confidence instead of wrong bits.
 */
function likelihoodSoft(C, firstDec, profile) {
  const { nSym, M, hop, baud } = profile;
  const T = M * hop; // all the tones
  const tone = (s, k) => k * hop + (s % hop);
  const dec = Uint8Array.from(firstDec);
  const eta = new Float64Array(nSym), A = new Float64Array(nSym), like = new Float64Array(nSym * M);
  const wide = Math.max(1, Math.round((ENVELOPE_MS / 1000) * baud));
  for (let pass = 0; pass < 3; pass++) {
    // 1. Noise of every tone, from the symbols that sent another one. Median, not mean: FM clicks
    // and gunshots are rare but huge. For the energy of noise, median = ln 2 · mean.
    const heard = Array.from({ length: T }, () => []);
    for (let s = 0; s < nSym; s++) for (let k = 0; k < M; k++) if (k !== dec[s]) heard[tone(s, k)].push(C[s * M + k]);
    const count = heard.map((l) => l.length);
    let N = Float64Array.from(heard, (l) => (l.length ? l.sort((a, b) => a - b)[l.length >> 1] / Math.LN2 : 0));
    const usual = N.reduce((a, b) => a + b) / count.filter((c) => c).length;
    N = smoothTones(N.map((v, t) => (count[t] ? Math.max(v, 1e-3 * usual) : usual)), count);
    // 2. Noise bursts: this symbol's noise against the usual. Smoothed, but a burst can hit a
    // single symbol, so smoothing may never hide it.
    for (let s = 0; s < nSym; s++) {
      let a = 0;
      for (let k = 0; k < M; k++) if (k !== dec[s]) a += C[s * M + k] / N[tone(s, k)];
      eta[s] = a / (M - 1);
    }
    const burst = smooth(eta, 2).map((v, s) => Math.max(v, eta[s], 0.2));
    const trust = burst.map((v) => 1 / v ** 2); // symbols in a burst count less below
    const signal = (s) => Math.max(0, C[s * M + dec[s]] - N[tone(s, dec[s])] * burst[s]);
    // 3. Tone gains and loudness over time: each from the other, twice.
    let h;
    A.fill(1);
    for (let r = 0; r < 2; r++) {
      h = new Float64Array(T);
      const den = new Float64Array(T);
      for (let s = 0; s < nSym; s++) {
        const t = tone(s, dec[s]);
        h[t] += trust[s] * signal(s) * A[s];
        den[t] += trust[s] * A[s] * A[s];
      }
      const seen = [];
      for (let t = 0; t < T; t++) if (den[t] > 0) { h[t] /= den[t]; seen.push(t); }
      // Tones this frame never used: like the nearest one that was.
      for (let t = 0; t < T; t++) {
        if (den[t] > 0) continue;
        let near = -1;
        for (const u of seen) if (near < 0 || Math.abs(u - t) < Math.abs(near - t)) near = u;
        h[t] = near >= 0 ? h[near] : usual;
      }
      h = smoothTones(h.map((v) => Math.max(v, 1e-3 * usual)), den);
      const loud = smooth(trust.map((w, s) => (signal(s) / h[tone(s, dec[s])]) * w), wide);
      const all = smooth(trust, wide);
      for (let s = 0; s < nSym; s++) A[s] = Math.max(loud[s] / all[s], 1e-4);
    }
    // 4. How likely each tone is, mixed with a "blank" symbol that sent nothing: this caps the
    // confidence that noise alone can produce. In a muted symbol all tones are equally likely.
    const blank = Math.log(BLANK), sent = Math.log1p(-BLANK);
    for (let s = 0; s < nSym; s++) {
      let energy = 0, noise = 0, top = -Infinity;
      for (let k = 0; k < M; k++) { energy += C[s * M + k]; noise += N[tone(s, k)]; }
      for (let k = 0; k < M; k++) {
        const S = h[tone(s, k)] * A[s], n = N[tone(s, k)] * burst[s];
        const v = energy < MUTED * noise ? 0 : lnI0((2 * Math.sqrt(C[s * M + k] * S)) / n) - S / n;
        const mix = v + sent > blank ? v + sent + Math.log1p(Math.exp(blank - v - sent)) : blank + Math.log1p(Math.exp(v + sent - blank));
        like[s * M + k] = mix;
        if (mix > top) { top = mix; dec[s] = k; }
      }
    }
  }
  // The share of every tone, and from it the log ratio of each bit being 1 or 0.
  const share = new Float32Array(nSym * M);
  for (let s = 0; s < nSym; s++) {
    let top = -Infinity, sum = 0;
    for (let k = 0; k < M; k++) top = Math.max(top, like[s * M + k]);
    for (let k = 0; k < M; k++) sum += (share[s * M + k] = Math.exp(like[s * M + k] - top));
    for (let k = 0; k < M; k++) share[s * M + k] /= sum;
  }
  const soft = softBits(share, profile, (one, zero) => Math.max(-MAX_SOFT, Math.min(MAX_SOFT, Math.log(one.sum / zero.sum))));
  return { soft, share, dec };
}

/** The simple soft bits: the strongest tone with the bit set against the strongest without it. */
function plainSoft(C, dec, gains, profile) {
  const { nSym, M } = profile;
  const share = new Float32Array(nSym * M);
  for (let s = 0; s < nSym; s++) {
    let sum = 0;
    for (let k = 0; k < M; k++) sum += (share[s * M + k] = C[s * M + k] / gains[k]);
    for (let k = 0; k < M; k++) share[s * M + k] /= sum;
  }
  return { soft: softBits(share, profile, (one, zero) => (one.max - zero.max) * 4), share, dec };
}

/** Soft value of every bit, from the shares of the tones that have it set and those that do not. */
function softBits(share, { nSym, M, bitsPerSym }, value) {
  const soft = new Float64Array(nSym * bitsPerSym);
  for (let s = 0; s < nSym; s++) {
    for (let b = 0; b < bitsPerSym; b++) {
      const one = { sum: 1e-300, max: 0 }, zero = { sum: 1e-300, max: 0 };
      for (let k = 0; k < M; k++) {
        const side = (k >> (bitsPerSym - 1 - b)) & 1 ? one : zero, v = share[s * M + k];
        side.sum += v;
        if (v > side.max) side.max = v;
      }
      soft[s * bitsPerSym + b] = value(one, zero);
    }
  }
  return soft;
}

/** Decodes the frame whose data starts at about `dataStart`. `ok` = the CRC is right. */
export function demodFskFrame(x, dataStart, profile) {
  const { sps, M, nSym } = profile;
  // Timing at the start and at the end; in between it moves evenly (the two clocks differ).
  const some = Math.min(nSym, 40);
  const first = findTiming(x, dataStart, 0, some, Math.max(2, Math.ceil(sps * 0.25)), profile);
  const last = first + findTiming(x, dataStart + first, nSym - some, nSym, Math.max(2, Math.ceil(sps * 0.15)), profile);
  const E = new Float64Array(nSym * M);
  for (let s = 0; s < nSym; s++) {
    symbolEnergies(x, dataStart + Math.round(first + ((last - first) * s) / (nSym - 1)) + s * sps, s, profile, E, s * M);
  }
  const { C, dec, gains } = equalize(E, profile);

  // Two ways to get soft bits. The plain one is better on FM at the edge of range, where the noise
  // jumps from symbol to symbol. The CRC tells which one was right.
  let bits = likelihoodSoft(C, dec, profile);
  let frame = unpackFrame(softToFrameBytes(bits.soft, profile));
  if (!frame.ok) {
    const plain = plainSoft(C, dec, gains, profile);
    const second = unpackFrame(softToFrameBytes(plain.soft, profile));
    if (second.ok) { frame = second; bits = plain; }
  }
  let clear = 0; // mean share of the strongest tone
  for (let s = 0; s < nSym; s++) clear += Math.max(...bits.share.subarray(s * M, s * M + M)) / nSym;
  return { ...frame, profile, dataStart, timing: [first, last], decisions: bits.dec, energies: bits.share, gains, quality: clear };
}
