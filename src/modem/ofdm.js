// OFDM profiles: ~100 carriers at once, each carrying 1 (BPSK) or 2 (QPSK) bits in its
// phase, or 4 (16-QAM) in phase and amplitude, with a cyclic prefix (guard interval) that swallows room and radio echoes.
// This is how voice-channel data modems get speed (Codec2/FreeDV DATAC, DRM, Wi-Fi);
// FSK sends one tone at a time and tops out at ~500 bit/s in a 2 kHz band.
//
// Frame: [sync chirp][silence][reference symbol][data symbols...], symbol = [CP][N samples].
// One carrier in `pilotEvery` is a pilot: a known value in every symbol.
// Receiver:
//   1. channel from the reference symbol;
//   2. per symbol, the pilots measure the phase drift a clock mismatch causes (a phase
//      that grows with carrier frequency × time) without relying on any decision;
//   3. if the CRC fails, the Viterbi output is re-encoded and used as known values for
//      a joint estimate of channel + drift over the whole frame, then decoded again.
import { SR, AMP, REF_RMS } from './profiles.js';
import { chirpRef } from './modulator.js';
import { bytesToBits, convEncode, interleave, prbs } from './fec.js';
import { softToFrameBytes, unpackFrame } from './frame.js';
import { fft } from '../dsp/fft.js';
import { mulberry32 } from '../dsp/rng.js';

const S2 = Math.SQRT1_2;
// 16-QAM: each axis carries a sign bit and a size bit (Gray: neighbours differ in one bit).
const S10 = 1 / Math.sqrt(10);
const qamAxis = (sign, small) => (sign ? -1 : 1) * (small ? 1 : 3) * S10;

/** Coded, interleaved, scrambled bits of one frame, padded to fill whole OFDM symbols. */
export function frameBits(fb, profile) {
  const coded = interleave(convEncode(bytesToBits(fb)));
  const n = profile.nSym * profile.bps;
  const bits = new Uint8Array(n);
  for (let i = 0; i < n; i++) bits[i] = (i < profile.codedBits ? coded[i] : 0) ^ prbs(i);
  return bits;
}

/** Bits -> constellation points (Gray 16-QAM, QPSK or BPSK), one per data carrier per symbol. */
export function mapBits(bits, profile) {
  const { nSym, bps } = profile;
  const re = new Float64Array(nSym), im = new Float64Array(nSym);
  const sym = new Uint8Array(nSym);
  for (let j = 0; j < nSym; j++) {
    if (bps === 4) {
      const [a, b, c, d] = bits.subarray(4 * j, 4 * j + 4);
      re[j] = qamAxis(a, c);
      im[j] = qamAxis(b, d);
      sym[j] = (a << 3) | (b << 2) | (c << 1) | d;
    } else if (bps === 2) {
      const b0 = bits[2 * j], b1 = bits[2 * j + 1];
      re[j] = (1 - 2 * b0) * S2;
      im[j] = (1 - 2 * b1) * S2;
      sym[j] = (b0 << 1) | b1;
    } else {
      re[j] = 1 - 2 * bits[j];
      sym[j] = bits[j];
    }
  }
  return { re, im, sym };
}

const refCache = new Map();
/** Known values: the reference symbol (every carrier) and the pilots (same values). */
function reference(profile) {
  const key = `${profile.nfft}:${profile.kLo}:${profile.nc}`;
  let r = refCache.get(key);
  if (r) return r;
  const rnd = mulberry32(0x0fd3 + profile.nc);
  const re = new Float64Array(profile.nc), im = new Float64Array(profile.nc);
  for (let c = 0; c < profile.nc; c++) {
    const q = Math.floor(rnd() * 4);
    re[c] = (q & 2 ? -1 : 1) * S2;
    im[c] = (q & 1 ? -1 : 1) * S2;
  }
  r = { re, im };
  refCache.set(key, r);
  return r;
}

/** Full carrier values of data symbol s: pilots from the reference, data from X. */
function carriers(s, Xre, Xim, ref, profile) {
  const { nc, dataIdx, ndc } = profile;
  const re = Float64Array.from(ref.re), im = Float64Array.from(ref.im);
  for (let d = 0; d < ndc; d++) {
    re[dataIdx[d]] = Xre[s * ndc + d];
    im[dataIdx[d]] = Xim[s * ndc + d];
  }
  void nc;
  return { re, im };
}

/** One OFDM symbol (with cyclic prefix) from carrier values, written at out[pos]. */
function writeSymbol(out, pos, cre, cim, profile, scale) {
  const { nfft, cp, kLo, nc } = profile;
  const re = new Float64Array(nfft), im = new Float64Array(nfft);
  for (let c = 0; c < nc; c++) {
    const k = kLo + c;
    re[k] = cre[c];
    im[k] = cim[c];
    re[nfft - k] = cre[c];
    im[nfft - k] = -cim[c];
  }
  fft(re, im, true);
  const clip = profile.clip ?? 0.55;
  for (let n = 0; n < nfft + cp; n++) {
    let v = re[(n - cp + nfft) % nfft] * scale;
    if (v > clip) v = clip;
    else if (v < -clip) v = -clip;
    out[pos + n] = v;
  }
}

export function ofdmModulate(profile, frames, { warmupMs = 300, tailMs = 100 } = {}) {
  const { chirpLen, frameLen, symLen, nOfdm, nc, nfft } = profile;
  const warm = Math.round((warmupMs / 1000) * SR);
  const tail = Math.round((tailMs / 1000) * SR);
  const total = warm + frames.length * frameLen + tail;
  const out = new Float32Array(total);
  const chirp = chirpRef(profile);
  // Warm-up tone (keys the radio before data), as in the FSK profiles.
  const warmF = profile.tones[profile.tones.length >> 1];
  const fade = Math.round(0.01 * SR);
  for (let n = 0; n < warm; n++) {
    let w = 1;
    if (n < fade) w = n / fade;
    else if (n >= warm - fade) w = (warm - 1 - n) / fade;
    out[n] = AMP * w * Math.sin((2 * Math.PI * warmF * n) / SR);
  }
  // rms of the IFFT output is sqrt(2·nc)/nfft per unit carrier: scale to the target rms.
  const scale = ((profile.rms ?? 0.17) * nfft) / Math.sqrt(2 * nc);
  const ref = reference(profile);
  const layout = { warmup: warm, frames: [], total };
  let pos = warm;
  for (const fb of frames) {
    for (let n = 0; n < chirpLen; n++) out[pos + n] = AMP * chirp.I[n];
    const dataStart = pos + chirpLen + profile.gap;
    writeSymbol(out, dataStart, ref.re, ref.im, profile, scale);
    const { re, im, sym } = mapBits(frameBits(fb, profile), profile);
    for (let s = 0; s < nOfdm; s++) {
      const c = carriers(s, re, im, ref, profile);
      writeSymbol(out, dataStart + (1 + s) * symLen, c.re, c.im, profile, scale);
    }
    layout.frames.push({ chirpStart: pos, dataStart, end: pos + frameLen, symbols: sym, idx: fb[2], bytes: fb });
    pos += frameLen;
  }
  return { samples: out, layout };
}

/** Symbols the UI compares against (constellation indices), for a frame's bytes. */
export function ofdmSymbols(fb, profile) {
  return mapBits(frameBits(fb, profile), profile).sym;
}

/** FFT of every symbol of a frame: Y[i][c] for i = 0 (reference) .. nOfdm. */
export function receive(x, dataStart, profile) {
  const { nfft, cp, kLo, nc, nOfdm, symLen } = profile;
  const guard = profile.guard ?? Math.min(32, cp >> 2);
  const Yr = [], Yi = [];
  for (let i = 0; i <= nOfdm; i++) {
    const st = dataStart + i * symLen + cp - guard;
    const re = new Float64Array(nfft), im = new Float64Array(nfft);
    for (let n = 0; n < nfft; n++) {
      const j = st + n;
      re[n] = j >= 0 && j < x.length ? x[j] : 0;
    }
    fft(re, im);
    // Undo the window advance (a linear phase) so the channel is smooth across carriers.
    const yr = new Float64Array(nc), yi = new Float64Array(nc);
    for (let c = 0; c < nc; c++) {
      const k = kLo + c;
      const ph = (2 * Math.PI * k * guard) / nfft;
      const cr = Math.cos(ph), ci = -Math.sin(ph);
      yr[c] = re[k] * cr - im[k] * ci;
      yi[c] = re[k] * ci + im[k] * cr;
    }
    Yr.push(yr);
    Yi.push(yi);
  }
  return { Yr, Yi };
}

/**
 * Phase a + b·c that best explains rotations e at carrier positions pos (sorted).
 * The slope comes from neighbouring pairs, so large total rotations are not ambiguous.
 */
function fitPhase(pos, er, ei) {
  let sr = 0, si = 0, step = 0, n = 0;
  for (let i = 1; i < pos.length; i++) {
    sr += er[i] * er[i - 1] + ei[i] * ei[i - 1];
    si += ei[i] * er[i - 1] - er[i] * ei[i - 1];
    step += pos[i] - pos[i - 1];
    n++;
  }
  const b = n ? Math.atan2(si, sr) / (step / n) : 0;
  let ar = 0, ai = 0;
  for (let i = 0; i < pos.length; i++) {
    const cr = Math.cos(b * pos[i]), ci = -Math.sin(b * pos[i]);
    ar += er[i] * cr - ei[i] * ci;
    ai += er[i] * ci + ei[i] * cr;
  }
  return { a: Math.atan2(ai, ar), b };
}

const rot = (r, i, ph) => {
  const c = Math.cos(ph), s = Math.sin(ph);
  return [r * c - i * s, r * s + i * c];
};

/** Noise per carrier and per-symbol noise bursts, from residuals Y - H·K on all carriers. */
function noise(Yr, Yi, Hr, Hi, Kr, Ki, profile) {
  const { nOfdm, nc } = profile;
  const sig2 = new Float64Array(nc), eta = new Float64Array(nOfdm);
  const res = new Float64Array(nOfdm * nc);
  for (let s = 0; s < nOfdm; s++) {
    for (let c = 0; c < nc; c++) {
      const j = s * nc + c;
      const pr = Hr[j] * Kr[j] - Hi[j] * Ki[j], pi = Hr[j] * Ki[j] + Hi[j] * Kr[j];
      const dr = Yr[s + 1][c] - pr, di = Yi[s + 1][c] - pi;
      res[j] = dr * dr + di * di;
      sig2[c] += res[j] / nOfdm;
    }
  }
  // Smooth across neighbouring carriers (only a few symbols per carrier).
  const sm = new Float64Array(nc);
  for (let c = 0; c < nc; c++) {
    let a = 0, m = 0;
    for (let d = -2; d <= 2; d++) if (c + d >= 0 && c + d < nc) { a += sig2[c + d]; m++; }
    sm[c] = a / m;
  }
  let mean = 0;
  for (let c = 0; c < nc; c++) mean += sm[c] / nc;
  for (let c = 0; c < nc; c++) sig2[c] = Math.max(sm[c], 1e-3 * mean, 1e-15);
  for (let s = 0; s < nOfdm; s++) {
    let a = 0;
    for (let c = 0; c < nc; c++) a += res[s * nc + c] / sig2[c];
    eta[s] = Math.max(0.3, a / nc);
  }
  return { sig2, eta };
}

/** LLRs (soft > 0 means bit 1) for the data carriers. */
function llrs(Yr, Yi, Hr, Hi, nz, profile) {
  const { nOfdm, nc, ndc, dataIdx, bps, codedBits, nSym } = profile;
  const soft = new Float64Array(Math.max(nSym * bps, codedBits));
  const post = new Float32Array(nSym * (1 << bps));
  const dec = new Uint8Array(nSym);
  const clamp = (z) => Math.max(-20, Math.min(20, z));
  let q = 0;
  for (let s = 0; s < nOfdm; s++) {
    for (let d = 0; d < ndc; d++) {
      const c = dataIdx[d];
      const j = s * ndc + d;
      const h = s * nc + c;
      const yr = Yr[s + 1][c], yi = Yi[s + 1][c];
      const wr = yr * Hr[h] + yi * Hi[h]; // W = Y·conj(H)
      const wi = yi * Hr[h] - yr * Hi[h];
      const v = nz.sig2[c] * nz.eta[s];
      if (bps === 4) {
        const g = Hr[h] * Hr[h] + Hi[h] * Hi[h] + 1e-30;
        // Per axis: likelihood of the 4 levels, then of each bit.
        const axis = (z) => {
          const e = [[0, 0], [0, 1], [1, 0], [1, 1]].map(([sg, sm]) => (-((z - qamAxis(sg, sm)) ** 2) * g) / v);
          const m = Math.max(...e);
          const p = e.map((t) => Math.exp(t - m) + 1e-12);
          const sum = p[0] + p[1] + p[2] + p[3];
          return p.map((t) => t / sum);
        };
        const pr = axis(wr / g), pi = axis(wi / g);
        soft[4 * j] = clamp(Math.log((pr[2] + pr[3]) / (pr[0] + pr[1])));
        soft[4 * j + 1] = clamp(Math.log((pi[2] + pi[3]) / (pi[0] + pi[1])));
        soft[4 * j + 2] = clamp(Math.log((pr[1] + pr[3]) / (pr[0] + pr[2])));
        soft[4 * j + 3] = clamp(Math.log((pi[1] + pi[3]) / (pi[0] + pi[2])));
        let bk = 0;
        for (let k = 0; k < 16; k++) {
          const P = pr[((k >> 3) << 1) | ((k >> 1) & 1)] * pi[(((k >> 2) & 1) << 1) | (k & 1)];
          post[j * 16 + k] = P;
          if (P > post[j * 16 + bk]) bk = k;
        }
        dec[j] = bk;
        q += post[j * 16 + bk];
      } else if (bps === 2) {
        const l0 = clamp((-2 * Math.SQRT2 * wr) / v), l1 = clamp((-2 * Math.SQRT2 * wi) / v);
        soft[2 * j] = l0;
        soft[2 * j + 1] = l1;
        const p0 = 1 / (1 + Math.exp(-l0)), p1 = 1 / (1 + Math.exp(-l1)); // P(bit = 1)
        const P = [(1 - p0) * (1 - p1), (1 - p0) * p1, p0 * (1 - p1), p0 * p1];
        let bk = 0;
        for (let k = 0; k < 4; k++) { post[j * 4 + k] = P[k]; if (P[k] > P[bk]) bk = k; }
        dec[j] = bk;
        q += P[bk];
      } else {
        const l = clamp((-4 * wr) / v);
        soft[j] = l;
        const p = 1 / (1 + Math.exp(-l));
        post[j * 2] = 1 - p;
        post[j * 2 + 1] = p;
        dec[j] = p > 0.5 ? 1 : 0;
        q += Math.max(p, 1 - p);
      }
    }
  }
  return { soft: soft.subarray(0, codedBits), post, dec, quality: q / nSym };
}

/** Equalized data points Y/H (for the constellation plot), interleaved re, im. */
function points(Yr, Yi, Hr, Hi, profile) {
  const { nOfdm, nc, ndc, dataIdx } = profile;
  const out = new Float32Array(2 * nOfdm * ndc);
  for (let s = 0; s < nOfdm; s++) {
    for (let d = 0; d < ndc; d++) {
      const c = dataIdx[d], h = s * nc + c, j = s * ndc + d;
      const m = Hr[h] * Hr[h] + Hi[h] * Hi[h] + 1e-30;
      out[2 * j] = (Yr[s + 1][c] * Hr[h] + Yi[s + 1][c] * Hi[h]) / m;
      out[2 * j + 1] = (Yi[s + 1][c] * Hr[h] - Yr[s + 1][c] * Hi[h]) / m;
    }
  }
  return out;
}

const qamLevel = (z) => (z < 0 ? -1 : 1) * (Math.abs(z) < 2 * S10 ? 1 : 3) * S10;
const hard = (zr, zi, bps) => (bps === 4 ? [qamLevel(zr), qamLevel(zi)] : bps === 2 ? [(zr < 0 ? -1 : 1) * S2, (zi < 0 ? -1 : 1) * S2] : [zr < 0 ? -1 : 1, 0]);

export function ofdmDemodFrame(x, chirpEnd, profile) {
  const { nOfdm, nc, bps, pilots, isPilot } = profile;
  const dataStart = chirpEnd + profile.gap;
  const { Yr, Yi } = receive(x, dataStart, profile);
  const ref = reference(profile);
  const N = nOfdm * nc;
  const Hr = new Float64Array(N), Hi = new Float64Array(N); // channel used for symbol s
  const Kr = new Float64Array(N), Ki = new Float64Array(N); // known/decided value of each carrier

  // Pass 1: channel from the reference symbol; pilots track the drift; data averaged in.
  const hr = new Float64Array(nc), hi = new Float64Array(nc);
  for (let c = 0; c < nc; c++) {
    hr[c] = Yr[0][c] * ref.re[c] + Yi[0][c] * ref.im[c]; // H = Y·conj(R)
    hi[c] = Yi[0][c] * ref.re[c] - Yr[0][c] * ref.im[c];
  }
  const mu = profile.mu ?? 0.3;
  const per = new Float64Array(pilots.length), pei = new Float64Array(pilots.length);
  for (let s = 0; s < nOfdm; s++) {
    const Y1r = Yr[s + 1], Y1i = Yi[s + 1];
    // Pilot rotation relative to the current channel: e = Y·conj(H·R).
    pilots.forEach((c, i) => {
      const pr = hr[c] * ref.re[c] - hi[c] * ref.im[c], pi = hr[c] * ref.im[c] + hi[c] * ref.re[c];
      per[i] = Y1r[c] * pr + Y1i[c] * pi;
      pei[i] = Y1i[c] * pr - Y1r[c] * pi;
    });
    const f = fitPhase(pilots, per, pei);
    for (let c = 0; c < nc; c++) {
      [hr[c], hi[c]] = rot(hr[c], hi[c], f.a + f.b * c);
      const j = s * nc + c;
      Hr[j] = hr[c];
      Hi[j] = hi[c];
      let kr, ki;
      if (isPilot[c]) {
        kr = ref.re[c];
        ki = ref.im[c];
      } else {
        const m = hr[c] * hr[c] + hi[c] * hi[c] + 1e-30;
        [kr, ki] = hard((Y1r[c] * hr[c] + Y1i[c] * hi[c]) / m, (Y1i[c] * hr[c] - Y1r[c] * hi[c]) / m, bps);
      }
      Kr[j] = kr;
      Ki[j] = ki;
      // Average the channel over symbols: Y / K = Y·conj(K) / |K|².
      const km = kr * kr + ki * ki;
      hr[c] = (1 - mu) * hr[c] + (mu * (Y1r[c] * kr + Y1i[c] * ki)) / km;
      hi[c] = (1 - mu) * hi[c] + (mu * (Y1i[c] * kr - Y1r[c] * ki)) / km;
    }
  }
  let nz = noise(Yr, Yi, Hr, Hi, Kr, Ki, profile);
  let L = llrs(Yr, Yi, Hr, Hi, nz, profile);
  let bytes = softToFrameBytes(L.soft, profile);
  let frame = unpackFrame(bytes);
  let passes = 1;

  // Pass 2/3: re-encode what Viterbi decided and use every carrier as a pilot.
  const allPos = Array.from({ length: nc }, (_, c) => c);
  const er = new Float64Array(nc), ei = new Float64Array(nc);
  for (let it = 0; it < 2 && !frame.crcOk; it++) {
    passes++;
    const { re, im } = mapBits(frameBits(bytes, profile), profile);
    const Zr = [], Zi = [];
    for (let s = 0; s <= nOfdm; s++) {
      const k = s ? carriers(s - 1, re, im, ref, profile) : ref;
      const zr = new Float64Array(nc), zi = new Float64Array(nc);
      for (let c = 0; c < nc; c++) {
        const km = k.re[c] * k.re[c] + k.im[c] * k.im[c];
        zr[c] = (Yr[s][c] * k.re[c] + Yi[s][c] * k.im[c]) / km;
        zi[c] = (Yi[s][c] * k.re[c] - Yr[s][c] * k.im[c]) / km;
        if (s) { Kr[(s - 1) * nc + c] = k.re[c]; Ki[(s - 1) * nc + c] = k.im[c]; }
      }
      Zr.push(zr);
      Zi.push(zi);
    }
    // Rotation from one symbol to the next (summed over the frame) -> drift a + b·c.
    for (let c = 0; c < nc; c++) {
      let sr = 0, si = 0;
      for (let s = 1; s <= nOfdm; s++) {
        sr += Zr[s][c] * Zr[s - 1][c] + Zi[s][c] * Zi[s - 1][c];
        si += Zi[s][c] * Zr[s - 1][c] - Zr[s][c] * Zi[s - 1][c];
      }
      er[c] = sr;
      ei[c] = si;
    }
    const d = fitPhase(allPos, er, ei);
    for (let c = 0; c < nc; c++) {
      let ar = 0, ai = 0;
      for (let s = 0; s <= nOfdm; s++) {
        const [r, i] = rot(Zr[s][c], Zi[s][c], -s * (d.a + d.b * c));
        ar += r;
        ai += i;
      }
      ar /= nOfdm + 1;
      ai /= nOfdm + 1;
      for (let s = 0; s < nOfdm; s++) {
        const j = s * nc + c;
        [Hr[j], Hi[j]] = rot(ar, ai, (s + 1) * (d.a + d.b * c));
      }
    }
    nz = noise(Yr, Yi, Hr, Hi, Kr, Ki, profile);
    L = llrs(Yr, Yi, Hr, Hi, nz, profile);
    bytes = softToFrameBytes(L.soft, profile);
    frame = unpackFrame(bytes);
  }

  // Per-carrier gain (for the UI) and SNR.
  const gains = new Float64Array(nc);
  let gmax = 0;
  for (let c = 0; c < nc; c++) {
    gains[c] = Hr[c] * Hr[c] + Hi[c] * Hi[c];
    gmax = Math.max(gmax, gains[c]);
  }
  let snr = 0;
  // Link quality on the shared scale (linkquality.js): C/N0 = per-carrier SNR × bin width ×
  // number of carriers (all the power, as if on one tone), normalised to the FSK transmit
  // level, geometric mean over the carriers in 600–2000 Hz.
  let lsum = 0, ln = 0, mutedSyms = 0;
  const df = SR / profile.nfft;
  const lvl = (REF_RMS / (profile.rms ?? 0.17)) ** 2;
  for (let c = 0; c < nc; c++) {
    snr += gains[c] / nz.sig2[c] / nc;
    const f = profile.tones[c];
    if (f >= 600 && f <= 2000) {
      lsum += Math.log10(Math.max(1e-9, (gains[c] / nz.sig2[c]) * df * nc * lvl));
      ln++;
    }
    gains[c] = Math.max(gains[c] / (gmax || 1), 1e-3);
  }
  // Symbols with almost no energy (squelch closed, dropout).
  {
    let tot = 0;
    const e = new Float64Array(nOfdm);
    for (let s = 0; s < nOfdm; s++) { for (let c = 0; c < nc; c++) e[s] += Yr[s + 1][c] ** 2 + Yi[s + 1][c] ** 2; tot += e[s] / nOfdm; }
    for (let s = 0; s < nOfdm; s++) if (e[s] < 0.1 * tot) mutedSyms++;
  }
  return {
    ...frame,
    ok: frame.crcOk,
    dataStart,
    timing: [0, 0],
    decisions: L.dec,
    energies: L.post,
    gains,
    echo: new Float64Array(1),
    quality: L.quality,
    snrDb: 10 * Math.log10(snr || 1e-9),
    link: { cn0: ln ? 10 * (lsum / ln) : null, muted: mutedSyms / nOfdm },
    carrierSnr: Float32Array.from({ length: nc }, (_, c) => 10 * Math.log10((Hr[c] * Hr[c] + Hi[c] * Hi[c]) / nz.sig2[c] + 1e-9)),
    points: points(Yr, Yi, Hr, Hi, profile),
    passes,
  };
}
