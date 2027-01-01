// Simulated path: sender phone -> (cable | air) -> radio TX -> VHF FM link -> radio RX -> receiver phone.
//
// FM behaviour that matters here: the receiver's limiter keeps the audio level
// constant, so a weaker signal does not get quieter; it gets noisier. Below
// the FM threshold (about 10 dB carrier-to-noise), "clicks" appear and multiply fast.
// Even lower, the squelch closes and the audio goes silent.
import { Rng } from '../dsp/rng.js';
import { bandpass, design } from '../dsp/filters.js';
import { fftConvolve } from '../dsp/fft.js';
import { resampleLinear } from '../dsp/audio-utils.js';
import { SR, AMP } from '../modem/profiles.js';
import { makeBackground } from './noise.js';

export const FM_THRESHOLD_DB = 10;
export const SQUELCH_DB = 4;
const BLOCK = 8; // channel state (fading, noise level) is updated every 1 ms
const TONE_RMS = AMP / Math.SQRT2; // level of a tone we send: noise levels are relative to it

export const DEFAULT_PARAMS = {
  seed: 1,
  // distance
  rangeKm: 3,
  amplifier: false,
  terrainLoss: 0,
  // fading
  doppler: 0.5,
  kFactor: 6,
  // background noise at the sender's microphone
  bgType: 'none',
  bgLevel: -20,
  // radio audio path
  lowCut: 300,
  highCut: 3000,
  tilt: 0,
  squelch: true,
  pttDelayMs: 250,
  // interference & loss
  dropoutRate: 0,
  dropoutMs: 300,
  impulseRate: 0,
  humLevel: -60,
  interfLevel: -60,
  interfFreq: 1400,
  // phone <-> radio
  coupling: 'cable',
  reverbDb: -25,
  txGainDb: 0,
  rxGainDb: 0,
  clockPpm: 0,
};

/** Mean carrier-to-noise ratio (dB) at the receiver from the distance model. */
export function rangeToCnr(p) {
  // Calibrated to the 624's quoted ranges: at 8 km (2 W) or 20 km (15 W)
  // the link sits just above the FM threshold. Path-loss exponent 3.5 is typical
  // for ground-level VHF over rough terrain.
  const rNom = p.amplifier ? 20 : 8;
  return 12 + 35 * Math.log10(rNom / Math.max(0.05, p.rangeKm)) - p.terrainLoss;
}

/** Audio SNR (dB) after FM demodulation for a given CNR. */
export function audioSnr(cnrDb) {
  return Math.min(40, cnrDb + 8);
}

function erfc(x) {
  const t = 1 / (1 + 0.3275911 * x);
  const y = t * (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  return y * Math.exp(-x * x);
}

/** FM threshold "click" rate (clicks per second), Rice's formula for ~16 kHz IF bandwidth. */
export function clickRate(cnrDb) {
  return 4600 * erfc(Math.sqrt(Math.pow(10, cnrDb / 10)));
}

function rms(x) {
  let e = 0;
  for (let i = 0; i < x.length; i++) e += x[i] * x[i];
  return Math.sqrt(e / Math.max(1, x.length));
}

/** Complex fading gain |h(t)| sampled every BLOCK samples (Rician, sum-of-sinusoids). */
function fadingTrace(nb, p, rng) {
  const g = new Float32Array(nb).fill(1);
  if (p.doppler <= 0) return g;
  const K = Math.pow(10, p.kFactor / 10);
  const los = Math.sqrt(K / (K + 1));
  const sc = Math.sqrt(1 / (K + 1));
  const P = 16;
  const fr = [], ph = [];
  for (let i = 0; i < P; i++) {
    const a = (2 * Math.PI * (i + rng.uniform())) / P;
    fr.push(p.doppler * Math.cos(a));
    ph.push(rng.uniform() * 2 * Math.PI);
  }
  const dt = BLOCK / SR;
  for (let b = 0; b < nb; b++) {
    const t = b * dt;
    let re = 0, im = 0;
    for (let i = 0; i < P; i++) {
      const a = 2 * Math.PI * fr[i] * t + ph[i];
      re += Math.cos(a);
      im += Math.sin(a);
    }
    re = los + (sc * re) / Math.sqrt(P);
    im = (sc * im) / Math.sqrt(P);
    g[b] = Math.sqrt(re * re + im * im);
  }
  return g;
}

/**
 * Runs tx (Float32Array at SR) through the channel.
 * Returns the received audio plus traces for plotting.
 */
export function simulate(tx, p) {
  const rng = new Rng(p.seed >>> 0);
  const pre = Math.round(0.4 * SR);
  const post = Math.round(0.4 * SR);
  const N = pre + tx.length + post;
  const lo = p.lowCut;
  const hi = Math.min(p.highCut, SR / 2 - 50);

  const txAligned = new Float32Array(N);
  txAligned.set(tx, pre);
  let x = Float32Array.from(txAligned);

  // 1. Background noise at the sender's microphone.
  if (p.bgType !== 'none') {
    const bg = makeBackground(p.bgType, N, SR, rng);
    const a = TONE_RMS * Math.pow(10, p.bgLevel / 20);
    for (let i = 0; i < N; i++) x[i] += a * bg[i];
  }

  // 2. Acoustic coupling: phone speaker held to the handset microphone.
  if (p.coupling === 'air') {
    // Calibrated on a real laptop speaker → iPhone mic recording at ~1 m (Dec 2026):
    // no bass, highs fall off above ~2 kHz, and a dense echo that starts ~1 ms after
    // the direct sound at about reverbDb (per ms of delay) and decays by ~10 dB per 25 ms.
    design('highpass', SR, 450, 0.8).process(x);
    design('highshelf', SR, 2000, 0.7, -12).process(x);
    const L = Math.round(0.25 * SR);
    const ir = new Float32Array(L);
    ir[0] = 1;
    const perSample = Math.sqrt(Math.pow(10, p.reverbDb / 10) / (SR / 1000));
    for (let i = Math.round(SR / 1000); i < L; i++) ir[i] = perSample * rng.gauss() * Math.exp(-i / (0.025 * SR));
    x = fftConvolve(x, ir);
  }

  // 3. Sender volume, then the radio's deviation limiter (hard clip).
  const g = Math.pow(10, p.txGainDb / 20);
  let clipped = 0;
  for (let i = 0; i < N; i++) {
    let v = x[i] * g;
    if (v > 1) { v = 1; clipped++; } else if (v < -1) { v = -1; clipped++; }
    x[i] = v;
  }

  // 4. Radio TX audio filter and pre-/de-emphasis mismatch.
  bandpass(x, SR, lo, hi);
  if (p.tilt) design('highshelf', SR, 1000, 0.7, p.tilt).process(x);

  // 5. The RF link: carrier present only after PTT key-up, fading, FM noise, clicks, squelch.
  const ptt = Math.round((p.pttDelayMs / 1000) * SR);
  const cOn = pre + ptt;
  const cOff = pre + tx.length;
  const nb = Math.ceil(N / BLOCK);
  const fade = fadingTrace(nb, p, rng);
  const cnrMean = rangeToCnr(p);
  const cnrTrace = new Float32Array(nb);
  const gateTarget = new Float32Array(nb);
  const bwScale = Math.sqrt((SR / 2) / Math.max(100, hi - lo)); // white noise -> in-band level
  const openSquelchSigma = TONE_RMS * 1.2 * bwScale;
  const y = new Float32Array(N);
  let clicks = 0;
  for (let b = 0; b < nb; b++) {
    const s0 = b * BLOCK;
    const s1 = Math.min(N, s0 + BLOCK);
    const carrier = s0 >= cOn && s0 < cOff;
    let cnr = -Infinity;
    let sigma, sig;
    if (carrier) {
      cnr = cnrMean + 20 * Math.log10(Math.max(1e-4, fade[b]));
      sigma = TONE_RMS * Math.pow(10, -audioSnr(cnr) / 20) * bwScale;
      sig = 1;
      if (cnr < FM_THRESHOLD_DB + 4) {
        const expected = (clickRate(cnr) * BLOCK) / SR;
        let k = expected > 0.5 ? Math.round(expected) : rng.uniform() < expected ? 1 : 0;
        while (k-- > 0) {
          const at = s0 + Math.floor(rng.uniform() * (s1 - s0));
          y[at] += (rng.uniform() < 0.5 ? -1 : 1) * AMP * (4 + 4 * rng.uniform());
          clicks++;
        }
      }
    } else {
      sigma = openSquelchSigma;
      sig = 0;
    }
    cnrTrace[b] = carrier ? cnr : NaN;
    gateTarget[b] = p.squelch && !(carrier && cnr >= SQUELCH_DB) ? 0 : 1;
    for (let i = s0; i < s1; i++) y[i] += sig * x[i] + sigma * rng.gauss();
  }

  // 6. Static crashes / ignition noise (impulses on the RF side).
  if (p.impulseRate > 0) {
    let t = rng.exponential(p.impulseRate) * SR;
    while (t < N) {
      const at = Math.floor(t);
      const a = AMP * (2 + 6 * rng.uniform());
      for (let k = 0; k < 24 && at + k < N; k++) y[at + k] += a * rng.gauss() * Math.exp(-k / 6);
      t += rng.exponential(p.impulseRate) * SR;
    }
  }

  // 7. Radio RX audio filter.
  bandpass(y, SR, lo, hi);

  // 8. Squelch gate (smoothed) and dropouts (blocked path, someone else keying over us...).
  const dropouts = [];
  if (p.dropoutRate > 0) {
    const rate = p.dropoutRate / 60;
    let t = rng.exponential(rate);
    while (t * SR < N) {
      const len = (p.dropoutMs / 1000) * (0.5 + rng.uniform());
      dropouts.push([t, t + len]);
      t += len + rng.exponential(rate);
    }
  }
  const muted = new Uint8Array(nb);
  for (const [a, b] of dropouts) {
    for (let k = Math.floor((a * SR) / BLOCK); k < Math.min(nb, Math.ceil((b * SR) / BLOCK)); k++) muted[k] = 1;
  }
  let gate = gateTarget[0] && !muted[0] ? 1 : 0;
  const coef = 1 - Math.exp(-1 / (0.003 * SR));
  for (let i = 0; i < N; i++) {
    const b = (i / BLOCK) | 0;
    const target = muted[b] ? 0 : gateTarget[b];
    gate += (target - gate) * coef;
    y[i] *= gate;
  }

  // 9. Hum (ground loop in the cable) and an interfering tone.
  const hum = Math.pow(10, p.humLevel / 20) * AMP;
  const intf = Math.pow(10, p.interfLevel / 20) * AMP;
  if (p.humLevel > -60 || p.interfLevel > -60) {
    for (let i = 0; i < N; i++) {
      const t = i / SR;
      if (p.humLevel > -60)
        y[i] += hum * (Math.sin(2 * Math.PI * 50 * t) + 0.5 * Math.sin(2 * Math.PI * 150 * t) + 0.3 * Math.sin(2 * Math.PI * 250 * t));
      if (p.interfLevel > -60) y[i] += intf * Math.sin(2 * Math.PI * p.interfFreq * t);
    }
  }

  // 10. Receiver phone input gain and ADC clipping.
  const rg = Math.pow(10, p.rxGainDb / 20);
  let rxClipped = 0;
  for (let i = 0; i < N; i++) {
    let v = y[i] * rg;
    if (v > 1) { v = 1; rxClipped++; } else if (v < -1) { v = -1; rxClipped++; }
    y[i] = v;
  }

  // 11. The two phones' sample clocks never match exactly.
  const ratio = 1 + p.clockPpm * 1e-6;
  const rx = p.clockPpm ? resampleLinear(y, ratio) : y;

  return {
    rx,
    txAligned,
    pre,
    ratio,
    cnrTrace,
    blockSize: BLOCK,
    cnrMean,
    snrAudio: audioSnr(cnrMean),
    dropouts,
    clicks,
    clippedTx: clipped / N,
    clippedRx: rxClipped / N,
    carrier: [cOn, cOff],
    rxRms: rms(rx),
  };
}
