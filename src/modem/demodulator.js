// Finds the frames in a recording: every frame starts with a known sweep (chirp). Decoding a
// frame that was found is done in fsk-demod.js and ofdm-demod.js.
import { xcorr } from '../dsp/fft.js';
import { SPEEDS } from './profiles.js';
import { syncRef } from './modulator.js';
import { demodFskFrame } from './fsk-demod.js';
import { demodOfdmFrame } from './ofdm-demod.js';

export const SYNC_THRESHOLD = 0.2;

/** How much the sound at every sample looks like the start of this profile's frames (0..1). */
export function syncCorrelation(x, profile) {
  const { I, Q, L } = syncRef(profile);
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

const OFDM_ANY = SPEEDS.find((p) => p.kind === 'ofdm'); // they all start the same way

/**
 * Decodes every OFDM frame in x, whatever its speed. A frame that is not all there yet is left
 * for the next call, which should get the sound from `next` on.
 */
export function ofdmFrames(x) {
  const rho = syncCorrelation(x, OFDM_ANY);
  const frames = [];
  let busy = 0; // end of the last good frame: whatever looks like a start inside it is not one
  let next = Math.max(0, x.length - OFDM_ANY.frameLen);
  for (const pos of findPeaks(rho, SYNC_THRESHOLD, 400)) {
    if (pos < busy) continue;
    const f = demodOfdmFrame(x, pos);
    if (f?.waiting) {
      next = pos;
      break;
    }
    if (!f) continue; // not a frame
    if (f.ok) busy = pos + f.profile.frameLen - 400;
    frames.push({ ...f, kind: 'sync', rho: rho[pos] });
  }
  return { frames, rho, next: Math.max(0, next - 160), peaks: frames.map((f) => f.pos) }; // 20 ms to spare
}

/**
 * Decodes every frame found in x.
 * Returns { frames: [...], rho, peaks }. `rho`: syncCorrelation(x, profile) if already known.
 */
export function demodulate(x, profile, { threshold = SYNC_THRESHOLD, rho = syncCorrelation(x, profile) } = {}) {
  if (profile.kind === 'ofdm') return ofdmFrames(x);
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
    const r = demodFskFrame(x, slot.pos + chirpLen, profile);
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
  return { frames: kept, rho, peaks };
}
