// Biquad IIR filters (RBJ audio EQ cookbook).

export class Biquad {
  constructor(b0, b1, b2, a1, a2) {
    Object.assign(this, { b0, b1, b2, a1, a2 });
  }
  /** Filters x in place. */
  process(x) {
    const { b0, b1, b2, a1, a2 } = this;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const x0 = x[i];
      const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1;
      x1 = x0;
      y2 = y1;
      y1 = y0;
      x[i] = y0;
    }
    return x;
  }
}

export function design(type, fs, f0, Q = Math.SQRT1_2, gainDb = 0) {
  const w0 = (2 * Math.PI * f0) / fs;
  const cw = Math.cos(w0);
  const sw = Math.sin(w0);
  const alpha = sw / (2 * Q);
  const A = Math.pow(10, gainDb / 40);
  let b0, b1, b2, a0, a1, a2;
  switch (type) {
    case 'lowpass':
      b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = (1 - cw) / 2;
      a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha;
      break;
    case 'highpass':
      b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = (1 + cw) / 2;
      a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha;
      break;
    case 'peaking':
      b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A;
      a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A;
      break;
    case 'highshelf': {
      const sa = 2 * Math.sqrt(A) * (sw / 2) * Math.SQRT2;
      b0 = A * ((A + 1) + (A - 1) * cw + sa);
      b1 = -2 * A * ((A - 1) + (A + 1) * cw);
      b2 = A * ((A + 1) + (A - 1) * cw - sa);
      a0 = (A + 1) - (A - 1) * cw + sa;
      a1 = 2 * ((A - 1) - (A + 1) * cw);
      a2 = (A + 1) - (A - 1) * cw - sa;
      break;
    }
    default:
      throw new Error('unknown filter ' + type);
  }
  return new Biquad(b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0);
}

// Q values of a 4th-order Butterworth split into two biquads.
const BUTTER4_Q = [0.5412, 1.3066];

/** 4th-order Butterworth band-pass (high-pass at lo, low-pass at hi), in place. */
export function bandpass(x, fs, lo, hi) {
  if (lo > 0) for (const q of BUTTER4_Q) design('highpass', fs, lo, q).process(x);
  if (hi < fs / 2 - 1) for (const q of BUTTER4_Q) design('lowpass', fs, hi, q).process(x);
  return x;
}

export function lowpass(x, fs, f, order4 = true) {
  if (order4) for (const q of BUTTER4_Q) design('lowpass', fs, f, q).process(x);
  else design('lowpass', fs, f).process(x);
  return x;
}
