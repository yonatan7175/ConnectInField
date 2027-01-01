// OFDM, the signal of normal reception (OFDM 1-7): 288 data carriers side by side in 400-2800 Hz, the way Wi-Fi
// and digital radio do it. This file makes the signal, ofdm-demod.js receives it.
//
// Frame:  [preamble 72 ms][symbol 136 ms] x 4   (x 8 or 16 where every bit is sent 2 or 4 times)
//   preamble  a known chirp on every other carrier. It marks where the frame starts and shows
//             what the path does to every frequency. It is as loud as the data, so the radio's
//             limiter does not change its gain between them.
//   symbol    1024 samples and an 8 ms guard that swallows echoes. One carrier in 16 is a
//             pilot: a known value whose signs also tell the receiver the level.
import { OFDM, SPEEDS } from './profiles.js';
import { bytesToBits, permutation, prbs } from './fec.js';
import { ldpc, ldpcEncode } from './ldpc.js';
import { fft } from '../dsp/fft.js';
import { mulberry32 } from '../dsp/rng.js';

const { nfft, cp, preLen, kLo, nc, pilots, data } = OFDM;
const CLIP = 0.7; // rare loud peaks are cut here, so the rest can be louder

// ---------- known values ----------
/** Preamble phases, for every other carrier. Growing quadratically they make a chirp: no peaks. */
export const PREAMBLE_PHASE = Array.from({ length: (nc + 1) / 2 }, (_, i, n = (nc + 1) / 2) => (Math.PI * i * i) / n);
export const PILOT_PHASE = (() => { const r = mulberry32(3); return pilots.map(() => 2 * Math.PI * r()); })();

/** +1 or -1 for every pilot of every symbol: a pattern of its own for each level. */
export const LEVELS = SPEEDS.filter((p) => p.kind === 'ofdm').map((profile, i) => {
  const r = mulberry32(100 + i);
  return { profile, signs: Float64Array.from({ length: profile.symbols * pilots.length }, () => (r() < 0.5 ? -1 : 1)) };
});

// ---------- bits <-> carrier values ----------
/** Amplitudes of one axis (real or imaginary) that carries 1, 2 or 3 bits; neighbours differ in one bit. */
export const AXIS = [1, 2, 3].map((m) => {
  const L = 1 << m, unit = 1 / Math.sqrt((2 * (L * L - 1)) / 3);
  return Float64Array.from({ length: L }, (_, g) => (L - 1 - 2 * (g ^ (g >> 1) ^ (g >> 2))) * unit);
});

/** The coded bit that goes out i-th: copies and neighbours land far apart in time and frequency. */
export function sendOrder({ codedBits, copies }) {
  return permutation(codedBits * copies).map((i) => i % codedBits);
}

/** Frame bytes -> what each data carrier sends, 0 .. 2^bps - 1, symbol after symbol. */
export function ofdmValues(fb, profile) {
  const coded = ldpcEncode(ldpc(profile.dataBits, profile.codedBits), bytesToBits(fb));
  const values = new Uint8Array(profile.nSym);
  sendOrder(profile).forEach((bit, i) => {
    const v = (i / profile.bps) | 0;
    values[v] = (values[v] << 1) | (coded[bit] ^ prbs(i));
  });
  return values;
}

// ---------- sound ----------
/** One symbol with its guard, from [carrier, re, im] triples: n samples, n = 1024 or 512. */
function symbolSound(n, list, rms) {
  const re = new Float64Array(n), im = new Float64Array(n);
  for (const [k, a, b] of list) { re[k] = re[n - k] = a; im[k] = b; im[n - k] = -b; }
  fft(re, im, true);
  const gain = (rms * n) / Math.sqrt(2 * list.length);
  return Float32Array.from({ length: n + cp }, (_, i) => Math.max(-CLIP, Math.min(CLIP, re[(i - cp + n) % n] * gain)));
}
const preambleSound = (rms, turn = 0) => symbolSound(preLen, PREAMBLE_PHASE.map((ph, i) => [kLo / 2 + i, Math.cos(ph + turn), Math.sin(ph + turn)]), rms);

/** What the receiver looks for: the preamble and its quarter-turn twin. */
export const PREAMBLE = { I: preambleSound(0.25), Q: preambleSound(0.25, -Math.PI / 2), L: preLen + cp };

/** The sound of a frame that sends these values. */
export function ofdmSound(values, profile) {
  const { bps, rms, symbols, frameLen } = profile;
  const axis = AXIS[bps / 2 - 1], low = axis.length - 1;
  const { signs } = LEVELS.find((l) => l.profile.id === profile.id);
  const out = new Float32Array(frameLen);
  out.set(preambleSound(rms));
  for (let s = 0; s < symbols; s++) {
    const list = data.map((c, d) => {
      const v = values[s * data.length + d];
      return [kLo + c, axis[v >> (bps / 2)], axis[v & low]];
    });
    pilots.forEach((c, p) => {
      const sign = signs[s * pilots.length + p];
      list.push([kLo + c, sign * Math.cos(PILOT_PHASE[p]), sign * Math.sin(PILOT_PHASE[p])]);
    });
    out.set(symbolSound(nfft, list, rms), PREAMBLE.L + s * (nfft + cp));
  }
  return out;
}
