// Live microphone monitor: pressure over time, oscilloscope, frequency histogram
// and waterfall, all updated in real time. Also records for decoding.
import { fft, hann } from '../dsp/fft.js';
import { fitCanvas, LUT, COLORS } from './plots.js';

const COLS_PER_SEC = 50; // one history column every 20 ms
const HISTORY_SEC = 10;
const NFFT = 2048;
const FMAX = 6000; // highest frequency shown; the radio passes < 3 kHz
const DB_MIN = -100;
const DB_MAX = 0;
const BARS = 90;

export class LiveMonitor {
  constructor({ strip, scope, bars, waterfall, readout, onState }) {
    this.cv = { strip, scope, bars, waterfall };
    this.readout = readout;
    this.onState = onState;
    this.running = false;
    this.frozen = false;
    this.band = [300, 3000];
    this.tones = [];
    this.recording = null;
    // false = no graphs (field mode): skips the spectrum and drawing, which cost a phone
    // battery; level() still works.
    this.visual = true;
  }

  /** Radio pass band and modem tones to mark on the histogram. */
  setGuides(band, tones) {
    this.band = band;
    this.tones = tones;
  }

  async start(ctx) {
    if (this.running) return;
    const stream = await navigator.mediaDevices.getUserMedia({
      // Phone/browser voice processing destroys modem tones: turn it all off.
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    await ctx.resume();
    this.ctx = ctx;
    this.stream = stream;
    this.rate = ctx.sampleRate;
    this.block = Math.round(this.rate / COLS_PER_SEC);
    this.ncol = COLS_PER_SEC * HISTORY_SEC;
    this.binHz = this.rate / NFFT;
    this.nbins = Math.min(NFFT / 2, Math.floor(FMAX / this.binHz));
    this.colMin = new Float32Array(this.ncol);
    this.colMax = new Float32Array(this.ncol);
    this.colRms = new Float32Array(this.ncol);
    this.spec = new Float32Array(this.ncol * this.nbins).fill(DB_MIN);
    this.head = 0; // next column to write
    this.ring = new Float32Array(16384); // latest raw samples (oscilloscope, FFT)
    this.ringPos = 0;
    this.bMin = 1; this.bMax = -1; this.bSq = 0; this.bN = 0;
    this.smooth = new Float32Array(this.nbins).fill(DB_MIN);
    this.peak = new Float32Array(this.nbins).fill(DB_MIN);
    this.re = new Float64Array(NFFT);
    this.im = new Float64Array(NFFT);

    this.src = ctx.createMediaStreamSource(stream);
    this.sink = ctx.createGain();
    this.sink.gain.value = 0;
    this.capture = 'worklet';
    this.gaps = 0;
    try {
      // Preferred: capture on the audio thread, never drops samples.
      if (!ctx._shetehWorklet) {
        await ctx.audioWorklet.addModule(new URL('./capture-worklet.js', import.meta.url));
        ctx._shetehWorklet = true;
      }
      this.proc = new AudioWorkletNode(ctx, 'sheteh-capture', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1 });
      let next = 0;
      this.proc.port.onmessage = (e) => {
        if (e.data.seq !== next) this.gaps += e.data.seq - next;
        next = e.data.seq + 1;
        this._push(e.data.d);
      };
    } catch {
      // Fallback for old browsers: may drop audio when the page is busy.
      this.capture = 'script';
      this.proc = ctx.createScriptProcessor(2048, 1, 1);
      this.proc.onaudioprocess = (e) => this._push(e.inputBuffer.getChannelData(0));
    }
    this.src.connect(this.proc);
    this.proc.connect(this.sink);
    this.sink.connect(ctx.destination);
    this.running = true;
    const loop = () => {
      if (!this.running) return;
      if (!this.frozen && this.visual) this.draw();
      this.raf = requestAnimationFrame(loop);
    };
    loop();
    this.onState?.();
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.proc.disconnect();
    if (this.proc.port) this.proc.port.onmessage = null;
    this.src.disconnect();
    this.sink.disconnect();
    this.stream.getTracks().forEach((t) => t.stop());
    this.recording = null;
    this.onState?.();
  }

  startRecording() {
    this.recording = [];
    this.recStart = performance.now();
    this.onState?.();
  }

  /** Stops recording; returns { data, rate }. */
  stopRecording() {
    const chunks = this.recording || [];
    this.recording = null;
    const len = chunks.reduce((a, c) => a + c.length, 0);
    const data = new Float32Array(len);
    let p = 0;
    for (const c of chunks) {
      data.set(c, p);
      p += c.length;
    }
    this.onState?.();
    return { data, rate: this.rate };
  }

  get recordedSec() {
    if (!this.recording) return 0;
    return this.recording.reduce((a, c) => a + c.length, 0) / this.rate;
  }

  _push(d) {
    this.onSamples?.(d, this.rate);
    if (this.recording) this.recording.push(Float32Array.from(d));
    if (this.frozen) return;
    const ring = this.ring;
    const R = ring.length;
    for (let i = 0; i < d.length; i++) {
      const v = d[i];
      ring[this.ringPos] = v;
      this.ringPos = (this.ringPos + 1) % R;
      if (v < this.bMin) this.bMin = v;
      if (v > this.bMax) this.bMax = v;
      this.bSq += v * v;
      if (++this.bN >= this.block) this._column();
    }
  }

  /** Closes one 20 ms history column: envelope, RMS and a spectrum. */
  _column() {
    const c = this.head;
    this.colMin[c] = this.bMin;
    this.colMax[c] = this.bMax;
    this.colRms[c] = Math.sqrt(this.bSq / this.bN);
    this.bMin = 1; this.bMax = -1; this.bSq = 0; this.bN = 0;
    if (!this.visual) {
      this.head = (c + 1) % this.ncol;
      return;
    }
    const { re, im, ring } = this;
    const w = hann(NFFT);
    const R = ring.length;
    for (let i = 0; i < NFFT; i++) {
      re[i] = ring[(this.ringPos - NFFT + i + R) % R] * w[i];
      im[i] = 0;
    }
    fft(re, im);
    const ref = NFFT / 4; // full-scale sine reads 0 dB
    const base = c * this.nbins;
    for (let k = 0; k < this.nbins; k++) {
      const db = 20 * Math.log10(Math.sqrt(re[k] * re[k] + im[k] * im[k]) / ref + 1e-12);
      this.spec[base + k] = db;
      this.smooth[k] = this.smooth[k] * 0.6 + db * 0.4;
      this.peak[k] = Math.max(db, this.peak[k] - 0.4);
    }
    this.head = (c + 1) % this.ncol;
  }

  /** Loudness of the last ~0.3 s: { rms, peak } in dBFS (0 = loudest the mic records). */
  level() {
    if (!this.running) return null;
    let sq = 0, pk = 0;
    const n = 15;
    for (let i = 1; i <= n; i++) {
      const c = (this.head - i + this.ncol) % this.ncol;
      sq += this.colRms[c] * this.colRms[c];
      pk = Math.max(pk, this.colMax[c], -this.colMin[c]);
    }
    const db = (x) => 20 * Math.log10(x + 1e-9);
    return { rms: db(Math.sqrt(sq / n)), peak: db(pk) };
  }

  /** Columns in time order, oldest first. */
  *_cols() {
    for (let i = 0; i < this.ncol; i++) yield (this.head + i) % this.ncol;
  }

  draw() {
    this._drawStrip();
    this._drawScope();
    this._drawBars();
    this._drawWaterfall();
    this._readout();
  }

  _timeAxis(ctx, w, h) {
    ctx.fillStyle = COLORS.dim;
    ctx.font = '10px ui-monospace, monospace';
    for (let s = 0; s <= HISTORY_SEC; s += 2) {
      const x = w - (s / HISTORY_SEC) * w;
      ctx.fillRect(Math.round(x), h - 4, 1, 4);
      ctx.fillText(s === 0 ? 'עכשיו' : `-${s}s`, Math.max(2, Math.min(w - 26, x - 10)), h - 6);
    }
  }

  _drawStrip() {
    const { ctx, w, h } = fitCanvas(this.cv.strip);
    ctx.clearRect(0, 0, w, h);
    const mid = h / 2;
    const yOf = (v) => mid - v * (mid - 4);
    ctx.strokeStyle = COLORS.grid;
    ctx.fillStyle = COLORS.dim;
    ctx.font = '10px ui-monospace, monospace';
    for (const v of [-1, -0.5, 0, 0.5, 1]) {
      const y = Math.round(yOf(v)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
      if (v) ctx.fillText(v > 0 ? `+${v}` : String(v), 3, y + (v > 0 ? 10 : -3));
    }
    let i = 0;
    for (const c of this._cols()) {
      const x = (i++ / this.ncol) * w;
      const cw = Math.max(1, w / this.ncol);
      const mn = this.colMin[c], mx = this.colMax[c];
      if (mx < mn) continue;
      const clip = mx > 0.99 || mn < -0.99;
      ctx.fillStyle = clip ? COLORS.bad : '#3ddc97';
      const y0 = yOf(mx), y1 = yOf(mn);
      ctx.fillRect(x, y0, cw, Math.max(1, y1 - y0));
      ctx.fillStyle = 'rgba(255,255,255,0.55)';
      const r = this.colRms[c];
      ctx.fillRect(x, yOf(r) - 0.5, cw, 1);
      ctx.fillRect(x, yOf(-r) - 0.5, cw, 1);
    }
    this._timeAxis(ctx, w, h);
  }

  _drawScope() {
    const { ctx, w, h } = fitCanvas(this.cv.scope);
    ctx.clearRect(0, 0, w, h);
    const ring = this.ring;
    const R = ring.length;
    const n = Math.round(this.rate * 0.02); // 20 ms window
    // Trigger on a rising zero crossing so periodic tones stand still.
    let start = (this.ringPos - n - Math.round(this.rate * 0.01) + R) % R;
    for (let k = 0; k < this.rate * 0.01; k++) {
      const a = ring[(start + k) % R];
      const b = ring[(start + k + 1) % R];
      if (a <= 0 && b > 0) {
        start = (start + k) % R;
        break;
      }
    }
    let mx = 1e-4;
    for (let i = 0; i < n; i++) mx = Math.max(mx, Math.abs(ring[(start + i) % R]));
    const gain = Math.min(100, 0.9 / mx);
    const mid = h / 2;
    ctx.strokeStyle = COLORS.grid;
    ctx.beginPath();
    ctx.moveTo(0, mid + 0.5);
    ctx.lineTo(w, mid + 0.5);
    for (let ms = 0; ms <= 20; ms += 5) {
      const x = Math.round((ms / 20) * w) + 0.5;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, h);
    }
    ctx.stroke();
    ctx.strokeStyle = '#9fe7ff';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * w;
      const y = mid - ring[(start + i) % R] * gain * (mid - 4);
      if (i) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
    }
    ctx.stroke();
    ctx.lineWidth = 1;
    ctx.fillStyle = COLORS.dim;
    ctx.font = '10px ui-monospace, monospace';
    ctx.fillText(`הגדלה ×${gain < 10 ? gain.toFixed(1) : Math.round(gain)}`, w - 70, 12);
    for (let ms = 5; ms < 20; ms += 5) ctx.fillText(`${ms} ms`, (ms / 20) * w + 3, h - 4);
  }

  _drawBars() {
    const { ctx, w, h } = fitCanvas(this.cv.bars);
    ctx.clearRect(0, 0, w, h);
    const padL = 34, padB = 18;
    const pw = w - padL - 6;
    const ph = h - padB - 6;
    const fMax = this.nbins * this.binHz;
    const xOf = (f) => padL + (f / fMax) * pw;
    const yOf = (db) => 6 + ph - ((Math.max(DB_MIN, Math.min(DB_MAX, db)) - DB_MIN) / (DB_MAX - DB_MIN)) * ph;
    ctx.fillStyle = 'rgba(76,201,240,0.07)';
    ctx.fillRect(xOf(this.band[0]), 6, xOf(this.band[1]) - xOf(this.band[0]), ph);
    ctx.font = '10px ui-monospace, monospace';
    ctx.strokeStyle = COLORS.grid;
    ctx.fillStyle = COLORS.dim;
    for (let db = DB_MIN; db <= DB_MAX; db += 20) {
      const y = Math.round(yOf(db)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(padL, y);
      ctx.lineTo(padL + pw, y);
      ctx.stroke();
      ctx.fillText(String(db), 2, y + 3);
    }
    for (let f = 0; f <= fMax; f += 1000) ctx.fillText(f ? `${f / 1000}k` : '0', xOf(f) - 4, h - 4);
    ctx.fillText('Hz', padL + pw - 14, h - 4);
    const per = this.nbins / BARS;
    const bw = pw / BARS;
    for (let b = 0; b < BARS; b++) {
      let v = DB_MIN, pk = DB_MIN;
      for (let k = Math.floor(b * per); k < Math.floor((b + 1) * per); k++) {
        v = Math.max(v, this.smooth[k]);
        pk = Math.max(pk, this.peak[k]);
      }
      const x = padL + b * bw;
      const y = yOf(v);
      const t = (v - DB_MIN) / (DB_MAX - DB_MIN);
      const u = Math.max(0, Math.min(255, Math.round(80 + t * 175)));
      ctx.fillStyle = `rgb(${LUT[u * 3]},${LUT[u * 3 + 1]},${LUT[u * 3 + 2]})`;
      ctx.fillRect(x + 0.5, y, Math.max(1, bw - 1.5), 6 + ph - y);
      ctx.fillStyle = 'rgba(255,255,255,0.7)';
      ctx.fillRect(x + 0.5, yOf(pk), Math.max(1, bw - 1.5), 1.5);
    }
    ctx.strokeStyle = 'rgba(255,255,255,0.35)';
    for (const f of this.tones) {
      const x = Math.round(xOf(f)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, 6 + ph - 7);
      ctx.lineTo(x, 6 + ph);
      ctx.stroke();
    }
  }

  _drawWaterfall() {
    const canvas = this.cv.waterfall;
    const { ctx, w, h } = fitCanvas(canvas);
    const W = this.ncol;
    const H = this.nbins;
    if (!this._img || this._img.width !== W || this._img.height !== H) {
      this._img = ctx.createImageData(W, H);
      this._off = document.createElement('canvas');
      this._off.width = W;
      this._off.height = H;
    }
    const img = this._img;
    let x = 0;
    for (const c of this._cols()) {
      const base = c * H;
      for (let k = 0; k < H; k++) {
        const db = this.spec[base + k];
        const u = Math.max(0, Math.min(255, Math.round(((db - DB_MIN) / (DB_MAX - 10 - DB_MIN)) * 255)));
        const o = ((H - 1 - k) * W + x) * 4;
        img.data[o] = LUT[u * 3];
        img.data[o + 1] = LUT[u * 3 + 1];
        img.data[o + 2] = LUT[u * 3 + 2];
        img.data[o + 3] = 255;
      }
      x++;
    }
    this._off.getContext('2d').putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this._off, 0, 0, w, h);
    const fMax = H * this.binHz;
    ctx.font = '10px ui-monospace, monospace';
    ctx.fillStyle = 'rgba(255,255,255,0.6)';
    for (const f of [1000, 2000, 3000, 4000, 5000]) {
      if (f >= fMax) continue;
      const y = h - (f / fMax) * h;
      ctx.fillRect(w - 6, y, 6, 1);
      ctx.fillText(`${f / 1000}k`, w - 24, y + 3);
    }
    this._timeAxis(ctx, w, h);
  }

  _readout() {
    if (!this.readout) return;
    // Last 0.5 s level, last 2 s peak.
    const n05 = COLS_PER_SEC / 2;
    let sq = 0, pk = 0, clip = false;
    for (let i = 1; i <= COLS_PER_SEC * 2; i++) {
      const c = (this.head - i + this.ncol) % this.ncol;
      if (i <= n05) sq += this.colRms[c] * this.colRms[c];
      const m = Math.max(Math.abs(this.colMin[c]), Math.abs(this.colMax[c]));
      pk = Math.max(pk, m);
      if (m > 0.99) clip = true;
    }
    const rms = Math.sqrt(sq / n05);
    const dB = (v) => (v > 1e-6 ? (20 * Math.log10(v)).toFixed(0) : '−∞');
    // Dominant frequency and share of energy inside the radio band.
    let best = -1, bestDb = -200, inBand = 0, total = 0;
    for (let k = 1; k < this.nbins; k++) {
      const db = this.smooth[k];
      const p = Math.pow(10, db / 10);
      const f = k * this.binHz;
      total += p;
      if (f >= this.band[0] && f <= this.band[1]) inBand += p;
      if (db > bestDb) {
        bestDb = db;
        best = f;
      }
    }
    const levelCls = clip ? 'bad' : pk < 0.01 ? 'warn' : 'good';
    const levelNote = clip ? 'קליפינג: להנמיך עוצמה' : pk < 0.01 ? 'שקט מאוד' : 'עוצמה טובה';
    this.readout.innerHTML = `
      <div class="metric ${levelCls}"><div class="k">עוצמה ממוצעת (RMS)</div><div class="v">${dB(rms)} <small>dBFS</small></div></div>
      <div class="metric ${levelCls}"><div class="k">שיא, 2 שנ׳ אחרונות</div><div class="v">${dB(pk)} <small>dBFS · ${levelNote}</small></div></div>
      <div class="metric"><div class="k">התדר החזק ביותר</div><div class="v">${bestDb > -70 ? Math.round(best) : '–'} <small>Hz</small></div></div>
      <div class="metric"><div class="k">אנרגיה בתחום המכשיר</div><div class="v">${total > 0 ? Math.round((inBand / total) * 100) : 0}<small>%</small></div></div>
      ${this.recording ? `<div class="metric bad"><div class="k">מקליט</div><div class="v">● ${this.recordedSec.toFixed(1)} <small>שנ׳</small></div></div>` : ''}`;
  }
}
