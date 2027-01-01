// Turns frames into sound: a warm-up tone, then the frames one after the other.
import { SR, AMP, CHIRP_F0, CHIRP_F1 } from './profiles.js';
import { frameToSymbols } from './frame.js';
import { PREAMBLE, ofdmSound } from './ofdm.js';

const chirpCache = new Map();

/** What marks the start of a frame, and its quarter-turn twin: used by both sides. */
export function syncRef(profile) {
  if (profile.kind === 'ofdm') return PREAMBLE;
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

/** Steady tone in the middle of the band: the radio is fully keyed, and its gain settled, when data begins. */
function warmupSound(n, profile) {
  const w = (2 * Math.PI * warmupTone(profile)) / SR, fade = 0.01 * SR;
  return Float32Array.from({ length: n }, (_, i) => AMP * Math.min(1, i / fade, (n - 1 - i) / fade) * Math.sin(w * i));
}
export const warmupTone = ({ tones }) => tones[tones.length >> 1]; // Hz

/** An FSK frame: sync chirp, then one tone per symbol. */
function fskSound(symbols, profile) {
  const { sps, hop, tones, chirpLen, frameLen } = profile;
  const out = new Float32Array(frameLen);
  out.set(syncRef(profile).I);
  let phase = 0;
  symbols.forEach((v, s) => {
    const dp = (2 * Math.PI * tones[v * hop + (s % hop)]) / SR;
    for (let n = 0; n < sps; n++) {
      out[chirpLen + s * sps + n] = Math.sin(phase);
      phase += dp;
    }
  });
  // Short fade-out so the jump into the next chirp does not click.
  const fo = Math.min(16, sps >> 2);
  for (let n = 1; n <= fo; n++) out[frameLen - n] *= n / (fo + 1);
  return out.map((v) => AMP * v);
}

/**
 * frames: packed frames (byte arrays), all of this profile.
 * Returns the samples and a layout describing where everything is.
 */
export function modulate(profile, frames, { warmupMs = 300, tailMs = 100 } = {}) {
  const warmup = Math.round((warmupMs / 1000) * SR);
  const total = warmup + frames.length * profile.frameLen + Math.round((tailMs / 1000) * SR);
  const samples = new Float32Array(total);
  samples.set(warmupSound(warmup, profile));
  const layout = { warmup, total, frames: [] };
  frames.forEach((bytes, i) => {
    const symbols = frameToSymbols(bytes, profile);
    const start = warmup + i * profile.frameLen;
    samples.set(profile.kind === 'ofdm' ? ofdmSound(symbols, profile) : fskSound(symbols, profile), start);
    layout.frames.push({ start, dataStart: start + syncRef(profile).L, end: start + profile.frameLen, symbols, idx: bytes[2], bytes });
  });
  return { samples, layout };
}
