// Receiver for the OFDM signal (ofdm.js).
//
// A frame is described by a few things that the receiver estimates from the values it knows:
//   path    what speaker, radio, echoes and microphone do to each carrier
//   drift   how much faster one device's clock runs than the other's
//   gain    the loudness of each symbol: the radio's automatic gain moves
//   noise   of each carrier, and burst: how much noisier than usual each symbol was (clicks)
// At first only the preamble and the pilots are known. If the frame does not decode, the
// decoder's output, weighted by how sure it is, becomes more known values. That makes the
// estimates better, and the frame is decoded again.
import { OFDM } from './profiles.js';
import { PREAMBLE, PREAMBLE_PHASE, PILOT_PHASE, LEVELS, AXIS, sendOrder } from './ofdm.js';
import { bitsToBytes, prbs } from './fec.js';
import { ldpc, ldpcDecode } from './ldpc.js';
import { unpackFrame } from './frame.js';
import { fft } from '../dsp/fft.js';

const { nfft, cp, preLen, kLo, nc, pilots, data } = OFDM;
const nd = data.length;
const symLen = nfft + cp;
const EARLY = 16; // FFT windows start 2 ms inside the guard, for sound that comes a bit early
const MIN_SCORE = 0.3; // how well the pilots must match before it is a frame at all
const TRIES = 5; // decoding attempts per frame
const HOPELESS = 0.36; // share of broken checks after which more tries do not help: saves the phone work
const UNSURE = 0.95; // spread of a value that says nothing yet
const TURN = (2 * Math.PI) / nfft; // phase that one sample of delay adds from carrier to carrier

const zeros = (n) => new Float64Array(n);
const ones = (n) => new Float64Array(n).fill(1);
const vec = () => ({ re: zeros(nc), im: zeros(nc) }); // one complex value per carrier
/** Samples from the middle of the preamble to the middle of symbol s. */
const when = (s) => (PREAMBLE.L + symLen) / 2 + s * symLen;

/** The carriers of the symbol whose guard starts at `at` (n = 512: the preamble, every other one). */
function carriersAt(x, at, n = nfft) {
  const re = zeros(n), im = zeros(n);
  for (let i = 0; i < n; i++) re[i] = x[at + cp - EARLY + i] ?? 0;
  fft(re, im);
  const step = nfft / n, out = vec();
  for (let c = 0; c < nc; c += step) {
    out.re[c] = re[(kLo + c) / step] * Math.sqrt(step);
    out.im[c] = im[(kLo + c) / step] * Math.sqrt(step);
  }
  return out;
}

/** Values turned by `angle` from carrier to carrier: what a shift in time does to them. */
function turned({ re, im }, angle) {
  const out = vec();
  const sr = Math.cos(angle), si = Math.sin(angle);
  let cr = Math.cos(angle * kLo), ci = Math.sin(angle * kLo);
  for (let c = 0; c < nc; c++) {
    out.re[c] = re[c] * cr - im[c] * ci;
    out.im[c] = re[c] * ci + im[c] * cr;
    const t = cr * sr - ci * si;
    ci = cr * si + ci * sr;
    cr = t;
  }
  return out;
}

/**
 * The path's response at every carrier, from noisy measurements (re, im) / weight.
 * Seen over time, a path is a direct sound and some echoes, while noise is spread evenly over
 * all delays: keep the delays that stand out of the noise, drop the rest.
 */
function cleanPath({ re, im, weight }) {
  const half = weight[1] === 0; // only every other carrier is known: delays repeat after 512
  const hr = zeros(nfft), hi = zeros(nfft);
  for (let c = 0; c < nc; c++) if (weight[c] > 0) { hr[c] = re[c] / weight[c]; hi[c] = im[c] / weight[c]; }
  fft(hr, hi, true);
  const power = hr.map((v, i) => v * v + hi[i] * hi[i]);
  const quiet = half ? power.slice(256, 448) : power.slice(512, 960); // no echo is that late
  const floor = quiet.sort()[quiet.length >> 1] / Math.LN2; // median -> mean
  for (let i = 0; i < nfft; i++) {
    const delay = i < nfft / 2 ? i : i - nfft;
    let keep = 0;
    if (delay >= -40 && delay <= (half ? 256 : 360)) {
      const around = (power[(i + nfft - 1) % nfft] + power[i] + power[(i + 1) % nfft]) / 3;
      keep = Math.max(0, 1 - (2 * floor) / (around + 1e-30)) * (half ? 2 : 1);
    }
    hr[i] *= keep; hi[i] *= keep;
  }
  fft(hr, hi);
  return { re: hr.subarray(0, nc), im: hi.subarray(0, nc) };
}

/** Which level is this, and how far apart are the clocks? Tries everything on the pilots. */
function identify(Y, path) {
  // Phase of each pilot against the expected one. What is left is the level's signs and the drift.
  const off = Y.map((y) => pilots.map((c, p) => Math.atan2(y.im[c], y.re[c]) - Math.atan2(path.im[c], path.re[c]) - PILOT_PHASE[p]));
  let best = { score: 0 };
  for (let drift = -400e-6; drift < 401e-6; drift += 25e-6) {
    const match = off.flatMap((l, s) => l.map((a, p) => Math.cos(a + TURN * (kLo + pilots[p]) * when(s) * drift)));
    for (const level of LEVELS) {
      const score = match.reduce((a, v, i) => a + v * level.signs[i], 0) / match.length;
      if (score > best.score) best = { score, drift, ...level };
    }
  }
  return best;
}

/** One round: symbol loudness and drift for the present path, then the path for those. */
function fitPath(f) {
  const { Y, known, gain, burst, noise } = f;
  let up = 0, down = 0;
  Y.forEach((y, s) => {
    const h = turned(f.path, -TURN * when(s) * f.drift);
    let a = 0, p = 0;
    for (let c = 0, j = s * nc; c < nc; c++, j++) {
      if (known.spread[j] > UNSURE) continue;
      const er = h.re[c] * known.re[j] - h.im[c] * known.im[j]; // what should have arrived
      const ei = h.re[c] * known.im[j] + h.im[c] * known.re[j];
      a += (y.re[c] * er + y.im[c] * ei) / noise[c];
      p += (er * er + ei * ei + (h.re[c] ** 2 + h.im[c] ** 2) * known.spread[j]) / noise[c];
      const t = TURN * (kLo + c) * when(s), w = gain[s] / (burst[s] * noise[c]);
      up += w * t * (y.re[c] * ei - y.im[c] * er);
      down += w * t * t * gain[s] * (er * er + ei * ei);
    }
    gain[s] = Math.max(0.05, a / p);
  });
  f.drift += up / down;

  const sum = { re: f.pre.re.slice(), im: f.pre.im.slice(), weight: f.pre.weight.slice() };
  Y.forEach((raw, s) => {
    const y = turned(raw, TURN * when(s) * f.drift), g = gain[s] / burst[s];
    for (let c = 0, j = s * nc; c < nc; c++, j++) {
      if (known.spread[j] > UNSURE) continue;
      sum.re[c] += g * (y.re[c] * known.re[j] + y.im[c] * known.im[j]);
      sum.im[c] += g * (y.im[c] * known.re[j] - y.re[c] * known.im[j]);
      sum.weight[c] += g * gain[s] * (known.re[j] ** 2 + known.im[j] ** 2 + known.spread[j]);
    }
  });
  f.path = cleanPath(sum);
}

/** Noise of each carrier (averaged with 12 neighbours on each side) and of each symbol. */
function fitNoise(f) {
  const { Y, known, gain, burst, pre } = f;
  const err = Y.map((y, s) => { // squared distance from what should have arrived; -1 = unknown
    const h = turned(f.path, -TURN * when(s) * f.drift);
    return y.re.map((_, c) => {
      const j = s * nc + c;
      if (known.spread[j] > UNSURE) return -1;
      const hr = gain[s] * h.re[c], hi = gain[s] * h.im[c];
      const dr = y.re[c] - hr * known.re[j] + hi * known.im[j], di = y.im[c] - hr * known.im[j] - hi * known.re[j];
      return dr * dr + di * di + (hr * hr + hi * hi) * known.spread[j];
    });
  });
  for (let round = 0; round < 2; round++) {
    const sumE = zeros(nc + 1), sumN = zeros(nc + 1); // running sums, for the average
    for (let c = 0; c < nc; c++) {
      let e = 0, n = 0;
      if (pre.weight[c]) { e = (pre.re[c] - f.path.re[c]) ** 2 + (pre.im[c] - f.path.im[c]) ** 2; n = 1; }
      err.forEach((l, s) => { if (l[c] >= 0) { e += l[c] / burst[s]; n++; } });
      sumE[c + 1] = sumE[c] + e;
      sumN[c + 1] = sumN[c] + n;
    }
    for (let c = 0; c < nc; c++) {
      const a = Math.max(0, c - 12), b = Math.min(nc, c + 13);
      f.noise[c] = Math.max(1e-14, (sumE[b] - sumE[a]) / (sumN[b] - sumN[a]));
    }
    err.forEach((l, s) => {
      let e = 4, n = 4; // starts from "as usual", so a few values cannot swing it
      l.forEach((v, c) => { if (v >= 0) { e += v / f.noise[c]; n++; } });
      burst[s] = e / n;
    });
  }
}

/** How sure we are of every bit sent (> 0 means 1), and the points for the graphs. */
function readBits(f) {
  const m = f.profile.bps / 2, axis = AXIS[m - 1], L = axis.length;
  const soft = zeros(f.profile.nSym * 2 * m), points = new Float32Array(f.profile.nSym * 2);
  const p = zeros(L);
  let i = 0, n = 0;
  f.Y.forEach((y, s) => {
    const h = turned(f.path, -TURN * when(s) * f.drift);
    for (const c of data) {
      const hr = f.gain[s] * h.re[c], hi = f.gain[s] * h.im[c], g = hr * hr + hi * hi + 1e-30;
      const w = g / (f.noise[c] * f.burst[s]);
      for (const v of [(y.re[c] * hr + y.im[c] * hi) / g, (y.im[c] * hr - y.re[c] * hi) / g]) {
        points[n++] = v;
        let top = Infinity;
        for (let t = 0; t < L; t++) top = Math.min(top, (p[t] = (v - axis[t]) ** 2 * w));
        for (let t = 0; t < L; t++) p[t] = Math.exp(top - p[t]);
        for (let b = m - 1; b >= 0; b--) {
          let one = 1e-12, zero = 1e-12;
          for (let t = 0; t < L; t++) if ((t >> b) & 1) one += p[t]; else zero += p[t];
          soft[i++] = Math.log(one / zero);
        }
      }
    }
  });
  return { soft, points };
}

/** Turns the decoder's opinion on every bit into known values: a mean, and how far off it may be. */
function learn(f, soft, order) {
  const m = f.profile.bps / 2, axis = AXIS[m - 1];
  let i = 0;
  for (let s = 0; s < f.Y.length; s++) for (const c of data) {
    const j = s * nc + c, mean = [0, 0];
    let square = 0;
    for (let a = 0; a < 2; a++, i += m) {
      const p1 = Array.from({ length: m }, (_, b) => 1 / (1 + Math.exp(prbs(i + b) ? soft[order[i + b]] : -soft[order[i + b]])));
      axis.forEach((v, t) => {
        const p = p1.reduce((q, one, b) => q * ((t >> (m - 1 - b)) & 1 ? one : 1 - one), 1);
        mean[a] += p * v;
        square += p * v * v;
      });
    }
    [f.known.re[j], f.known.im[j]] = mean;
    f.known.spread[j] = Math.max(0, square - mean[0] ** 2 - mean[1] ** 2);
  }
}

/** Signal to noise (dB) of each carrier, and one number that says what the frame could carry. */
function measure(f) {
  const loud = f.gain.map((g, s) => (g * g) / f.burst[s]);
  const snr = f.noise.map((n, c) => (f.path.re[c] ** 2 + f.path.im[c] ** 2) / n);
  let bits = 0;
  for (const g of loud) for (const v of snr) bits += Math.log2(1 + g * v) / (loud.length * nc);
  const mean = loud.reduce((a, g) => a + g) / loud.length;
  return { snr: 10 * Math.log10(2 ** bits - 1), carrierSnr: snr.map((v) => 10 * Math.log10(v * mean + 1e-9)) };
}

/**
 * Decodes the frame whose preamble starts at sample `pos`.
 * Returns null if there is no frame there, { waiting: true } if it is not all in x yet, or the
 * frame: its bytes' fields (frame.js), ok, profile (its speed), snr...
 */
export function demodOfdmFrame(x, pos) {
  const symbol = (s) => carriersAt(x, pos + PREAMBLE.L + s * symLen);
  const fits = (symbols) => pos + PREAMBLE.L + symbols * symLen <= x.length + cp;
  if (!fits(4)) return { waiting: true };

  const raw = carriersAt(x, pos, preLen);
  const pre = { ...vec(), weight: zeros(nc) }; // what the preamble alone says about the path
  PREAMBLE_PHASE.forEach((ph, i) => {
    const c = 2 * i, cr = Math.cos(ph), ci = Math.sin(ph);
    pre.re[c] = raw.re[c] * cr + raw.im[c] * ci;
    pre.im[c] = raw.im[c] * cr - raw.re[c] * ci;
    pre.weight[c] = 1;
  });
  const path = cleanPath(pre);
  const first = [0, 1, 2, 3].map(symbol);
  const { score, drift, profile, signs } = identify(first, path);
  if (score < MIN_SCORE) return null;
  const S = profile.symbols;
  if (!fits(S)) return { waiting: true };

  const f = {
    profile, pre, path, drift, gain: ones(S), burst: ones(S), noise: ones(nc),
    Y: Array.from({ length: S }, (_, s) => first[s] ?? symbol(s)),
    known: { re: zeros(S * nc), im: zeros(S * nc), spread: ones(S * nc) }, // mean, and spread around it
  };
  for (let s = 0; s < S; s++) pilots.forEach((c, p) => {
    const j = s * nc + c, sign = signs[s * pilots.length + p];
    f.known.re[j] = sign * Math.cos(PILOT_PHASE[p]);
    f.known.im[j] = sign * Math.sin(PILOT_PHASE[p]);
    f.known.spread[j] = 0;
  });

  const code = ldpc(profile.dataBits, profile.codedBits), order = sendOrder(profile);
  for (let i = 0; i < 3; i++) fitPath(f);
  fitNoise(f);
  for (let tries = 1; ; tries++) {
    fitPath(f);
    fitPath(f);
    fitNoise(f);
    const { soft, points } = readBits(f);
    const sum = zeros(profile.codedBits); // copies of the same bit add up
    soft.forEach((v, i) => { sum[order[i]] += prbs(i) ? -v : v; });
    const decoded = ldpcDecode(code, sum);
    const bits = Uint8Array.from(decoded.soft.subarray(0, profile.dataBits), (v) => (v > 0 ? 1 : 0));
    const frame = unpackFrame(bitsToBytes(bits));
    if (!frame.ok && tries < TRIES && decoded.broken < HOPELESS) {
      learn(f, decoded.soft, order);
      continue;
    }
    // Values as received, before error correction: for the graphs and error counts.
    const decisions = new Uint8Array(profile.nSym);
    soft.forEach((v, i) => { const d = (i / profile.bps) | 0; decisions[d] = (decisions[d] << 1) | (v > 0 ? 1 : 0); });
    return { ...frame, profile, pos, score, tries, drift: f.drift, points, decisions, ...measure(f) };
  }
}
