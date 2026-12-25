// Test sounds for a real radio. A suite is a list of "presses" (one PTT press each);
// every press is [warm-up tone][marker chirp][content][marker chirp], and its description
// (times in seconds from the start of the press) is all the analyzer needs.
import { SR, AMP, PROFILES, makeProfile } from '../../src/modem/profiles.js';
import { modulate } from '../../src/modem/modulator.js';
import { encodeMessage, toFrames, repairCount } from '../../src/modem/message.js';

export const STEP_FREQS = Array.from({ length: 23 }, (_, i) => 200 + 150 * i); // 200..3500 Hz
export const LEVELS_DB = Array.from({ length: 12 }, (_, i) => -33 + 3 * i); // re full scale
export const TWO_TONE = [1000, 1300];
export const KEYUP = { f0: 500, f1: 2500, sec: 4 };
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
  // Starts before PTT is pressed: the frequency heard first tells how much was cut off.
  const c = new Press('keyup');
  c.add(chirp(KEYUP.f0, KEYUP.f1, KEYUP.sec, AMP), { kind: 'keyup' }).gap(0.2).add(marker(), { kind: 'marker' }).gap(0.1);
  c.pttAt = 1.5;
  return [a, b, c];
}

function testBytes(len, seed) {
  let z = seed >>> 0;
  return Uint8Array.from({ length: len }, () => ((z = (Math.imul(z, 1103515245) + 12345) >>> 0) >>> 16) & 255);
}
const hex = (f) => [...f].map((b) => b.toString(16).padStart(2, '0')).join('');

function framePress(prof, def, frames, extra) {
  const { samples } = modulate(prof, frames, { warmupMs: 400 });
  return new Press(prof.id).open().add(samples, { kind: 'frames', id: prof.id, def, frames: frames.map(hex), ...extra }).close();
}

/** defs: [{id, ...}] full or partial definitions; { id: 'fast' } alone means the app's profile. */
function speedPresses(defs, nFrames, reps, seed) {
  const jobs = defs.map((d) => {
    const prof = Object.keys(d).length === 1 ? PROFILES[d.id] : makeProfile(d);
    const per = Math.max(1, Math.min(nFrames, Math.floor((MAX_PRESS_SEC - 3) / prof.frameSec)));
    return { d, prof, per };
  });
  const out = [];
  let id = 0x2000 + (seed & 0xff) * 16;
  // Interleaved, so slow changes in the link hit every candidate equally.
  for (let r = 0; r < reps; r++) {
    for (const { d, prof, per } of jobs) {
      for (let left = nFrames; left > 0; left -= per) {
        const k = Math.min(per, left);
        id++;
        out.push(framePress(prof, d, toFrames(testBytes(prof.payload * k, id), id, prof, 0)));
      }
    }
  }
  return out;
}

// Made-up people: no real personal details in test transmissions.
const FAKE = Array.from({ length: 12 }, (_, i) => `חייל בדיקה ${i + 1} מספר ${1000001 + i * 13} גימלים ${1 + (i % 3)} ימים`);

async function messagePresses(ids, reps, rows, seed) {
  const enc = await encodeMessage({ type: 'text', text: FAKE.slice(0, rows).join('\n') });
  const out = [];
  let id = 0x4000 + (seed & 0xff) * 16;
  for (let r = 0; r < reps; r++) {
    for (const p of ids) {
      const prof = PROFILES[p];
      const k = Math.ceil(enc.bytes.length / prof.payload);
      out.push(framePress(prof, { id: p }, toFrames(enc.bytes, ++id, prof, repairCount(k, 0.25)), { need: k }));
    }
  }
  return out;
}

/** opts: { suite, defs, frames, reps, rows, seed } -> { samples, meta } */
export async function buildSuite(o) {
  const defs = o.defs ?? ['normal', 'fast', 'turbo', 'robust'].map((id) => ({ id }));
  let presses;
  if (o.suite === 'sound') presses = soundPresses();
  else if (o.suite === 'speeds') presses = speedPresses(defs, o.frames ?? 10, o.reps ?? 1, o.seed ?? 1);
  else if (o.suite === 'message') presses = await messagePresses(defs.map((d) => d.id), o.reps ?? 1, o.rows ?? 8, o.seed ?? 1);
  else if (o.suite === 'leak') presses = speedPresses([{ id: 'robust' }], 2, 1, 9);
  else throw new Error(`unknown suite ${o.suite}`);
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
