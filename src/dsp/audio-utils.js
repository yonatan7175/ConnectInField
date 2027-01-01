// Resampling and WAV encoding.
import { lowpass } from './filters.js';

/** Linear-interpolation resample: output[i] = x(i / ratio). */
export function resampleLinear(x, ratio) {
  const n = Math.floor(x.length * ratio);
  const y = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p = i / ratio;
    const j = Math.floor(p);
    const f = p - j;
    const a = x[j] || 0;
    const b = j + 1 < x.length ? x[j + 1] : a;
    y[i] = a + (b - a) * f;
  }
  return y;
}

/** Converts audio at fsIn to the modem's sample rate, with anti-alias filtering. */
export function toRate(x, fsIn, fsOut) {
  if (fsIn === fsOut) return Float32Array.from(x);
  const y = Float32Array.from(x);
  if (fsOut < fsIn) {
    lowpass(y, fsIn, fsOut * 0.45);
    lowpass(y, fsIn, fsOut * 0.45);
  }
  return resampleLinear(y, fsOut / fsIn);
}

/**
 * Raises the sample rate, for playing. Browsers draw straight lines between the samples, which
 * weakens our highest tones by almost 4 dB; this keeps them (windowed-sinc interpolation).
 */
export function upsample(x, fsIn, fsOut) {
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  const up = fsOut / gcd(fsIn, fsOut), down = fsIn / gcd(fsIn, fsOut);
  const side = 16; // input samples used on each side
  const kernels = Array.from({ length: up }, (_, phase) => Float32Array.from({ length: 2 * side }, (_, k) => {
    const t = k + 1 - side - phase / up;
    return t === 0 ? 1 : (Math.sin(Math.PI * t) / (Math.PI * t)) * (0.5 + 0.5 * Math.cos((Math.PI * t) / side));
  }));
  return Float32Array.from({ length: Math.floor((x.length * up) / down) }, (_, i) => {
    const j = Math.floor((i * down) / up) + 1 - side;
    const kernel = kernels[(i * down) % up];
    let v = 0;
    for (let k = Math.max(0, -j); k < 2 * side && j + k < x.length; k++) v += x[j + k] * kernel[k];
    return v;
  });
}

/** 16-bit mono PCM WAV. */
export function encodeWav(samples, sampleRate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, Math.round(s * 32767), true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}
