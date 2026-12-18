// Turns frames into audio: [warm-up tone] then, per frame, [sync chirp][FSK symbols].
import { SR, AMP, CHIRP_F0, CHIRP_F1 } from './profiles.js';
import { frameToSymbols } from './frame.js';
import { ofdmModulate } from './ofdm.js';

const chirpCache = new Map();

/** In-phase and quadrature chirp templates (tapered), used by both sides. */
export function chirpRef(profile) {
  const L = profile.chirpLen;
  let c = chirpCache.get(L);
  if (c) return c;
  const T = L / SR;
  const I = new Float32Array(L);
  const Q = new Float32Array(L);
  const taper = Math.min(64, L >> 3);
  for (let n = 0; n < L; n++) {
    const t = n / SR;
    const ph = 2 * Math.PI * (CHIRP_F0 * t + ((CHIRP_F1 - CHIRP_F0) * t * t) / (2 * T));
    let w = 1;
    if (n < taper) w = 0.5 - 0.5 * Math.cos((Math.PI * n) / taper);
    else if (n >= L - taper) w = 0.5 - 0.5 * Math.cos((Math.PI * (L - 1 - n)) / taper);
    I[n] = w * Math.cos(ph);
    Q[n] = w * Math.sin(ph);
  }
  c = { I, Q, L };
  chirpCache.set(L, c);
  return c;
}

/**
 * frames: array of frame byte arrays (already packed).
 * Returns the samples and a layout describing where everything is.
 */
export function modulate(profile, frames, { warmupMs = 300, tailMs = 100 } = {}) {
  if (profile.kind === 'ofdm') return ofdmModulate(profile, frames, { warmupMs, tailMs });
  const { sps, tones, frameLen, chirpLen } = profile;
  const warm = Math.round((warmupMs / 1000) * SR);
  const tail = Math.round((tailMs / 1000) * SR);
  const total = warm + frames.length * frameLen + tail;
  const out = new Float32Array(total);
  const chirp = chirpRef(profile);

  // Warm-up: steady tone so the radio is fully keyed before data begins.
  const warmF = tones[tones.length >> 1];
  const fade = Math.round(0.01 * SR);
  let phase = 0;
  for (let n = 0; n < warm; n++) {
    let w = 1;
    if (n < fade) w = n / fade;
    else if (n >= warm - fade) w = (warm - 1 - n) / fade;
    out[n] = AMP * w * Math.sin(phase);
    phase += (2 * Math.PI * warmF) / SR;
  }

  const layout = { warmup: warm, frames: [], total };
  let pos = warm;
  for (const fb of frames) {
    const symbols = frameToSymbols(fb, profile);
    for (let n = 0; n < chirpLen; n++) out[pos + n] = AMP * chirp.I[n];
    const dataStart = pos + chirpLen;
    phase = 0;
    for (let s = 0; s < symbols.length; s++) {
      const dp = (2 * Math.PI * tones[symbols[s] * profile.hop + (s % profile.hop)]) / SR;
      const base = dataStart + s * sps;
      for (let n = 0; n < sps; n++) {
        out[base + n] = AMP * Math.sin(phase);
        phase += dp;
      }
    }
    // Short fade-out so the jump into the next chirp does not click.
    const end = dataStart + symbols.length * sps;
    const fo = Math.min(16, sps >> 2);
    for (let n = 1; n <= fo; n++) out[end - n] *= n / (fo + 1);
    layout.frames.push({
      chirpStart: pos,
      dataStart,
      end,
      symbols,
      idx: fb[2],
      bytes: fb,
    });
    pos += frameLen;
  }
  return { samples: out, layout };
}
