// Frozen copy of the receiver as it was before the Dec 2026 research round (classic soft
// metric only). Used only by tests/evalreal.html, ofdmsim.html and simdiag.html (?demod=legacy-demod)
// to compare old vs new on the same audio. Not used by the app.
// Receiver: find sync chirps, predict frames whose chirp was lost, then demodulate
// each frame (timing search, per-tone equalization, soft decisions, Viterbi, CRC).
import { xcorr } from '../dsp/fft.js';
import { SR } from './profiles.js';
import { chirpRef } from './modulator.js';
import { softToFrameBytes, unpackFrame } from './frame.js';

export const SYNC_THRESHOLD = 0.2;

/** Normalized, phase-independent chirp correlation (0..1) at every sample. */
export function syncCorrelation(x, profile) {
  const { I, Q, L } = chirpRef(profile);
  const cI = xcorr(x, I);
  const cQ = xcorr(x, Q);
  let tn = 0;
  for (let i = 0; i < L; i++) tn += I[i] * I[i];
  tn = Math.sqrt(tn);
  const N = x.length;
  const rho = new Float32Array(N);
  let e = 0;
  for (let k = 0; k < Math.min(L, N); k++) e += x[k] * x[k];
  for (let n = 0; n < N; n++) {
    if (n + L <= N && e > 1e-10) rho[n] = Math.sqrt(cI[n] * cI[n] + cQ[n] * cQ[n]) / (tn * Math.sqrt(e));
    const a = x[n];
    const b = n + L < N ? x[n + L] : 0;
    e = Math.max(0, e + b * b - a * a);
  }
  return rho;
}

function findPeaks(rho, threshold, minDist) {
  const cands = [];
  for (let n = 1; n < rho.length - 1; n++) {
    const v = rho[n];
    if (v > threshold && v >= rho[n - 1] && v > rho[n + 1]) cands.push(n);
  }
  cands.sort((a, b) => rho[b] - rho[a]);
  const accepted = [];
  for (const c of cands) if (accepted.every((a) => Math.abs(a - c) >= minDist)) accepted.push(c);
  return accepted.sort((a, b) => a - b);
}

const toneTableCache = new Map();
function toneTables(profile) {
  const key = `${profile.sps}:${profile.tones.join(',')}`;
  let t = toneTableCache.get(key);
  if (t) return t;
  const { sps, tones } = profile;
  t = tones.map((f) => {
    const c = new Float32Array(sps);
    const s = new Float32Array(sps);
    for (let n = 0; n < sps; n++) {
      c[n] = Math.cos((2 * Math.PI * f * n) / SR);
      s[n] = Math.sin((2 * Math.PI * f * n) / SR);
    }
    return { c, s };
  });
  toneTableCache.set(key, t);
  return t;
}

/** Energy of every tone in one symbol window starting at `start`. */
function symbolEnergies(x, start, profile, tabs, out, offset, sym = 0) {
  const { sps, M } = profile;
  const G = profile.hop ?? 1;
  const g = sym % G;
  for (let k = 0; k < M; k++) {
    const { c, s } = tabs[k * G + g];
    let re = 0, im = 0;
    for (let n = 0; n < sps; n++) {
      const j = start + n;
      const v = j >= 0 && j < x.length ? x[j] : 0;
      re += v * c[n];
      im += v * s[n];
    }
    out[offset + k] = re * re + im * im;
  }
}

/** How "clean" symbols look at a given timing: mean of (strongest tone / all tones). */
function timingMetric(x, start, profile, tabs, symFrom, symTo) {
  const { sps, M } = profile;
  const e = new Float64Array(M);
  let acc = 0;
  for (let s = symFrom; s < symTo; s++) {
    symbolEnergies(x, start + s * sps, profile, tabs, e, 0, s);
    let mx = 0, tot = 1e-12;
    for (let k = 0; k < M; k++) {
      tot += e[k];
      if (e[k] > mx) mx = e[k];
    }
    acc += mx / tot;
  }
  return acc / Math.max(1, symTo - symFrom);
}

function searchTiming(x, nominal, profile, tabs, symFrom, symTo, R) {
  let best = -1, bestOff = 0;
  for (let off = -R; off <= R; off++) {
    const m = timingMetric(x, nominal + off, profile, tabs, symFrom, symTo);
    if (m > best) {
      best = m;
      bestOff = off;
    }
  }
  return { off: bestOff, metric: best };
}

/** Demodulates one frame whose data section nominally starts at `dataStart`. */
/** Longest echo the receiver learns and cancels (ms). */
export const ECHO_MS = 60;

export function demodFrame(x, dataStart, profile) {
  const { sps, M, nSym, bitsPerSym } = profile;
  const tabs = toneTables(profile);
  const W = Math.min(nSym, 40);
  const R = Math.max(2, Math.ceil(sps * 0.25));

  // Timing at the start and at the end of the frame; interpolating between them
  // tracks clock mismatch between the two devices.
  const t0 = searchTiming(x, dataStart, profile, tabs, 0, W, R);
  const t1 = searchTiming(x, dataStart + t0.off, profile, tabs, nSym - W, nSym, Math.max(2, Math.ceil(sps * 0.15)));
  const off0 = t0.off;
  const off1 = t0.off + t1.off;

  const E = new Float64Array(nSym * M);
  for (let s = 0; s < nSym; s++) {
    const shift = Math.round(off0 + ((off1 - off0) * s) / Math.max(1, nSym - 1));
    symbolEnergies(x, dataStart + shift + s * sps, profile, tabs, E, s * M, s);
  }

  // Per-tone gain equalization (the radio's audio response is not flat) and echo
  // cancelling (rooms and radio filters smear each tone into the next symbols),
  // both learned from the data itself (decision-directed).
  //   E[s][k] ≈ g_k · (P_s·[k = d_s] + Σ_j a_j · P_{s-j}·[k = d_{s-j}]) + noise
  const G = profile.hop ?? 1;
  // Echo cancelling only helps with many tones: with 4 a wrong decision feeds back.
  const J = M < 8 ? 0 : Math.min(32, Math.ceil(((profile.echoMs ?? ECHO_MS) / 1000) * SR / sps));
  const echo = new Float64Array(J + 1); // a_j, relative echo power j symbols later
  const gains = new Float64Array(M).fill(1);
  const dec = new Uint8Array(nSym);
  const P = new Float64Array(nSym); // equalized power of each decided symbol
  const C = Float64Array.from(E); // echo-cleaned energies
  const clean = () => {
    for (let s = 0; s < nSym; s++) {
      for (let k = 0; k < M; k++) C[s * M + k] = E[s * M + k];
      for (let j = G; j <= J && j <= s; j += G) {
        if (!echo[j]) continue;
        const k = dec[s - j];
        C[s * M + k] -= gains[k] * echo[j] * P[s - j];
      }
      for (let k = 0; k < M; k++) if (C[s * M + k] < 0) C[s * M + k] = 0;
    }
  };
  for (let iter = 0; iter < 5; iter++) {
    for (let s = 0; s < nSym; s++) {
      let bk = 0, bv = -1;
      for (let k = 0; k < M; k++) {
        const v = C[s * M + k] / gains[k];
        if (v > bv) {
          bv = v;
          bk = k;
        }
      }
      dec[s] = bk;
      P[s] = bv;
    }
    const sum = new Float64Array(M);
    const cnt = new Uint32Array(M);
    for (let s = 0; s < nSym; s++) {
      sum[dec[s]] += C[s * M + dec[s]];
      cnt[dec[s]]++;
    }
    const valid = [];
    for (let k = 0; k < M; k++) if (cnt[k] >= 2) valid.push(sum[k] / cnt[k]);
    valid.sort((a, b) => a - b);
    const med = valid.length ? valid[valid.length >> 1] : 1;
    for (let k = 0; k < M; k++) gains[k] = cnt[k] >= 2 ? sum[k] / cnt[k] : med;
    for (let s = 0; s < nSym; s++) P[s] = E[s * M + dec[s]] / gains[dec[s]];
    if (J && iter < 4) {
      // Noise floor: equalized energy in bins no recent symbol used.
      let nf = 0, nn = 0;
      for (let s = J; s < nSym; s++) {
        for (let k = 0; k < M; k++) {
          let used = k === dec[s];
          for (let j = G; j <= J && !used; j += G) used = dec[s - j] === k;
          if (!used) { nf += E[s * M + k] / gains[k]; nn++; }
        }
      }
      nf = nn ? nf / nn : 0;
      // a_j: energy found at the tone of symbol s-j (when it differs from the current
      // one and from the symbols in between), relative to that symbol's power.
      for (let j = G; j <= J; j += G) {
        let num = 0, den = 0;
        for (let s = j; s < nSym; s++) {
          const k = dec[s - j];
          let clash = k === dec[s];
          for (let i = G; i < j && !clash; i += G) clash = dec[s - i] === k;
          if (clash) continue;
          num += Math.max(0, E[s * M + k] / gains[k] - nf);
          den += P[s - j];
        }
        echo[j] = den > 0 ? Math.min(0.9, num / den) : 0;
      }
      clean();
    }
  }
  let gmax = 0;
  for (let k = 0; k < M; k++) gmax = Math.max(gmax, gains[k]);
  for (let k = 0; k < M; k++) gains[k] = Math.max(gains[k] / gmax, 1e-3);
  for (let i = 0; i < E.length; i++) E[i] = C[i];

  // Soft bits (max-log approximation) from equalized, per-symbol-normalized energies.
  const soft = new Float64Array(nSym * bitsPerSym);
  const norm = new Float32Array(nSym * M);
  let quality = 0;
  for (let s = 0; s < nSym; s++) {
    let tot = 1e-12, mx = 0;
    for (let k = 0; k < M; k++) {
      const v = E[s * M + k] / gains[k];
      norm[s * M + k] = v;
      tot += v;
      if (v > mx) mx = v;
    }
    quality += mx / tot;
    for (let k = 0; k < M; k++) norm[s * M + k] /= tot;
    for (let b = 0; b < bitsPerSym; b++) {
      let m1 = 0, m0 = 0;
      const shift = bitsPerSym - 1 - b;
      for (let k = 0; k < M; k++) {
        const v = norm[s * M + k];
        if ((k >> shift) & 1) {
          if (v > m1) m1 = v;
        } else if (v > m0) m0 = v;
      }
      soft[s * bitsPerSym + b] = (m1 - m0) * 4;
    }
  }

  const frame = unpackFrame(softToFrameBytes(soft, profile));
  return {
    ...frame,
    ok: frame.crcOk,
    dataStart,
    timing: [off0, off1],
    decisions: dec,
    energies: norm,
    gains,
    echo,
    quality: quality / nSym,
    soft,
  };
}

/**
 * Decodes every frame found in x.
 * Returns { frames: [...], rho, peaks, period }.
 */
export function demodulate(x, profile, { threshold = SYNC_THRESHOLD } = {}) {
  const { frameLen, chirpLen } = profile;
  const rho = syncCorrelation(x, profile);
  const peaks = findPeaks(rho, threshold, Math.round(frameLen * 0.6));

  // Estimate the true frame period (it differs from nominal if clocks differ).
  const est = [];
  for (let i = 1; i < peaks.length; i++) {
    const d = peaks[i] - peaks[i - 1];
    const m = Math.round(d / frameLen);
    if (m >= 1 && Math.abs(d - m * frameLen) < 0.01 * m * frameLen + 30) est.push(d / m);
  }
  est.sort((a, b) => a - b);
  const period = est.length ? est[est.length >> 1] : frameLen;

  // Slots: detected chirps, plus predicted ones for frames whose chirp was lost.
  const slots = peaks.map((p) => ({ pos: p, kind: 'sync', rho: rho[p] }));
  for (let i = 1; i < peaks.length; i++) {
    const a = peaks[i - 1];
    const b = peaks[i];
    const m = Math.round((b - a) / period);
    for (let j = 1; j < m; j++) slots.push({ pos: Math.round(a + ((b - a) * j) / m), kind: 'gap' });
  }
  if (peaks.length) {
    for (let j = 1; j <= 3; j++) {
      const p = Math.round(peaks[0] - j * period);
      if (p + chirpLen >= 0) slots.push({ pos: p, kind: 'extra' });
      const q = Math.round(peaks[peaks.length - 1] + j * period);
      if (q + frameLen <= x.length + profile.sps) slots.push({ pos: q, kind: 'extra' });
    }
  }
  slots.sort((a, b) => a.pos - b.pos);

  const frames = [];
  const seen = new Set();
  for (const slot of slots) {
    const r = demodFrame(x, slot.pos + chirpLen, profile);
    const key = r.ok ? `${r.msgId}:${r.idx}` : null;
    if (slot.kind === 'extra' && !r.ok) continue; // speculative and failed: nothing there
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    frames.push({ ...r, pos: slot.pos, kind: slot.kind, rho: slot.rho ?? rho[Math.max(0, slot.pos)] ?? 0 });
  }

  // A weak sync hit that failed CRC and does not sit on the frame grid of the
  // good frames is a false detection (data tones that partly match the chirp).
  const good = frames.filter((f) => f.ok).map((f) => f.pos);
  const onGrid = (pos) => good.some((g) => {
    const d = Math.abs(pos - g);
    const m = Math.round(d / period);
    return m > 0 && Math.abs(d - m * period) < 0.01 * m * period + 40;
  });
  const kept = frames.filter((f) => f.ok || !good.length || f.rho >= 0.4 || onGrid(f.pos));
  return { frames: kept, rho, peaks, period };
}
export const ML = {};
