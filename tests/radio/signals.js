// Test sounds for a real radio. A suite is a list of "presses" (one PTT press each);
// every press is [warm-up tone][marker chirp][content][marker chirp], and its description
// (times in seconds from the start of the press) is all the analyzer needs.
import { SR, AMP, SPEEDS, byCode } from '../../src/modem/profiles.js';
import { modulate } from '../../src/modem/modulator.js';
import { fft } from '../../src/dsp/fft.js';
import { mulberry32 } from '../../src/dsp/rng.js';
import { encodeMessage, toFrames, sizeOf } from '../../src/modem/message.js';

export const STEP_FREQS = Array.from({ length: 23 }, (_, i) => 200 + 150 * i); // 200..3500 Hz
export const LEVELS_DB = Array.from({ length: 12 }, (_, i) => -33 + 3 * i); // re full scale
export const TWO_TONE = [1000, 1300];
export const KEYUP = { f0: 500, f1: 2500, sec: 4 };
// Capacity probe: a repeated noise-like symbol on every carrier of 200..3700 Hz except each 8th.
// Repetition separates signal from noise; the empty carriers show noise plus distortion.
export const PROBE = { n: 1024, kLo: 26, kHi: 473, periods: 10, rms: [0.06, 0.12, 0.18, 0.25, 0.35] };
export const probeEmpty = (k) => k % 8 === 4;
const MAX_PRESS_SEC = 30; // the radio's transmit time limit is unknown: keep presses short

const n = (sec) => Math.round(sec * SR);

export function tone(f, sec, amp) {
  const y = new Float32Array(n(sec));
  const fade = n(0.005);
  for (let i = 0; i < y.length; i++) {
    y[i] = amp * Math.min(1, i / fade, (y.length - 1 - i) / fade) * Math.sin((2 * Math.PI * f * i) / SR);
  }
  return y;
}

/** Linear chirp; quad = true gives the 90-degree version (for envelope detection). */
export function chirp(f0, f1, sec, amp, quad = false) {
  const y = new Float32Array(n(sec));
  const taper = n(0.01);
  for (let i = 0; i < y.length; i++) {
    const t = i / SR;
    const ph = 2 * Math.PI * (f0 * t + ((f1 - f0) * t * t) / (2 * sec));
    y[i] = amp * Math.min(1, i / taper, (y.length - 1 - i) / taper) * (quad ? Math.cos(ph) : Math.sin(ph));
  }
  return y;
}
// Falling chirp: cannot be confused with the modem's own rising sync chirps.
export const marker = (quad = false, amp = AMP) => chirp(2500, 500, 0.5, amp, quad);

class Press {
  constructor(name) { this.name = name; this.parts = []; this.items = []; this.len = 0; }
  add(y, item) {
    if (item) this.items.push({ ...item, at: this.len / SR, sec: y.length / SR });
    this.parts.push(y);
    this.len += y.length;
    return this;
  }
  gap(sec) { return this.add(new Float32Array(n(sec))); }
  open() { return this.add(tone(1000, 0.6, AMP)).gap(0.1).add(marker(), { kind: 'marker' }).gap(0.2); }
  close() { return this.gap(0.2).add(marker(), { kind: 'marker' }).gap(0.1); }
}

function probeSymbol(rms, seed) {
  const { n: N, kLo, kHi, periods } = PROBE;
  const rnd = mulberry32(seed);
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let k = kLo; k <= kHi; k++) {
    if (probeEmpty(k)) continue;
    const ph = 2 * Math.PI * rnd();
    re[k] = re[N - k] = Math.cos(ph);
    im[k] = Math.sin(ph);
    im[N - k] = -im[k];
  }
  fft(re, im, true);
  let e = 0;
  for (const v of re) e += (v * v) / N;
  const g = rms / Math.sqrt(e);
  // One extra period first, so echoes and filters have settled in the measured ones.
  return Float32Array.from({ length: N * (periods + 1) }, (_, i) => Math.max(-0.98, Math.min(0.98, re[i % N] * g)));
}
function probePresses() {
  const p = new Press('probe').open();
  p.add(new Float32Array(n(1)), { kind: 'silence' });
  for (let r = 0; r < 2; r++) for (const rms of PROBE.rms) p.add(probeSymbol(rms, 100 + r), { kind: 'probe', rms }).gap(0.05);
  return [p.close()];
}
function keyupPress() {
  // Starts before PTT is pressed: the frequency heard first tells how much was cut off.
  const c = new Press('keyup');
  c.add(chirp(KEYUP.f0, KEYUP.f1, KEYUP.sec, AMP), { kind: 'keyup' }).gap(0.2).add(marker(), { kind: 'marker' }).gap(0.1);
  c.pttAt = 1.5;
  return c;
}

function soundPresses() {
  const a = new Press('tones').open();
  a.add(new Float32Array(n(2)), { kind: 'silence' });
  for (const f of STEP_FREQS) a.add(tone(f, 0.2, AMP), { kind: 'step', f });
  a.gap(0.3);
  for (const db of [...LEVELS_DB, ...LEVELS_DB.slice().reverse()]) a.add(tone(1000, 0.25, 10 ** (db / 20)), { kind: 'level', db });
  a.gap(0.3);
  for (const db of [-18, -12, -6]) {
    const x = tone(TWO_TONE[0], 0.6, 10 ** (db / 20) / 2);
    const y = tone(TWO_TONE[1], 0.6, 10 ** (db / 20) / 2);
    a.add(x.map((v, i) => v + y[i]), { kind: 'twotone', db });
  }
  a.gap(0.3);
  for (let i = 0; i < 8; i++) a.add(chirp(500, 2500, 0.1, AMP), { kind: 'echo' }).gap(0.25);
  a.close();
  const b = new Press('steady').open();
  b.add(tone(1000, 20, AMP), { kind: 'steady', f: 1000 });
  b.close();
  return [a, b, keyupPress()];
}

function testBytes(len, seed) {
  let z = seed >>> 0;
  return Uint8Array.from({ length: len }, () => ((z = (Math.imul(z, 1103515245) + 12345) >>> 0) >>> 16) & 255);
}
const hex = (f) => [...f].map((b) => b.toString(16).padStart(2, '0')).join('');

function framePress(p, frames, extra) {
  const { samples } = modulate(p, frames, { warmupMs: 400 });
  return new Press(p.name).open().add(samples, { kind: 'frames', step: p.step, frames: frames.map(hex), ...extra }).close();
}

/** nFrames frames at every speed, in presses short enough for the radio. */
function speedPresses(speeds, nFrames, reps, seed) {
  const out = [];
  let id = 0x2000 + (seed & 0xff) * 16;
  // Interleaved, so slow changes in the link hit every speed equally.
  for (let r = 0; r < reps; r++) {
    for (const p of speeds) {
      const per = Math.max(1, Math.min(nFrames, Math.floor((MAX_PRESS_SEC - 3) / p.frameSec)));
      for (let left = nFrames; left > 0; left -= per) {
        const n = Math.min(per, left);
        id++;
        out.push(framePress(p, toFrames(testBytes(n * p.blocks * p.block, id), id, p)));
      }
    }
  }
  return out;
}

// Made-up people: no real personal details in test transmissions.
const FAKE = Array.from({ length: 12 }, (_, i) => `חייל בדיקה ${i + 1} מספר ${1000001 + i * 13} גימלים ${1 + (i % 3)} ימים`);

async function messagePresses(speeds, reps, rows, seed) {
  const { bytes } = await encodeMessage({ type: 'text', text: FAKE.slice(0, rows).join('\n') });
  const out = [];
  let id = 0x4000 + (seed & 0xff) * 16;
  for (let r = 0; r < reps; r++) {
    for (const p of speeds) out.push(framePress(p, toFrames(bytes, ++id, p, 0.25), { need: sizeOf(bytes, p).k }));
  }
  return out;
}

/** opts: { suite, speeds (codes: F1-F3, O1-O7), frames, reps, rows, seed } -> { samples, meta } */
export async function buildSuite(o) {
  const speeds = o.speeds?.map(byCode) ?? SPEEDS;
  let presses;
  if (o.suite === 'sound') presses = soundPresses();
  else if (o.suite === 'probe') presses = probePresses();
  else if (o.suite === 'noise') presses = [new Press('noise').open().add(new Float32Array(n(15)), { kind: 'quiet' }).close()];
  else if (o.suite === 'ptt') presses = Array.from({ length: 4 }, keyupPress);
  else if (o.suite === 'speeds') presses = speedPresses(speeds, o.frames ?? 8, o.reps ?? 1, o.seed ?? 1);
  else if (o.suite === 'message') presses = await messagePresses(speeds, o.reps ?? 1, o.rows ?? 8, o.seed ?? 1);
  else if (o.suite === 'leak') presses = speedPresses([byCode('F1')], 2, 1, 9);
  else throw new Error(`unknown suite ${o.suite}`);
  if (o.noise) presses.unshift(new Press('noise').open().add(new Float32Array(n(12)), { kind: 'quiet' }).close());
  if (o.probe) presses.unshift(...probePresses());
  const samples = new Float32Array(presses.reduce((s, p) => s + p.len, 0));
  let pos = 0;
  const meta = presses.map((p) => {
    const start = pos;
    for (const y of p.parts) { samples.set(y, pos); pos += y.length; }
    // pttAt: when to press, relative to the start of the audio (negative = before it).
    return { name: p.name, start, len: p.len, sec: p.len / SR, pttAt: p.pttAt ?? -1.2, noPtt: o.suite === 'leak', items: p.items };
  });
  return { samples, meta };
}
