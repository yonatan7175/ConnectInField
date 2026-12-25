// Link quality and profile recommendation.
//
// Measured on the warm-up tone at the start of every transmission (every profile has one):
// a steady tone's echo is the same tone, so the spectrum around it is pure noise. That
// gives the link's C/N0 (signal power / noise power per Hz) independent of the profile,
// which the profile's own frames cannot: FSK counts room echo as noise and saturates.
// Shown as SNR in a 3 kHz voice channel: SNR = C/N0 − 34.8 dB.
import { SR, REF_RMS } from './profiles.js';
import { fft } from '../dsp/fft.js';

export const cn0ToSnr = (cn0) => cn0 - 10 * Math.log10(3000);

const L = 1024; // 128 ms analysis window
const hannW = (() => { const w = new Float64Array(L); for (let n = 0; n < L; n++) w[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / L); return w; })();

/**
 * SNR (dB, 3 kHz) of the warm-up tone that ends just before sample `chirpStart`.
 * Returns null when the audio there is not a steady tone at `freq` (e.g. a frame that is
 * not the first of its transmission, or a warm-up shorter than ~170 ms).
 */
export function warmupSnr(x, chirpStart, freq, level = REF_RMS) {
  const end = chirpStart - Math.round(0.03 * SR);
  const start = end - L;
  if (start < 0) return null;
  const re = new Float64Array(L), im = new Float64Array(L);
  let tot = 0;
  for (let n = 0; n < L; n++) { re[n] = x[start + n] * hannW[n]; tot += x[start + n] ** 2; }
  if (tot <= 0) return null;
  fft(re, im);
  const p = (k) => re[k] * re[k] + im[k] * im[k];
  const k0 = Math.round((freq * L) / SR);
  let tone = 0;
  for (let k = k0 - 3; k <= k0 + 3; k++) tone += p(k);
  const noise = [];
  for (let k = Math.ceil((500 * L) / SR); k <= Math.floor((2100 * L) / SR); k++) if (Math.abs(k - k0) > 10) noise.push(p(k));
  noise.sort((a, b) => a - b);
  const nBin = noise[noise.length >> 1] / Math.LN2; // median → mean for |noise|²
  // Is this a steady tone at `freq`? Most of the in-band energy above the noise floor must be
  // in the tone's bins (a data frame spreads it over many tones), and it must stand out.
  let band = 0, nb = 0;
  for (let k = Math.ceil((500 * L) / SR); k <= Math.floor((2100 * L) / SR); k++) { band += p(k); nb++; }
  const toneOnly = tone - 7 * nBin;
  const excess = band - nb * nBin;
  if (toneOnly < 10 * nBin || toneOnly < 0.6 * excess) return null;
  // C/N0 = (tone energy summed over its bins / noise per bin) · SR / L (Hann window, Parseval).
  const cn0 = 10 * Math.log10((toneOnly / Math.max(nBin, 1e-30)) * (SR / L));
  void level;
  return { snr: cn0ToSnr(cn0), cn0 };
}

/**
 * Warm-up SNR (dB, 3 kHz) at which each profile still delivers ≥ 90% of frames: the worst of
 * white noise, babble and engine noise, measured with tests/calib.html on real laptop → iPhone
 * recordings (Dec 2026):          white  babble  engine
 *   turbo                          13.6   16.3    19.0
 *   fast                            5.1    9.1     4.1
 *   normal                          2.2    0.9     1.0
 *   robust                         −5.3    2.0     0.4
 * Room echo is not in these numbers (a steady tone's echo is the same tone); it shows up as
 * lost frames, which recommend() handles separately.
 */
export const NEEDS = { turbo: 19, fast: 9, normal: 3, robust: 0 };
export const MARGIN_DB = 3;
export const SPEED_ORDER = ['turbo', 'fast', 'normal', 'robust'];

/**
 * Fading along one transmission, from its decoded frames' own link estimates (frame.link:
 * cn0 and the share of muted symbols). Absolute levels differ between profiles, but within
 * one transmission the changes are real: a frame 4 dB below the others, or a squelch that
 * closed during a frame, means fades. Turbo is the profile that suffers most from them.
 *  frames  [{ pos, link }] in time order, only frames that decoded
 * Returns { fading, drop } — drop (dB ≤ 0): how far the worst frame fell below the first,
 * to correct a warm-up SNR that was measured at a good moment.
 */
export function fadeStats(frames) {
  const v = frames.filter((f) => f.link?.cn0 != null).map((f) => ({ snr: cn0ToSnr(f.link.cn0), muted: f.link.muted ?? 0 }));
  if (!v.length) return { fading: false, drop: 0 };
  const s = v.map((x) => x.snr).sort((a, b) => a - b);
  const med = s[s.length >> 1];
  const maxMuted = Math.max(...v.map((x) => x.muted));
  return {
    fading: maxMuted >= 0.03 || med - s[0] >= 4,
    drop: Math.max(-20, Math.min(0, s[0] - v[0].snr)),
  };
}

/**
 * Recommendation for the next transmission.
 *  snr      warm-up SNR of the last transmission (dB) or null if not measured
 *  current  id of the profile that was heard
 *  lost     share of frames that failed in the last transmission (0..1)
 *  fade     fadeStats() of its frames
 *  extraTones  it used a faster slider setting than its profile's default (less protection)
 * Returns { id, snr, lost, reason, weak, change } — reason is a short Hebrew explanation.
 */
export function recommend({ snr = null, current = null, lost = 0, fade = null, extraTones = false }) {
  if (snr == null && current == null) return null;
  let id = 'robust';
  let reason;
  if (snr != null) {
    snr += fade?.drop ?? 0;
    for (const p of SPEED_ORDER) if (snr >= NEEDS[p] + MARGIN_DB) { id = p; break; }
    reason = `אות ${snrWord(snr)} (\u2066${Math.round(snr)} dB\u2069)`; // LRI…PDI: keeps "24 dB" in order in RTL text
  } else {
    id = current;
    reason = 'לא נמדד אות';
  }
  if (fade?.fading) {
    // Fades: Turbo loses whole frames in them even when the average signal is strong.
    if (id === 'turbo') id = 'fast';
    reason += ', יש דעיכות';
  }
  if (current && SPEED_ORDER.includes(current)) {
    const ci = SPEED_ORDER.indexOf(current);
    if (lost > 0.2) {
      // Frames are being lost (echo, fades, squelch): go at least one step slower.
      const slower = SPEED_ORDER[Math.min(SPEED_ORDER.length - 1, ci + 1)];
      if (SPEED_ORDER.indexOf(id) < SPEED_ORDER.indexOf(slower)) id = slower;
      reason += `, אבדו ${Math.round(lost * 100)}% מהמסגרות`;
    } else if (lost > 0.05 && SPEED_ORDER.indexOf(id) < ci) {
      // Some loss already: do not go faster than now.
      id = current;
      reason += `, אבדו ${Math.round(lost * 100)}% מהמסגרות`;
    }
  }
  if (extraTones && lost > 0.05) reason += '. אפשר גם להחזיר את הסרגל למומלץ';
  const weak = snr != null && snr < NEEDS.robust + MARGIN_DB;
  return { id, snr, lost, reason, weak, change: current != null && id !== current };
}

export function snrWord(snr) {
  if (snr >= 25) return 'חזק מאוד';
  if (snr >= 15) return 'חזק';
  if (snr >= 7) return 'בינוני';
  if (snr >= 3) return 'חלש';
  return 'חלש מאוד';
}

/** Share of frames lost so far, from the assembler: rows run 0..maxRow without gaps. */
export function lostShare(asm, maxRowSeen) {
  if (!asm || maxRowSeen == null || maxRowSeen < 0) return 0;
  return Math.max(0, 1 - asm.received / (maxRowSeen + 1));
}
