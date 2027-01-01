// Turns a recording of a suite (signals.js) into numbers: what the radio did to the sound.
import { SR, speed } from '../../src/modem/profiles.js';
import { demodulate } from '../../src/modem/demodulator.js';
import { frameToSymbols } from '../../src/modem/frame.js';
import { recordingSnr } from '../../src/modem/linkquality.js';
import { fft, hann, psdDb, xcorr } from '../../src/dsp/fft.js';
import { marker, chirp, TWO_TONE, KEYUP, PROBE, probeEmpty } from './signals.js';

const dB = (p) => 10 * Math.log10(Math.max(p, 1e-14)); // power -> dB
const med = (a) => { const b = a.filter(Number.isFinite).sort((x, y) => x - y); return b.length ? b[b.length >> 1] : null; };
const r1 = (v) => (v == null || !Number.isFinite(v) ? null : +v.toFixed(1));
const power = (x) => { let s = 0; for (const v of x) s += v * v; return s / Math.max(1, x.length); };

/** Power of the sine at f (a full-scale sine reads 0.5), Hann windowed. */
function tonePower(x, f) {
  const w = hann(x.length);
  let re = 0, im = 0, sw = 0;
  for (let i = 0; i < x.length; i++) {
    const a = (2 * Math.PI * f * i) / SR;
    re += x[i] * w[i] * Math.cos(a); im -= x[i] * w[i] * Math.sin(a); sw += w[i];
  }
  return (2 * (re * re + im * im)) / (sw * sw);
}

/** Power left after removing the best-fitting sine at f: noise plus distortion. */
function residual(x, f) {
  let cc = 0, ss = 0, cs = 0, xc = 0, xs = 0;
  for (let i = 0; i < x.length; i++) {
    const a = (2 * Math.PI * f * i) / SR, c = Math.cos(a), s = Math.sin(a);
    cc += c * c; ss += s * s; cs += c * s; xc += x[i] * c; xs += x[i] * s;
  }
  const det = cc * ss - cs * cs, A = (xc * ss - xs * cs) / det, B = (xs * cc - xc * cs) / det;
  let e = 0;
  for (let i = 0; i < x.length; i++) { const a = (2 * Math.PI * f * i) / SR; e += (x[i] - A * Math.cos(a) - B * Math.sin(a)) ** 2; }
  return e / x.length;
}

/** Envelope of a matched filter, normalized so a perfect noiseless match reads 1. */
function matched(x, I, Q) {
  const L = I.length, a = xcorr(x, I), b = xcorr(x, Q);
  let e = 0;
  for (const v of I) e += v * v;
  const cum = new Float64Array(x.length + 1);
  for (let i = 0; i < x.length; i++) cum[i + 1] = cum[i] + x[i] * x[i];
  const y = new Float32Array(x.length);
  for (let i = 0; i + L <= x.length; i++) {
    const p = cum[i + L] - cum[i];
    if (p > 1e-7 * L) y[i] = Math.hypot(a[i], b[i]) / Math.sqrt(p * e);
  }
  return y;
}
function peakIn(y, a, b) {
  let at = -1, v = 0;
  for (let i = Math.max(0, Math.floor(a)); i < Math.min(y.length, b); i++) if (y[i] > v) { v = y[i]; at = i; }
  return { at, v };
}

/**
 * Finds where every press sits in the recording. `starts` are the press start times on the
 * sender's audio clock, so one shift explains all markers, even if some of them were lost.
 */
export function align(x, meta, starts) {
  const rho = matched(x, marker(), marker(true));
  const B = 80; // 10 ms bins
  const bins = new Float32Array(Math.ceil(x.length / B));
  rho.forEach((v, i) => { const k = (i / B) | 0; if (v > bins[k]) bins[k] = v; });
  const marks = meta.flatMap((p, i) => p.items.filter((t) => t.kind === 'marker').map((t) => ({ press: i, t: starts[i] - starts[0] + t.at })));
  let best = { s: 0, score: -1 };
  const lo = -Math.ceil((meta[0].sec * SR) / B);
  for (let s = lo; s < bins.length; s++) {
    let score = 0;
    for (const m of marks) {
      const k = s + Math.round((m.t * SR) / B);
      score += Math.max(bins[k - 2] ?? 0, bins[k - 1] ?? 0, bins[k] ?? 0, bins[k + 1] ?? 0, bins[k + 2] ?? 0);
    }
    if (score > best.score) best = { s, score };
  }
  const found = marks.map((m) => { const c = best.s * B + m.t * SR; return { ...m, ...peakIn(rho, c - 400, c + 400) }; });
  const good = found.filter((m) => m.v > 0.3);
  // Clock difference from the first and last good marker.
  let ppm = null;
  if (good.length > 1) {
    const a = good[0], b = good[good.length - 1];
    if (b.t - a.t > 5) ppm = ((b.at - a.at) / ((b.t - a.t) * SR) - 1) * 1e6;
  }
  const pos = meta.map((p, i) => {
    const g = good.find((m) => m.press === i);
    return g ? g.at - (g.t - (starts[i] - starts[0])) * SR : best.s * B + (starts[i] - starts[0]) * SR;
  });
  return { pos, found, heard: good.length, total: marks.length, ppm: r1(ppm) };
}

function analyzeTones(items, cut) {
  const of = (k) => items.filter((t) => t.kind === k);
  const res = {};
  const sil = cut(of('silence')[0], 0.3, 0.1);
  const psd = psdDb(sil, 1024);
  const binHz = SR / 1024;
  res.noiseDb = r1(dB(power(sil)) + 3);
  // Noise in a 200 ms Hann tone measurement at f, from the silent part (robust to hum lines).
  const noiseAt = (f, len) => 10 ** (med([...psd].slice(Math.max(1, Math.round((f - 60) / binHz)), Math.round((f + 60) / binHz) + 1)) / 10) * 0.5 * (1024 / len);
  res.hum = [50, 100, 150, 250].map((f) => ({ f, db: r1(dB(tonePower(sil, f)) + 3) }));
  res.response = of('step').map((t) => {
    const x = cut(t, 0.05, 0.02);
    const p = tonePower(x, t.f), np = noiseAt(t.f, x.length);
    const h = t.f * 2 < 3800 ? tonePower(x, 2 * t.f) : 0, h3 = t.f * 3 < 3800 ? tonePower(x, 3 * t.f) : 0;
    // SNR is scaled to a 3 kHz channel. A tone's own THD+N shows what appears only with signal.
    const density = (np * x.length) / SR;
    return { f: t.f, db: r1(dB(p) + 3), snr: r1(dB(p / (density * 3000 / 1.5))), thd: r1(dB((h + h3) / p)), purity: r1(dB(p / Math.max(residual(x, t.f), 1e-14))) };
  });
  const ref = Math.max(...res.response.map((v) => v.db));
  res.refDb = ref;
  for (const v of res.response) v.rel = r1(v.db - ref);
  const lv = of('level').map((t) => ({ in: t.db, out: r1(dB(tonePower(cut(t, 0.07, 0.03), 1000)) + 3), h3: r1(dB(tonePower(cut(t, 0.07, 0.03), 3000) / tonePower(cut(t, 0.07, 0.03), 1000))) }));
  const half = lv.length / 2;
  res.levels = lv.slice(0, half).map((u, i) => ({ in: u.in, up: u.out, down: lv[lv.length - 1 - i].out, h3: u.h3 }));
  res.twotone = of('twotone').map((t) => {
    const x = cut(t, 0.1, 0.05), [a, b] = TWO_TONE;
    const s = (tonePower(x, a) + tonePower(x, b)) / 2;
    return { in: t.db, imd3: r1(dB((tonePower(x, 2 * a - b) + tonePower(x, 2 * b - a)) / 2 / s)) };
  });
  // Echo: average matched-filter energy after the direct sound.
  const I = chirp(500, 2500, 0.1, 0.5), Q = chirp(500, 2500, 0.1, 0.5, true);
  const lags = [5, 10, 15, 20, 30, 40, 60, 80, 120];
  const acc = new Float64Array(lags.length);
  let n = 0;
  for (const t of of('echo')) {
    const x = cut(t, -0.05, -0.23);
    const a = xcorr(x, I), b = xcorr(x, Q);
    const env = a.map((v, i) => Math.hypot(v, b[i]));
    const pk = peakIn(env, 0, 0.1 * SR);
    if (pk.v <= 0) continue;
    lags.forEach((ms, k) => { const c = pk.at + ms * 8; acc[k] += (peakIn(env, c - 8, c + 9).v / pk.v) ** 2; });
    n++;
  }
  res.echo = lags.map((ms, k) => ({ ms, db: r1(n ? dB(acc[k] / n) : null) }));
  return res;
}

/**
 * Capacity probe. For each drive level: signal and SINAD (signal / (noise + distortion)) per
 * 200 Hz band, and the bit rate those SINADs allow with a realistic code (6 dB from Shannon).
 */
function analyzeProbe(items, cut) {
  const { n: N, kLo, kHi, periods, rms } = PROBE;
  const df = SR / N, GAP = 4;
  return rms.map((lv) => {
    const runs = items.filter((t) => t.kind === 'probe' && t.rms === lv);
    const S = new Float64Array(N), V = new Float64Array(N), E = new Float64Array(N);
    for (const t of runs) {
      const x = cut(t, N / SR - 0.01, -0.01); // 10 ms early: inside the settled, periodic part
      const Y = [];
      for (let p = 0; p < periods - 1; p++) {
        const re = Float64Array.from(x.subarray(p * N, (p + 1) * N)), im = new Float64Array(N);
        fft(re, im);
        Y.push({ re, im });
      }
      // Clock difference: a phase step per period that grows with frequency.
      let num = 0, den = 0;
      for (let k = kLo; k <= kHi; k++) {
        if (probeEmpty(k)) continue;
        let r = 0, i = 0;
        for (let p = 1; p < Y.length; p++) {
          r += Y[p].re[k] * Y[p - 1].re[k] + Y[p].im[k] * Y[p - 1].im[k];
          i += Y[p].im[k] * Y[p - 1].re[k] - Y[p].re[k] * Y[p - 1].im[k];
        }
        num += Math.hypot(r, i) * Math.atan2(i, r) * k;
        den += Math.hypot(r, i) * k * k;
      }
      const b = den ? num / den : 0;
      for (let k = kLo; k <= kHi; k++) {
        let mr = 0, mi = 0, e = 0;
        for (let p = 0; p < Y.length; p++) {
          const c = Math.cos(b * k * p), s = -Math.sin(b * k * p);
          mr += (Y[p].re[k] * c - Y[p].im[k] * s) / Y.length;
          mi += (Y[p].re[k] * s + Y[p].im[k] * c) / Y.length;
          e += (Y[p].re[k] ** 2 + Y[p].im[k] ** 2) / Y.length;
        }
        const m = mr * mr + mi * mi;
        const v = Math.max(0, (e - m) * (Y.length / (Y.length - 1)));
        S[k] += Math.max(0, m - v / Y.length) / runs.length;
        V[k] += v / runs.length;
        E[k] += e / runs.length;
      }
    }
    // Noise + distortion at k: the empty carriers around it.
    const bad = (k) => { let a = 0, c = 0; for (let j = k - 12; j <= k + 12; j++) if (j >= kLo && j <= kHi && probeEmpty(j)) { a += E[j]; c++; } return Math.max(a / c, 1e-9); };
    const rate = (lo, hi) => { let r = 0; for (let k = Math.max(kLo, Math.ceil(lo / df)); k <= Math.min(kHi, hi / df); k++) if (!probeEmpty(k)) r += df * Math.log2(1 + S[k] / bad(k) / GAP) * (8 / 7); return Math.round(r); };
    const bands = [];
    for (let f = 200; f < 3600; f += 200) {
      let s = 0, d = 0, v = 0, c = 0;
      for (let k = Math.ceil(f / df); k < (f + 200) / df; k++) if (k >= kLo && k <= kHi && !probeEmpty(k)) { s += S[k]; d += bad(k); v += V[k]; c++; }
      if (c) bands.push({ f, db: r1(dB(s / c)), snr: r1(dB(s / Math.max(v, 1e-9))), sinad: r1(dB(s / d)) });
    }
    return { rms: lv, bitrate: rate(200, 3700), bitrateTurboBand: rate(600, 2000), bitrateWide: rate(400, 2800), bands };
  });
}

function analyzeSteady(item, cut) {
  const x = cut(item, 0.3, 0.1), B = 400; // 50 ms
  const lev = [], ph = [];
  for (let i = 0; i + B <= x.length; i += B) {
    let re = 0, im = 0;
    for (let j = 0; j < B; j++) { const a = (2 * Math.PI * item.f * (i + j)) / SR; re += x[i + j] * Math.cos(a); im -= x[i + j] * Math.sin(a); }
    lev.push(dB((2 * (re * re + im * im)) / (B * B)) + 3);
    ph.push(Math.atan2(im, re));
  }
  const m = med(lev), d = [];
  for (let i = 1; i < ph.length; i++) { let v = ph[i] - ph[i - 1]; while (v > Math.PI) v -= 2 * Math.PI; while (v < -Math.PI) v += 2 * Math.PI; d.push(v); }
  const s = lev.slice().sort((a, b) => a - b);
  return {
    db: r1(m), p5: r1(s[Math.floor(s.length * 0.05)] - m), p95: r1(s[Math.floor(s.length * 0.95)] - m),
    startVsEnd: r1(med(lev.slice(-20)) - med(lev.slice(0, 20))),
    dropouts: lev.filter((v) => v < m - 10).length, blocks: lev.length,
    clockPpm: r1(-(med(d) / (2 * Math.PI * (B / SR)) / item.f) * 1e6),
  };
}

function analyzeKeyup(item, cut) {
  // The chirp's frequency at the moment it is first heard says how far in we are.
  const x = cut(item, 0, 0), W = 256, H = 80;
  const re = new Float64Array(W), im = new Float64Array(W), w = hann(W);
  let cutSec = null, openSec = null;
  const lv = [];
  for (let i = 0; i + W <= x.length; i += H) lv.push(power(x.subarray(i, i + W)));
  const loud = med(lv.slice(lv.length >> 1));
  let run = 0;
  for (let b = 0; b < lv.length; b++) {
    const i = b * H, t = (i + W / 2) / SR;
    if (openSec == null && lv[b] > loud * 0.03) openSec = t;
    const f = KEYUP.f0 + ((KEYUP.f1 - KEYUP.f0) * t) / KEYUP.sec;
    for (let j = 0; j < W; j++) { re[j] = x[i + j] * w[j]; im[j] = 0; }
    fft(re, im);
    let near = 0, all = 0;
    for (let k = 4; k < W / 2; k++) { const p = re[k] ** 2 + im[k] ** 2; all += p; if (Math.abs((k * SR) / W - f) < 100) near += p; }
    run = near > 0.6 * all && lv[b] > loud * 0.05 ? run + 1 : 0;
    if (run === 5) { cutSec = t - (4 * H) / SR; break; }
  }
  return { firstHeard: cutSec == null ? null : +cutSec.toFixed(2), opened: openSec == null ? null : +openSec.toFixed(2), gapMs: cutSec == null || openSec == null ? null : Math.max(0, Math.round((cutSec - openSec) * 1000)) };
}

function analyzeFrames(item, x, pos) {
  const p = speed(item.step);
  const a = Math.max(0, Math.round(pos + (item.at - 0.15) * SR));
  const seg = x.subarray(a, Math.max(a, Math.min(x.length, Math.round(pos + (item.at + item.sec + 0.15) * SR))));
  const d = demodulate(seg, p);
  const sent = item.frames.map((h) => Uint8Array.from(h.match(/../g).map((b) => parseInt(b, 16))));
  const id = (sent[0][0] << 8) | sent[0][1];
  const ok = new Set(d.frames.filter((f) => f.ok && f.msgId === id).map((f) => f.idx / p.blocks));
  // Values received wrong before error correction. Frames are matched by position.
  let err = 0, tot = 0;
  sent.forEach((bytes, i) => {
    const want = (0.15 + 0.4) * SR + i * p.frameLen;
    const f = d.frames.find((g) => g.profile === p && Math.abs(g.pos - want) < 0.1 * SR);
    if (!f) return;
    const t = frameToSymbols(bytes, p);
    t.forEach((v, s) => { err += f.decisions[s] !== v; });
    tot += t.length;
  });
  const snr = d.frames.map((f) => f.snr).filter((v) => v != null);
  return {
    id: p.name, sent: sent.length, ok: ok.size, lost: sent.map((_, i) => i).filter((i) => !ok.has(i)),
    ser: tot ? +((100 * err) / tot).toFixed(2) : null, bitsPerSec: Math.round(p.netBps),
    snr: r1(recordingSnr(seg, d, p)), snrMin: snr.length ? r1(Math.min(...snr)) : null,
    ...(item.need ? { need: item.need, delivered: ok.size * p.blocks >= item.need } : {}),
  };
}

export function analyze(x, meta, starts) {
  const al = align(x, meta, starts);
  const res = { heard: al.heard, markers: al.total, ppm: al.ppm, clipped: 0, presses: [] };
  for (const v of x) if (Math.abs(v) > 0.98) res.clipped++;
  meta.forEach((p, i) => {
    const cut = (t, a, b) => {
      const s = Math.round(al.pos[i] + (t.at + a) * SR), e = Math.round(al.pos[i] + (t.at + t.sec - b) * SR);
      const y = new Float32Array(e - s);
      for (let k = 0; k < y.length; k++) y[k] = x[s + k] ?? 0;
      return y;
    };
    const has = (k) => p.items.find((t) => t.kind === k);
    const o = { name: p.name, rho: al.found.filter((m) => m.press === i).map((m) => +m.v.toFixed(2)) };
    if (has('step')) o.tones = analyzeTones(p.items, cut);
    if (has('probe')) o.probe = analyzeProbe(p.items, cut);
    if (has('steady')) o.steady = analyzeSteady(has('steady'), cut);
    if (has('keyup')) o.keyup = analyzeKeyup(has('keyup'), cut);
    if (has('frames')) o.frames = analyzeFrames(has('frames'), x, al.pos[i]);
    res.presses.push(o);
  });
  return res;
}
