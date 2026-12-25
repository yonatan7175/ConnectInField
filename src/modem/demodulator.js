// Receiver: find sync chirps, predict frames whose chirp was lost, then demodulate
// each frame (timing search, per-tone equalization, soft decisions, Viterbi, CRC).
import { xcorr } from '../dsp/fft.js';
import { SR } from './profiles.js';
import { chirpRef } from './modulator.js';
import { softToFrameBytes, unpackFrame } from './frame.js';
import { ofdmDemodFrame } from './ofdm.js';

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

export function findPeaks(rho, threshold, minDist) {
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

/**
 * Tunables of the soft metric, chosen with tests/evalreal.html (real recordings) and
 * tests/simdiag.html (simulated FM); both can override them with ?ml={...}.
 */
export const ML = { etaFloor: 0.2, etaPeak: true, etaW: 2, localA: 0, envMs: 50, blank: 0.02, wEnv: 2, fSmooth: 2, mlDec: true, passes: 3, medianN: true, aFloor: 1e-4, muteBelow: 0.15, clip: 20, preferClassic: false };

function lnI0(x) {
  if (x < 3.75) {
    const t = (x / 3.75) ** 2;
    return Math.log(1 + t * (3.5156229 + t * (3.0899424 + t * (1.2067492 + t * (0.2659732 + t * (0.0360768 + t * 0.0045813))))));
  }
  return x - 0.5 * Math.log(2 * Math.PI * x) + Math.log1p(1 / (8 * x));
}

/**
 * A channel's frequency response is smooth: average per-tone estimates over ±w
 * neighbouring tones (geometric mean, weighted by how many observations each has).
 */
function smoothTones(v, cnt, w) {
  if (!w) return v;
  const o = new Float64Array(v.length);
  for (let t = 0; t < v.length; t++) {
    let a = 0, n = 0;
    for (let d = -w; d <= w; d++) {
      const u = t + d;
      if (u < 0 || u >= v.length || !(v[u] > 0)) continue;
      const wt = (cnt ? cnt[u] + 1 : 1) / (1 + Math.abs(d));
      a += wt * Math.log(v[u]);
      n += wt;
    }
    o[t] = n ? Math.exp(a / n) : v[t];
  }
  return o;
}

/** The original soft metric: max-log on per-symbol-normalized, gain-equalized energies. */
function classicSoft(C, gains, nSym, M, bitsPerSym) {
  const soft = new Float64Array(nSym * bitsPerSym);
  const norm = new Float32Array(nSym * M);
  let quality = 0;
  for (let s = 0; s < nSym; s++) {
    let tot = 1e-12, mx = 0;
    for (let k = 0; k < M; k++) {
      const v = C[s * M + k] / gains[k];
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
        if ((k >> shift) & 1) { if (v > m1) m1 = v; } else if (v > m0) m0 = v;
      }
      soft[s * bitsPerSym + b] = (m1 - m0) * 4;
    }
  }
  return { soft, norm, quality: quality / nSym };
}

/** ML soft bits from (echo-cleaned) tone energies C[s·M + k]; see demodFrame. */
export function mlSoft(C, nSym, M, G, bitsPerSym, dec0, baud, tones = null) {
  const T = M * G; // physical tones
  const tone = (s, k) => k * G + (s % G);
  const dec = Uint8Array.from(dec0);
  const N = new Float64Array(T), h = new Float64Array(T);
  const eta = new Float64Array(nSym), A = new Float64Array(nSym);
  const W = Math.max(1, Math.round((ML.envMs / 1000) * baud)); // envelope smoothing
  const smooth = (v, w) => {
    const o = new Float64Array(v.length);
    let acc = 0, lo = 0, hi = -1;
    for (let s = 0; s < v.length; s++) {
      while (hi < Math.min(v.length - 1, s + w)) acc += v[++hi];
      while (lo < s - w) acc -= v[lo++];
      o[s] = acc / (hi - lo + 1);
    }
    return o;
  };
  const ll = new Float64Array(nSym * M);
  for (let pass = 0; pass < ML.passes; pass++) {
    // 1. Noise per tone: energy in the bins not carrying the symbol.
    N.fill(0);
    const nc = new Uint32Array(T);
    // Median, not mean: FM clicks and gunshots are rare but huge, and would make every
    // tone's noise estimate depend on which bursts it happened to see. For |noise|²
    // (exponential), median = ln 2 · mean.
    const lists = ML.medianN ? Array.from({ length: T }, () => []) : null;
    for (let s = 0; s < nSym; s++) for (let k = 0; k < M; k++) if (k !== dec[s]) {
      const t = tone(s, k);
      if (lists) lists[t].push(C[s * M + k]); else N[t] += C[s * M + k];
      nc[t]++;
    }
    if (lists) for (let t = 0; t < T; t++) if (nc[t]) { const l = lists[t].sort((a, b) => a - b); N[t] = (l[l.length >> 1] * nc[t]) / Math.LN2; }
    let nmean = 0, nn = 0;
    for (let t = 0; t < T; t++) if (nc[t]) { N[t] /= nc[t]; nmean += N[t]; nn++; }
    nmean = nn ? nmean / nn : 1e-12;
    for (let t = 0; t < T; t++) N[t] = nc[t] ? Math.max(N[t], 1e-3 * nmean) : nmean;
    N.set(smoothTones(N, nc, ML.fSmooth));
    // 2. Noise bursts: per-symbol noise relative to the usual level, smoothed a little.
    for (let s = 0; s < nSym; s++) {
      let a = 0;
      for (let k = 0; k < M; k++) if (k !== dec[s]) a += C[s * M + k] / N[tone(s, k)];
      eta[s] = a / (M - 1);
    }
    // A burst can hit a single symbol: never let smoothing hide it.
    const etaS = smooth(eta, ML.etaW);
    for (let s = 0; s < nSym; s++) etaS[s] = Math.max(etaS[s], ML.etaPeak ? eta[s] : 0, ML.etaFloor);
    // 3. Tone gains and the amplitude envelope (two rounds of alternating estimates).
    A.fill(1);
    for (let r = 0; r < 2; r++) {
      h.fill(0);
      const den = new Float64Array(T);
      for (let s = 0; s < nSym; s++) {
        const t = tone(s, dec[s]);
        const w = ML.wEnv ? 1 / etaS[s] ** ML.wEnv : 1;
        h[t] += w * Math.max(0, C[s * M + dec[s]] - N[t] * etaS[s]) * A[s];
        den[t] += w * A[s] * A[s];
      }
      const seen = [];
      for (let t = 0; t < T; t++) if (den[t] > 0) { h[t] /= den[t]; seen.push(t); }
      // Tones never chosen (very weak, or unused in this frame): nearest seen neighbour.
      for (let t = 0; t < T; t++) {
        if (den[t] > 0) continue;
        let best = -1;
        for (const u of seen) if (best < 0 || Math.abs(u - t) < Math.abs(best - t)) best = u;
        h[t] = best >= 0 ? h[best] : nmean;
      }
      for (let t = 0; t < T; t++) h[t] = Math.max(h[t], 1e-3 * nmean);
      h.set(smoothTones(h, den, ML.fSmooth));
      const a = new Float64Array(nSym);
      for (let s = 0; s < nSym; s++) {
        const t = tone(s, dec[s]);
        a[s] = Math.max(0, C[s * M + dec[s]] - N[t] * etaS[s]) / h[t];
      }
      // Noisy symbols (bursts) count less in the envelope, so a gunshot does not make
      // the receiver expect a loud signal in the symbols around it.
      let As;
      if (ML.wEnv) {
        const w = new Float64Array(nSym), aw = new Float64Array(nSym);
        for (let s = 0; s < nSym; s++) { w[s] = 1 / etaS[s] ** ML.wEnv; aw[s] = a[s] * w[s]; }
        const sw = smooth(w, W), saw = smooth(aw, W);
        As = saw.map((v, s) => v / sw[s]);
      } else As = smooth(a, W);
      // Excess energy of the symbol as a whole (whatever tone it is on): drops to 0 at
      // once in a dropout, where the smoothed envelope would still expect a signal.
      let hm = 0;
      for (let t = 0; t < T; t++) hm += h[t] / T;
      for (let s = 0; s < nSym; s++) {
        let ex = 0;
        for (let k = 0; k < M; k++) ex += C[s * M + k] - N[tone(s, k)] * etaS[s];
        A[s] = Math.max(ML.localA ? Math.min(As[s], (ML.localA * Math.max(0, ex)) / hm) : As[s], ML.aFloor);
      }
    }
    // Muted symbols (squelch closed, dropout): far less energy than even the noise
    // floor. They carry no information: confidence 0 for every tone.
    const muted = new Uint8Array(nSym);
    for (let s = 0; s < nSym; s++) {
      let e = 0, n = 0;
      for (let k = 0; k < M; k++) { e += C[s * M + k]; n += N[tone(s, k)]; }
      muted[s] = e < ML.muteBelow * n ? 1 : 0;
    }
    // 4. Log-likelihoods and decisions.
    const lb = Math.log(ML.blank || 1e-9), l1b = Math.log1p(-(ML.blank || 0)), lb1 = lb - l1b;
    for (let s = 0; s < nSym; s++) {
      let bk = 0, bv = -Infinity;
      for (let k = 0; k < M; k++) {
        const t = tone(s, k);
        const S = h[t] * A[s];
        const Nn = N[t] * etaS[s];
        let v = muted[s] ? 0 : lnI0((2 * Math.sqrt(Math.max(0, C[s * M + k]) * S)) / Nn) - S / Nn;
        // Mixture with a "blank" symbol (no signal at all: dropout, squelch) of prior
        // probability ε: caps the confidence a noise-only symbol can produce.
        if (ML.blank) v = v > lb1 ? v + Math.log1p(Math.exp(lb - v - l1b)) + l1b : lb + Math.log1p(Math.exp(v + l1b - lb));
        ll[s * M + k] = v;
        if (v > bv) { bv = v; bk = k; }
      }
      if (ML.mlDec) dec[s] = bk;
    }
  }
  // Bit LLRs (log-sum-exp over the tones with the bit set / clear) and posteriors.
  const soft = new Float64Array(nSym * bitsPerSym);
  const post = new Float32Array(nSym * M);
  let quality = 0;
  for (let s = 0; s < nSym; s++) {
    let mx = -Infinity;
    for (let k = 0; k < M; k++) mx = Math.max(mx, ll[s * M + k]);
    let tot = 0;
    for (let k = 0; k < M; k++) tot += (post[s * M + k] = Math.exp(ll[s * M + k] - mx));
    let pm = 0;
    for (let k = 0; k < M; k++) { post[s * M + k] /= tot; pm = Math.max(pm, post[s * M + k]); }
    quality += pm;
    for (let b = 0; b < bitsPerSym; b++) {
      const shift = bitsPerSym - 1 - b;
      let p1 = 1e-300, p0 = 1e-300;
      for (let k = 0; k < M; k++) {
        if ((k >> shift) & 1) p1 += post[s * M + k];
        else p0 += post[s * M + k];
      }
      soft[s * bitsPerSym + b] = Math.max(-ML.clip, Math.min(ML.clip, Math.log(p1 / p0)));
    }
  }
  // Link quality on a scale shared by all profiles (see linkquality.js): C/N0 per tone =
  // (signal / noise energy in the tone's bin) × bin width; geometric mean over 600–2000 Hz.
  let lsum = 0, ln = 0, am = 0, em = 0, live = 0;
  const mutedFinal = new Uint8Array(nSym);
  for (let s = 0; s < nSym; s++) {
    let e = 0, n = 0;
    for (let k = 0; k < M; k++) { e += C[s * M + k]; n += N[tone(s, k)]; }
    mutedFinal[s] = e < ML.muteBelow * n ? 1 : 0;
    if (!mutedFinal[s]) { am += A[s]; live++; }
  }
  const etaL = new Float64Array(nSym);
  for (let s = 0; s < nSym; s++) {
    let a = 0;
    for (let k = 0; k < M; k++) if (k !== dec[s]) a += C[s * M + k] / N[tone(s, k)];
    etaL[s] = Math.max(0.05, a / (M - 1));
    if (!mutedFinal[s]) em += etaL[s];
  }
  am /= Math.max(1, live);
  em /= Math.max(1, live);
  for (let t = 0; t < T; t++) {
    if (tones && (tones[t] < 600 || tones[t] > 2000)) continue;
    lsum += Math.log10((h[t] * am) / (N[t] * em) * baud);
    ln++;
  }
  const link = { cn0: ln ? 10 * (lsum / ln) : null, muted: (nSym - live) / nSym };
  if (ML.debug) ML.last = { h: Array.from(h), N: Array.from(N), eta: Array.from(eta), A: Array.from(A), ll: Array.from(ll), C: Array.from(C) }; // tests/mldbg.html
  return { soft, post, quality: quality / nSym, dec, link };
}

/** Demodulates one frame whose data section nominally starts at `dataStart`. */
/** Longest echo the receiver learns and cancels (ms). */
export const ECHO_MS = 60;

export function demodFrame(x, dataStart, profile) {
  if (profile.kind === 'ofdm') return ofdmDemodFrame(x, dataStart, profile);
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

  // Soft output: maximum-likelihood metric for non-coherent FSK (Proakis ch. 4.5).
  // Model for symbol s at tone bin t: C = |signal + noise|², with expected signal power
  // h_t·A_s (tone gain × slow amplitude envelope: fading, dropouts) and noise power
  // N_t·η_s (per-tone noise colour × per-symbol noise bursts: clicks, gunfire). Then
  //   ℓ_t = ln I0(2√(C·S)/N) − S/N   is the log-likelihood that the tone carries the symbol.
  // Unlike dividing by the tone gain, this never amplifies the noise of weak tones, and
  // symbols hit by a fade or a burst come out with low confidence instead of wrong bits.
  const ml = mlSoft(C, nSym, M, G, bitsPerSym, dec, profile.baud, profile.tones);
  let { soft, post: norm, quality } = ml;
  let frame = unpackFrame(softToFrameBytes(soft, profile));
  let metric = 'ml';
  if (frame.crcOk) dec.set(ml.dec);
  else {
    // Decoding diversity: if the ML metric fails, try the classic per-symbol-normalized
    // metric (better on FM at the edge of range, where noise jumps from symbol to symbol).
    // CRC-32 tells which attempt is right (false pass ≈ 1 in 4·10⁹).
    const cl = classicSoft(C, gains, nSym, M, bitsPerSym);
    const f2 = unpackFrame(softToFrameBytes(cl.soft, profile));
    if (f2.crcOk || ML.preferClassic) {
      frame = f2;
      soft = cl.soft;
      norm = cl.norm;
      quality = cl.quality;
      metric = 'classic';
    } else dec.set(ml.dec);
  }
  return {
    ...frame,
    ok: frame.crcOk,
    dataStart,
    timing: [off0, off1],
    decisions: dec,
    energies: norm,
    gains,
    echo,
    quality,
    soft,
    metric,
    link: ml.link,
  };
}

/**
 * Decodes every frame found in x.
 * Returns { frames: [...], rho, peaks, period }. `rho`: syncCorrelation(x, profile) if already known.
 */
export function demodulate(x, profile, { threshold = SYNC_THRESHOLD, rho = syncCorrelation(x, profile) } = {}) {
  const { frameLen, chirpLen } = profile;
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
