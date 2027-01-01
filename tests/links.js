// Random links for judging the modem: every seed is another pair of phones, radios, places and
// noises. The ranges are guesses at what is out there, NOT fitted to our own radios, so a modem
// that does well here should also do well on links we have never seen.
//
// The sound goes through: speaker, its distortion, echo and noise at the sender, the radio
// (automatic gain, pre-emphasis, limiter, filters, FM hiss, fades, clicks), the radio's speaker,
// echo and noise at the receiver, and a clock that runs a little fast or slow.
import { Rng } from '../src/dsp/rng.js';
import { design, bandpass } from '../src/dsp/filters.js';
import { fftConvolve } from '../src/dsp/fft.js';
import { resampleLinear } from '../src/dsp/audio-utils.js';
import { makeBackground } from '../src/channel/noise.js';

const SR = 8000;
const REF = 0.25; // RMS level that the noise levels are relative to
const amp = (db) => 10 ** (db / 20);

/** radio: phones held close to the radios. near: some echo. hard: weak signal. room: no radio, 1 m apart. */
export const KINDS = ['radio', 'near', 'hard', 'room'];

export function randomLink(seed, kind = 'radio') {
  const r = new Rng(seed * 7919 + 13);
  const u = (a, b) => r.range(a, b);
  const pick = (l) => l[Math.floor(r.uniform() * l.length)];
  const maybe = (p, f) => (r.uniform() < p ? f() : 0);
  // Peaks and dips of a small speaker or microphone: frequency, dB, sharpness.
  const speaker = (n, g, lo, hi) => ({ lo: u(...lo), hi: u(...hi), peaks: Array.from({ length: n }, () => [u(450, 3200), u(-g, g), u(1.2, 5)]) });
  const noise = (lo, hi) => ({ type: pick(['pink', 'babble', 'engine', 'white']), db: u(lo, hi) });
  const hard = kind === 'hard', near = kind === 'near', room = kind === 'room';
  const far = near ? [-18, -7, 6, 20] : room ? [-10, -3, 12, 35] : [-32, -14, 1.5, 9]; // echo: dB, ms
  return {
    seed, kind,
    phone: speaker(3, 8, [300, 700], [3000, 3900]), phoneDistortion: u(-45, -24),
    noise1: noise(-45, -18), echo1: { db: room ? -40 : near ? u(-24, -12) : u(-32, -14), ms: u(1.5, room ? 3 : 9) },
    gain: hard ? u(-14, 4) : u(-10, 8), // how loud the phone is for the radio's microphone
    agc: maybe(0.65, () => ({ from: u(-28, -10), attackMs: u(1, 12), releaseMs: u(40, 500) })),
    preEmphasis: r.uniform() < 0.5, limiter: u(1.3, 3.5), lo: u(200, 420), hi: u(2700, 3400),
    fmSnr: hard ? u(-6, 9) : u(8, 34), fadeHz: maybe(hard ? 0.5 : 0.35, () => u(0.3, 2)), clicksPerSec: maybe(hard ? 0.5 : 0.25, () => u(0.5, 10)),
    radio: speaker(3, 7, [250, 500], [2700, 3700]), radioDistortion: u(-45, -26),
    noise2: noise(-45, -20), echo2: { db: u(far[0], far[1]), ms: u(far[2], far[3]) },
    ppm: u(-60, 60),
  };
}

function playThrough(x, { lo, hi, peaks }) {
  design('highpass', SR, lo, 0.8).process(x);
  design('lowpass', SR, hi, 0.7).process(x);
  for (const [f, gain, q] of peaks) design('peaking', SR, f, q, gain).process(x);
}
function distort(x, db) {
  const a = amp(db);
  x.forEach((v, i) => { x[i] = v + a * (1.2 * v * v + 3 * v * v * v); });
}
function echo(x, { db, ms }, rng) {
  const h = new Float32Array(Math.round(Math.min(0.2, 0.008 * ms) * SR)).map((_, i) => (i < 4 ? 0 : rng.gauss() * Math.exp(-i / (0.001 * ms * SR))));
  const energy = h.reduce((a, v) => a + v * v, 0);
  h.forEach((v, i) => { h[i] = v * amp(db) / Math.sqrt(energy); });
  h[0] = 1;
  return fftConvolve(x, h);
}
function addNoise(x, { type, db }, rng) {
  const n = makeBackground(type, x.length, SR, rng);
  n.forEach((v, i) => { x[i] += REF * amp(db) * v; });
}

function throughRadio(x, p, rng) {
  design('highpass', SR, p.lo, 0.7).process(x);
  if (p.preEmphasis) for (let i = x.length - 1; i > 0; i--) x[i] = (x[i] - 0.75 * x[i - 1]) * 1.6;
  let level = REF; // what comes out of the automatic gain
  if (p.agc) {
    const limit = amp(p.agc.from), attack = 1 - Math.exp(-1 / (p.agc.attackMs * 8)), release = 1 - Math.exp(-1 / (p.agc.releaseMs * 8));
    let loud = 0;
    x.forEach((v, i) => {
      loud += (Math.abs(v) > loud ? attack : release) * (Math.abs(v) - loud);
      if (loud > limit) x[i] = (v * limit) / loud;
    });
    level = 0.8 * limit;
  }
  x.forEach((v, i) => { x[i] = Math.max(-p.limiter * level, Math.min(p.limiter * level, v)); });
  bandpass(x, SR, 0, p.hi);
  const hiss = 1.5 * level * amp(-p.fmSnr), start = 2 * Math.PI * rng.uniform();
  x.forEach((v, i) => {
    const t = (2 * Math.PI * p.fadeHz * i) / SR;
    const signal = p.fadeHz ? 0.62 + 0.38 * Math.sin(t + start) + 0.25 * Math.sin(1.7 * t + 2 * start) : 1;
    x[i] = v + (hiss / Math.max(0.15, Math.min(1, signal))) * rng.gauss(); // FM: weaker = noisier, not quieter
    if (rng.uniform() < p.clicksPerSec / SR) x[i] += (rng.uniform() < 0.5 ? -6 : 6) * level;
  });
  if (p.preEmphasis) for (let i = 1; i < x.length; i++) x[i] = x[i] / 1.6 + 0.75 * x[i - 1];
  x.forEach((v, i) => { x[i] = (v * REF) / level; });
  playThrough(x, p.radio);
  distort(x, p.radioDistortion);
  bandpass(x, SR, p.lo, p.hi);
}

/** What the receiving phone records. The sound starts `pre` samples in. */
export function pass(tx, p, noiseSeed = 1) {
  const rng = new Rng(p.seed * 31 + noiseSeed * 1000003), places = new Rng(p.seed * 17 + 5);
  const pre = 2400;
  let x = new Float32Array(tx.length + 2 * pre);
  x.set(tx, pre);
  playThrough(x, p.phone);
  distort(x, p.phoneDistortion);
  x = echo(x, p.echo1, places);
  if (p.kind !== 'room') {
    addNoise(x, p.noise1, rng);
    x.forEach((v, i) => { x[i] = v * amp(p.gain); });
    throughRadio(x, p, rng);
  }
  x = echo(x, p.echo2, places);
  addNoise(x, p.noise2, rng);
  return { rx: resampleLinear(x, 1 + p.ppm * 1e-6), pre };
}
