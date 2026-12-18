// Radix-2 FFT plus the FFT-based helpers built on it (correlation, convolution, PSD).

const tableCache = new Map();

function tables(n) {
  let t = tableCache.get(n);
  if (t) return t;
  const half = n >> 1;
  const cos = new Float64Array(half);
  const sin = new Float64Array(half);
  for (let i = 0; i < half; i++) {
    cos[i] = Math.cos((2 * Math.PI * i) / n);
    sin[i] = Math.sin((2 * Math.PI * i) / n);
  }
  const bits = Math.round(Math.log2(n));
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    let x = i;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    rev[i] = r;
  }
  t = { cos, sin, rev };
  tableCache.set(n, t);
  return t;
}

/** In-place complex FFT. Length must be a power of two. */
export function fft(re, im, inverse = false) {
  const n = re.length;
  const { cos, sin, rev } = tables(n);
  for (let i = 0; i < n; i++) {
    const j = rev[i];
    if (i < j) {
      let t = re[i];
      re[i] = re[j];
      re[j] = t;
      t = im[i];
      im[i] = im[j];
      im[j] = t;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const step = n / size;
    for (let i = 0; i < n; i += size) {
      for (let k = 0, ti = 0; k < half; k++, ti += step) {
        const wr = cos[ti];
        const wi = inverse ? sin[ti] : -sin[ti];
        const a = i + k;
        const b = a + half;
        const xr = re[b] * wr - im[b] * wi;
        const xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) {
      re[i] /= n;
      im[i] /= n;
    }
  }
}

/**
 * Cross-correlation c[n] = sum_k x[n+k] * t[k], for n in [0, x.length).
 * Overlap-save, so it is fast even for minutes of audio.
 */
export function xcorr(x, t) {
  const L = t.length;
  let N = 4096;
  while (N < 4 * L) N <<= 1;
  const step = N - L + 1;
  const Tr = new Float64Array(N);
  const Ti = new Float64Array(N);
  for (let i = 0; i < L; i++) Tr[i] = t[i];
  fft(Tr, Ti);
  const out = new Float32Array(x.length);
  const br = new Float64Array(N);
  const bi = new Float64Array(N);
  for (let pos = 0; pos < x.length; pos += step) {
    for (let i = 0; i < N; i++) {
      const j = pos + i;
      br[i] = j < x.length ? x[j] : 0;
      bi[i] = 0;
    }
    fft(br, bi);
    for (let i = 0; i < N; i++) {
      // X * conj(T)
      const a = br[i];
      const b = bi[i];
      const c = Tr[i];
      const d = Ti[i];
      br[i] = a * c + b * d;
      bi[i] = b * c - a * d;
    }
    fft(br, bi, true);
    for (let k = 0; k < step && pos + k < x.length; k++) out[pos + k] = br[k];
  }
  return out;
}

/** Causal convolution y = x * h, same length as x. */
export function fftConvolve(x, h) {
  const L = h.length;
  const xp = new Float32Array(x.length + L - 1);
  xp.set(x, L - 1);
  const hr = new Float32Array(L);
  for (let i = 0; i < L; i++) hr[i] = h[L - 1 - i];
  return xcorr(xp, hr).slice(0, x.length);
}

const hannCache = new Map();
export function hann(n) {
  let w = hannCache.get(n);
  if (!w) {
    w = new Float64Array(n);
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    hannCache.set(n, w);
  }
  return w;
}

/** Welch power spectral density in dB (bins 0..nfft/2), over x[start, end). */
export function psdDb(x, nfft = 512, start = 0, end = x.length) {
  const w = hann(nfft);
  const bins = nfft / 2 + 1;
  const acc = new Float64Array(bins);
  const re = new Float64Array(nfft);
  const im = new Float64Array(nfft);
  let count = 0;
  const hop = nfft / 2;
  for (let pos = start; pos + nfft <= end; pos += hop) {
    for (let i = 0; i < nfft; i++) {
      re[i] = x[pos + i] * w[i];
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 0; k < bins; k++) acc[k] += re[k] * re[k] + im[k] * im[k];
    count++;
  }
  // dB relative to a full-scale sine (amplitude 1 reads 0 dB).
  const ref = (nfft / 4) * (nfft / 4);
  const out = new Float64Array(bins);
  for (let k = 0; k < bins; k++) out[k] = 10 * Math.log10(acc[k] / Math.max(1, count) / ref + 1e-20);
  return out;
}
