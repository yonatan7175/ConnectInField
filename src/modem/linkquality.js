// How good the link is, and which speed to use for the next message.
//
// The measure is one number: the signal-to-noise ratio (dB) in the band of the OFDM speeds, where
// everything that disturbs the signal counts as noise: hiss, distortion, other sounds, late echoes.
// Every OFDM frame measures it, also one that could not be decoded (ofdm-demod.js). An FSK frame
// cannot, so for FSK it is estimated from the tone that starts every transmission.
import { SR, SPEEDS } from './profiles.js';
import { warmupTone } from './modulator.js';
import { fft } from '../dsp/fft.js';

/**
 * The SNR each speed needs, in the order of SPEEDS. On 480 random simulated links (tests/links.js), 90% of
 * those that measured this much delivered every frame, whichever speed did the measuring.
 */
export const NEEDS = [-6, -5, -4, -2, -1, 1, 6, 9.5, 12.5, 15.5];
const MARGIN = 2; // dB. A failed message costs more time than a slightly slower one
const FSK_LIMIT = 5; // the tone says nothing about distortion, so from FSK go no further than this step (OFDM 2)

const L = 1024; // 128 ms analysis window
const hannW = Float64Array.from({ length: L }, (_, n) => 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / L));

/**
 * SNR from the warm-up tone that ends just before sample `end`: a steady tone's echo is the same
 * tone, so what surrounds it in the spectrum is noise.
 * Returns null when the sound there is not a steady tone at `freq` (for example, when the frame
 * is not the first of its transmission).
 */
export function warmupSnr(x, end, freq) {
  const start = end - Math.round(0.03 * SR) - L;
  if (start < 0) return null;
  const re = Float64Array.from({ length: L }, (_, n) => x[start + n] * hannW[n]), im = new Float64Array(L);
  fft(re, im);
  const bin = (f) => (f * L) / SR;
  const p = (k) => re[k] * re[k] + im[k] * im[k];
  const k0 = Math.round(bin(freq));
  let tone = 0, band = 0, bins = 0;
  const noise = [];
  for (let k = k0 - 3; k <= k0 + 3; k++) tone += p(k);
  for (let k = Math.ceil(bin(500)); k <= bin(2100); k++) {
    band += p(k);
    bins++;
    if (Math.abs(k - k0) > 10) noise.push(p(k));
  }
  noise.sort((a, b) => a - b);
  const floor = noise[noise.length >> 1] / Math.LN2; // median -> mean
  tone -= 7 * floor;
  // A data frame spreads its energy over many tones; here nearly all of it must be in one.
  if (!(tone > 10 * floor) || tone < 0.6 * (band - bins * floor)) return null;
  // Tone energy / noise per Hz, then the noise of a 3 kHz band. The tone sits where the link is
  // good, while OFDM feels all of its band: taking 3 dB off made both fit the same NEEDS.
  return 10 * Math.log10(((tone / Math.max(floor, 1e-30)) * (SR / L)) / 3000) - 3;
}

/** The SNR to count on, out of those of a transmission's frames: that of the weaker ones. */
export const typicalSnr = (list) => (list.length ? [...list].sort((a, b) => a - b)[(list.length - 1) >> 2] : null);

/** The SNR of a recording that demodulate() went through, or null. */
export function recordingSnr(x, { frames, peaks }, profile) {
  if (profile.kind === 'ofdm') return typicalSnr(frames.map((f) => f.snr));
  return peaks.length ? warmupSnr(x, peaks[0], warmupTone(profile)) : null;
}

/**
 * Which speed to use for the next message.
 *  snr   as measured now (dB), or null
 *  step  the speed that was heard
 *  lost  share of its frames that did not arrive (0..1)
 * Returns { id, step, snr, lost, reason, weak, change }; reason is a short explanation in Hebrew.
 */
export function recommend({ snr = null, step, lost = 0 }) {
  const fsk = SPEEDS[step - 1].kind === 'fsk';
  let best = step;
  let reason = 'לא נמדד אות';
  if (snr != null) {
    best = Math.max(1, NEEDS.filter((need) => snr >= need + MARGIN).length);
    if (fsk) best = Math.min(best, FSK_LIMIT);
    reason = `אות ${snrWord(snr)} (⁦${Math.round(snr)} dB⁩)`; // LRI…PDI: keeps "24 dB" in order in RTL text
  }
  if (lost > 0.2) {
    best = Math.min(best, fsk ? Math.max(1, step - 1) : step); // OFDM's SNR already knows about the losses
    reason += `, אבדו ${Math.round(lost * 100)}% מהמסגרות`;
  }
  return { id: SPEEDS[best - 1].id, step: best, snr, lost, reason, weak: snr != null && snr < NEEDS[0] + MARGIN, change: best !== step };
}

export function snrWord(snr) {
  if (snr >= 14) return 'חזק מאוד';
  if (snr >= 8) return 'חזק';
  if (snr >= 1) return 'בינוני';
  if (snr >= -3) return 'חלש';
  return 'חלש מאוד';
}
