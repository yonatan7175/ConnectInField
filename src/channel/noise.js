// Background noise generators (what the sender's microphone hears besides our tones).
// Each returns unit-RMS noise of length N at sample rate fs.
import { design, lowpass } from '../dsp/filters.js';

function normalize(x) {
  let e = 0;
  for (let i = 0; i < x.length; i++) e += x[i] * x[i];
  const r = Math.sqrt(e / Math.max(1, x.length)) || 1;
  for (let i = 0; i < x.length; i++) x[i] /= r;
  return x;
}

function white(N, rng) {
  const x = new Float32Array(N);
  for (let i = 0; i < N; i++) x[i] = rng.gauss();
  return x;
}

function pink(N, rng) {
  // Paul Kellet's filter
  const x = new Float32Array(N);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < N; i++) {
    const w = rng.gauss();
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856;
    b4 = 0.55 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.016898;
    x[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
    b6 = w * 0.115926;
  }
  return x;
}

/** Smooth random envelope varying at about `rate` Hz, values ~0..1. */
function slowEnvelope(N, fs, rate, rng) {
  const step = Math.max(1, Math.round(fs / (rate * 4)));
  const env = new Float32Array(N);
  let a = rng.uniform(), b = rng.uniform();
  for (let i = 0; i < N; i++) {
    if (i % step === 0) {
      a = b;
      b = rng.uniform();
    }
    const f = (i % step) / step;
    env[i] = a + (b - a) * (0.5 - 0.5 * Math.cos(Math.PI * f));
  }
  return env;
}

function engine(N, fs, rng) {
  // Diesel engine / APC: low harmonic rumble with slow RPM wobble, plus broadband.
  const x = new Float32Array(N);
  const f0 = 28 + rng.uniform() * 10;
  const H = 60;
  const ph = Array.from({ length: H }, () => rng.uniform() * 2 * Math.PI);
  const amp = Array.from({ length: H }, (_, k) => 1 / Math.pow(k + 1, 0.6));
  const wob = slowEnvelope(N, fs, 0.3, rng);
  for (let i = 0; i < N; i++) {
    const f = f0 * (1 + 0.04 * (wob[i] - 0.5));
    let v = 0;
    for (let k = 0; k < H; k++) {
      if ((k + 1) * f > fs / 2) break;
      ph[k] += (2 * Math.PI * (k + 1) * f) / fs;
      v += amp[k] * Math.sin(ph[k]);
    }
    x[i] = v;
  }
  normalize(x);
  const p = normalize(pink(N, rng));
  for (let i = 0; i < N; i++) x[i] = 0.8 * x[i] + 0.5 * p[i];
  return x;
}

function wind(N, fs, rng) {
  const x = normalize(pink(N, rng));
  lowpass(x, fs, 700);
  const env = slowEnvelope(N, fs, 0.4, rng);
  for (let i = 0; i < N; i++) x[i] *= 0.2 + 1.6 * env[i] * env[i];
  return x;
}

function helicopter(N, fs, rng) {
  // Blade slap at ~18 Hz: short noise bursts, plus turbine whine and rumble.
  const x = new Float32Array(N);
  const n = white(N, rng);
  const bp = Float32Array.from(n);
  design('peaking', fs, 400, 0.7, 12).process(bp);
  const rate = 17 + rng.uniform() * 3;
  const period = fs / rate;
  const whine = 1150 + rng.uniform() * 200;
  for (let i = 0; i < N; i++) {
    const t = (i % period) / fs;
    const burst = Math.exp(-t / 0.012);
    x[i] = bp[i] * (0.15 + burst) + 0.08 * Math.sin((2 * Math.PI * whine * i) / fs);
  }
  return x;
}

function gunfire(N, fs, rng) {
  // Bursts of shots: sharp attack, ~50 ms decay, clustered in time.
  const x = new Float32Array(N);
  const n = white(N, rng);
  let t = rng.exponential(1.5) * fs;
  while (t < N) {
    const shots = 1 + Math.floor(rng.uniform() * 6);
    for (let s = 0; s < shots; s++) {
      const start = Math.floor(t + s * fs * (0.08 + rng.uniform() * 0.05));
      const a = 0.5 + rng.uniform();
      for (let k = 0; k < fs * 0.25 && start + k < N; k++) x[start + k] += a * n[(start + k) % N] * Math.exp(-k / (fs * 0.05));
    }
    t += rng.exponential(0.7) * fs;
  }
  design('lowpass', fs, 2500).process(x);
  return x;
}

function babble(N, fs, rng) {
  // Several people talking nearby: pink noise shaped by speech-like formants and
  // a syllable-rate envelope.
  const x = normalize(pink(N, rng));
  design('peaking', fs, 500, 1.5, 10).process(x);
  design('peaking', fs, 1500, 1.5, 6).process(x);
  const out = new Float32Array(N);
  for (let v = 0; v < 4; v++) {
    const env = slowEnvelope(N, fs, 4 + v, rng);
    for (let i = 0; i < N; i++) out[i] += x[(i + v * 9973) % N] * env[i] * env[i];
  }
  return out;
}

export const BACKGROUNDS = {
  none: 'ללא',
  white: 'רעש לבן',
  pink: 'רעש ורוד',
  engine: 'מנוע / נגמ"ש',
  wind: 'רוח',
  helicopter: 'מסוק',
  gunfire: 'ירי',
  babble: 'אנשים מדברים',
};

export function makeBackground(type, N, fs, rng) {
  let x;
  switch (type) {
    case 'white': x = white(N, rng); break;
    case 'pink': x = pink(N, rng); break;
    case 'engine': x = engine(N, fs, rng); break;
    case 'wind': x = wind(N, fs, rng); break;
    case 'helicopter': x = helicopter(N, fs, rng); break;
    case 'gunfire': x = gunfire(N, fs, rng); break;
    case 'babble': x = babble(N, fs, rng); break;
    default: return null;
  }
  return normalize(x);
}
