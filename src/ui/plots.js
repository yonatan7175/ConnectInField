// Canvas plotting: a zoomable shared-time timeline, plus spectrum, symbol inspector and sweep chart.
import { fft, hann, psdDb } from '../dsp/fft.js';

export const COLORS = {
  tx: '#4cc9f0',
  rx: '#f8a531',
  ok: '#3ddc97',
  bad: '#ff5a5f',
  warn: '#ffd166',
  grid: 'rgba(255,255,255,0.07)',
  axis: 'rgba(255,255,255,0.45)',
  text: '#c9d1d9',
  dim: '#7d8590',
};

const INFERNO = [
  [0, 0, 4], [31, 12, 72], [85, 15, 109], [136, 34, 106], [186, 54, 85],
  [227, 89, 51], [249, 140, 10], [249, 201, 50], [252, 255, 164],
];
export const LUT = (() => {
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const p = (i / 255) * (INFERNO.length - 1);
    const a = Math.floor(p);
    const b = Math.min(INFERNO.length - 1, a + 1);
    const f = p - a;
    for (let c = 0; c < 3; c++) lut[i * 3 + c] = INFERNO[a][c] + (INFERNO[b][c] - INFERNO[a][c]) * f;
  }
  return lut;
})();

export function fitCanvas(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h, dpr };
}

const fmtTime = (s) => (s < 10 ? s.toFixed(2) : s.toFixed(1)) + 's';

// ---------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------
export class Timeline {
  constructor(root) {
    this.root = root;
    this.tracks = [];
    this.dur = 1;
    this.t0 = 0;
    this.t1 = 1;
    this.cursor = null;
    this.playhead = null;
    this.onClick = null;
    this.onCursor = null;
    this._raf = 0;
    this._overlayRaf = 0;
    this.axis = document.createElement('canvas');
    this.axis.className = 'tl-axis';
    root.appendChild(this.axis);
    new ResizeObserver(() => this.draw()).observe(root);
  }

  addTrack({ id, label, height = 80, draw, hover }) {
    const el = document.createElement('div');
    el.className = 'tl-track';
    el.style.height = height + 'px';
    el.innerHTML = `<div class="tl-label">${label}</div>`;
    const base = document.createElement('canvas');
    const over = document.createElement('canvas');
    base.className = 'tl-base';
    over.className = 'tl-over';
    el.append(base, over);
    this.root.insertBefore(el, this.axis);
    const track = { id, el, base, over, draw, hover, height };
    this.tracks.push(track);
    this._bind(over, track);
    return track;
  }

  view(w) {
    const { t0, t1 } = this;
    return { t0, t1, w, x: (t) => ((t - t0) / (t1 - t0)) * w, t: (x) => t0 + (x / w) * (t1 - t0) };
  }

  setDuration(d, keep = false) {
    this.dur = Math.max(0.05, d);
    if (!keep || this.t1 > this.dur) {
      this.t0 = 0;
      this.t1 = this.dur;
    }
    this.draw();
  }

  setView(t0, t1) {
    const span = Math.max(0.005, Math.min(this.dur, t1 - t0));
    t0 = Math.max(0, Math.min(this.dur - span, t0));
    this.t0 = t0;
    this.t1 = t0 + span;
    this.draw();
  }

  zoom(factor, at = (this.t0 + this.t1) / 2) {
    const span = (this.t1 - this.t0) * factor;
    const f = (at - this.t0) / (this.t1 - this.t0);
    this.setView(at - f * span, at - f * span + span);
  }

  _bind(canvas, track) {
    let drag = null;
    canvas.addEventListener('pointerdown', (e) => {
      drag = { x: e.clientX, t0: this.t0, t1: this.t1, moved: false };
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointermove', (e) => {
      const r = canvas.getBoundingClientRect();
      const v = this.view(r.width);
      if (drag) {
        const dx = e.clientX - drag.x;
        if (Math.abs(dx) > 3) drag.moved = true;
        if (drag.moved) {
          const dt = (dx / r.width) * (drag.t1 - drag.t0);
          this.setView(drag.t0 - dt, drag.t1 - dt);
        }
      }
      this.cursor = v.t(e.clientX - r.left);
      this.cursorY = { track: track.id, y: e.clientY - r.top, h: r.height };
      this.drawOverlays();
      this.onCursor?.(this.cursor, track, (e.clientY - r.top) / r.height);
    });
    canvas.addEventListener('pointerup', (e) => {
      if (drag && !drag.moved) {
        const r = canvas.getBoundingClientRect();
        this.onClick?.(this.view(r.width).t(e.clientX - r.left), track, (e.clientY - r.top) / r.height);
      }
      drag = null;
    });
    canvas.addEventListener('pointerleave', () => {
      this.cursor = null;
      this.drawOverlays();
      this.onCursor?.(null);
    });
    canvas.addEventListener('wheel', (e) => {
      const r = canvas.getBoundingClientRect();
      const at = this.view(r.width).t(e.clientX - r.left);
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        this.zoom(Math.exp(e.deltaY * 0.01), at);
      } else if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
        e.preventDefault();
        const dt = (e.deltaX / r.width) * (this.t1 - this.t0);
        this.setView(this.t0 + dt, this.t1 + dt);
      }
    }, { passive: false });
    canvas.addEventListener('dblclick', (e) => {
      const r = canvas.getBoundingClientRect();
      this.zoom(e.shiftKey ? 2 : 0.4, this.view(r.width).t(e.clientX - r.left));
    });
  }

  draw() {
    cancelAnimationFrame(this._raf);
    this._raf = requestAnimationFrame(() => {
      for (const tr of this.tracks) {
        const { ctx, w, h } = fitCanvas(tr.base);
        ctx.clearRect(0, 0, w, h);
        try {
          tr.draw?.(ctx, w, h, this.view(w), tr.base);
        } catch (err) {
          console.error(err);
        }
      }
      this._drawAxis();
      this.drawOverlays();
    });
  }

  drawOverlays() {
    cancelAnimationFrame(this._overlayRaf);
    this._overlayRaf = requestAnimationFrame(() => {
      for (const tr of this.tracks) {
        const { ctx, w, h } = fitCanvas(tr.over);
        ctx.clearRect(0, 0, w, h);
        const v = this.view(w);
        if (this.playhead != null && this.playhead >= this.t0 && this.playhead <= this.t1) {
          ctx.fillStyle = '#fff';
          ctx.fillRect(Math.round(v.x(this.playhead)), 0, 2, h);
        }
        if (this.cursor != null) {
          ctx.fillStyle = 'rgba(255,255,255,0.35)';
          ctx.fillRect(Math.round(v.x(this.cursor)), 0, 1, h);
          tr.hover?.(ctx, w, h, v, this.cursor, this.cursorY?.track === tr.id ? this.cursorY : null);
        }
      }
      this._drawAxis(true);
    });
  }

  _drawAxis(onlyCursor = false) {
    const { ctx, w, h } = fitCanvas(this.axis);
    ctx.clearRect(0, 0, w, h);
    const v = this.view(w);
    const span = this.t1 - this.t0;
    const steps = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 20, 30, 60];
    const step = steps.find((s) => span / s <= w / 70) ?? 60;
    ctx.font = '11px ui-monospace, monospace';
    ctx.fillStyle = COLORS.dim;
    ctx.strokeStyle = COLORS.axis;
    for (let t = Math.ceil(this.t0 / step) * step; t <= this.t1; t += step) {
      const x = Math.round(v.x(t)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, 0);
      ctx.lineTo(x, 5);
      ctx.stroke();
      ctx.fillText(step < 0.01 ? t.toFixed(3) : step < 0.1 ? t.toFixed(2) : step < 1 ? t.toFixed(1) : t.toFixed(0), x + 3, 15);
    }
    if (this.cursor != null) {
      const x = v.x(this.cursor);
      const label = fmtTime(this.cursor);
      ctx.fillStyle = '#fff';
      ctx.fillText(label, Math.min(w - 50, x + 4), 15);
    }
    void onlyCursor;
  }
}

// ---------------------------------------------------------------------------
// Track renderers
// ---------------------------------------------------------------------------
export function drawWave(ctx, w, h, data, sr, v, color, { gain = 1 } = {}) {
  ctx.strokeStyle = COLORS.grid;
  ctx.beginPath();
  ctx.moveTo(0, h / 2 + 0.5);
  ctx.lineTo(w, h / 2 + 0.5);
  ctx.stroke();
  if (!data) return;
  const spp = ((v.t1 - v.t0) * sr) / w;
  const yOf = (s) => h / 2 - s * gain * (h / 2 - 3);
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  if (spp > 1.5) {
    ctx.beginPath();
    for (let px = 0; px < w; px++) {
      const a = Math.max(0, Math.floor(v.t(px) * sr));
      const b = Math.min(data.length, Math.floor(v.t(px + 1) * sr));
      if (b <= a) continue;
      let mn = 1e9, mx = -1e9;
      for (let i = a; i < b; i++) {
        const s = data[i];
        if (s < mn) mn = s;
        if (s > mx) mx = s;
      }
      const y0 = yOf(mx);
      const y1 = yOf(mn);
      ctx.rect(px, y0, 1, Math.max(1, y1 - y0));
    }
    ctx.fill();
  } else {
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    const a = Math.max(0, Math.floor(v.t0 * sr) - 1);
    const b = Math.min(data.length, Math.ceil(v.t1 * sr) + 2);
    for (let i = a; i < b; i++) {
      const x = v.x(i / sr);
      if (i === a) ctx.moveTo(x, yOf(data[i]));
      else ctx.lineTo(x, yOf(data[i]));
    }
    ctx.stroke();
    if (spp < 0.15) for (let i = a; i < b; i++) ctx.fillRect(v.x(i / sr) - 1.5, yOf(data[i]) - 1.5, 3, 3);
  }
}

/** Spectrogram for the visible window, one FFT per pixel column. */
export function drawSpectrogram(ctx, w, h, data, sr, v, canvas, { nfft = 256, floorDb = -75, fMax = sr / 2, refAmp = 0.5 } = {}) {
  if (!data) return;
  const dpr = canvas.width / w;
  const W = Math.max(1, Math.round(w));
  const H = Math.max(1, Math.round(h));
  const img = ctx.createImageData(W, H);
  const win = hann(nfft);
  const re = new Float64Array(nfft);
  const im = new Float64Array(nfft);
  const bins = nfft / 2;
  const ref = 20 * Math.log10((refAmp * nfft) / 4);
  const maxBin = Math.min(bins, Math.round((fMax / (sr / 2)) * bins));
  const col = new Float32Array(maxBin);
  for (let px = 0; px < W; px++) {
    const c = Math.round(v.t((px + 0.5) * (w / W)) * sr) - nfft / 2;
    for (let i = 0; i < nfft; i++) {
      const j = c + i;
      re[i] = j >= 0 && j < data.length ? data[j] * win[i] : 0;
      im[i] = 0;
    }
    fft(re, im);
    for (let k = 0; k < maxBin; k++) col[k] = 10 * Math.log10(re[k] * re[k] + im[k] * im[k] + 1e-20) - ref;
    for (let y = 0; y < H; y++) {
      const k = Math.min(maxBin - 1, Math.floor(((H - 1 - y) / H) * maxBin));
      const db = col[k];
      const u = Math.max(0, Math.min(255, Math.round(((db - floorDb) / -floorDb) * 255)));
      const o = (y * W + px) * 4;
      img.data[o] = LUT[u * 3];
      img.data[o + 1] = LUT[u * 3 + 1];
      img.data[o + 2] = LUT[u * 3 + 2];
      img.data[o + 3] = 255;
    }
  }
  // putImageData ignores the transform, so draw through an offscreen canvas.
  const off = drawSpectrogram._off || (drawSpectrogram._off = document.createElement('canvas'));
  off.width = W;
  off.height = H;
  off.getContext('2d').putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(off, 0, 0, w, h);
  void dpr;
  // frequency labels
  ctx.font = '10px ui-monospace, monospace';
  ctx.fillStyle = 'rgba(255,255,255,0.55)';
  for (const f of [500, 1000, 2000, 3000]) {
    if (f >= fMax) continue;
    const y = h - (f / fMax) * h;
    ctx.fillRect(w - 6, y, 6, 1);
    ctx.fillText(f >= 1000 ? f / 1000 + 'k' : String(f), w - 30, y + 3);
  }
}

/** Plots a sampled trace (e.g. CNR every 1 ms). */
export function drawTrace(ctx, w, h, values, dt, v, { min, max, color, lines = [], fillBelow = null, offset = 0 }) {
  const yOf = (val) => h - ((val - min) / (max - min)) * h;
  for (const l of lines) {
    const y = Math.round(yOf(l.v)) + 0.5;
    ctx.strokeStyle = l.color;
    ctx.setLineDash(l.dash || [4, 4]);
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = l.color;
    ctx.font = '10px ui-monospace, monospace';
    ctx.fillText(l.label, 4, y - 3);
  }
  if (!values) return;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.3;
  ctx.beginPath();
  let pen = false;
  for (let px = 0; px < w; px++) {
    const a = Math.max(0, Math.floor((v.t(px) - offset) / dt));
    const b = Math.min(values.length, Math.max(a + 1, Math.floor((v.t(px + 1) - offset) / dt)));
    if (a >= values.length) break;
    let mn = Infinity, mx = -Infinity;
    for (let i = a; i < b; i++) {
      const s = values[i];
      if (Number.isNaN(s)) continue;
      if (s < mn) mn = s;
      if (s > mx) mx = s;
    }
    if (mn === Infinity) {
      pen = false;
      continue;
    }
    const y0 = yOf(Math.max(min, Math.min(max, mx)));
    const y1 = yOf(Math.max(min, Math.min(max, mn)));
    if (fillBelow != null && mn < fillBelow) {
      ctx.save();
      ctx.fillStyle = 'rgba(255,90,95,0.18)';
      ctx.fillRect(px, 0, 1, h);
      ctx.restore();
    }
    if (!pen) {
      ctx.moveTo(px, y0);
      pen = true;
    }
    ctx.lineTo(px, y0);
    ctx.lineTo(px, y1);
  }
  ctx.stroke();
}

// ---------------------------------------------------------------------------
// Spectrum (average PSD)
// ---------------------------------------------------------------------------
export function drawSpectrum(canvas, { tx, rx, sr, band, tones, range }) {
  const { ctx, w, h } = fitCanvas(canvas);
  ctx.clearRect(0, 0, w, h);
  const padL = 36, padB = 20, padT = 8;
  const pw = w - padL - 8;
  const ph = h - padB - padT;
  const fMax = sr / 2;
  const dbMin = -90, dbMax = 0;
  const xOf = (f) => padL + (f / fMax) * pw;
  const yOf = (db) => padT + ph - ((db - dbMin) / (dbMax - dbMin)) * ph;
  // pass band
  ctx.fillStyle = 'rgba(76,201,240,0.06)';
  ctx.fillRect(xOf(band[0]), padT, xOf(band[1]) - xOf(band[0]), ph);
  ctx.strokeStyle = COLORS.grid;
  ctx.font = '10px ui-monospace, monospace';
  ctx.fillStyle = COLORS.dim;
  for (let f = 0; f <= fMax; f += 500) {
    const x = Math.round(xOf(f)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, padT);
    ctx.lineTo(x, padT + ph);
    ctx.stroke();
    if (f % 1000 === 0) ctx.fillText(f / 1000 + 'k', x - 6, h - 6);
  }
  for (let db = dbMin; db <= dbMax; db += 20) {
    const y = Math.round(yOf(db)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + pw, y);
    ctx.stroke();
    ctx.fillText(String(db), 4, y + 3);
  }
  ctx.strokeStyle = 'rgba(255,255,255,0.18)';
  for (const f of tones || []) {
    const x = Math.round(xOf(f)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(x, padT + ph - 6);
    ctx.lineTo(x, padT + ph);
    ctx.stroke();
  }
  const plot = (x, color, a, b) => {
    if (!x || b - a < 512) return;
    const p = psdDb(x, 512, a, b);
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let k = 0; k < p.length; k++) {
      const X = xOf((k / (p.length - 1)) * fMax);
      const Y = yOf(Math.max(dbMin, Math.min(dbMax, p[k])));
      if (k === 0) ctx.moveTo(X, Y);
      else ctx.lineTo(X, Y);
    }
    ctx.stroke();
  };
  plot(tx, COLORS.tx, range?.[0] ?? 0, Math.min(tx?.length ?? 0, range?.[1] ?? Infinity));
  plot(rx, COLORS.rx, range?.[0] ?? 0, Math.min(rx?.length ?? 0, range?.[1] ?? Infinity));
}

// ---------------------------------------------------------------------------
// Symbol inspector: tone energy per symbol for one frame
// ---------------------------------------------------------------------------
export function drawInspector(canvas, frame, profile, truth) {
  const { ctx, w, h } = fitCanvas(canvas);
  ctx.clearRect(0, 0, w, h);
  if (!frame) {
    ctx.fillStyle = COLORS.dim;
    ctx.font = '13px system-ui';
    ctx.fillText('לחצו על מסגרת בציר הזמן כדי לבדוק אותה.', 16, 28);
    return null;
  }
  if (profile.kind === 'ofdm') return drawConstellation(ctx, w, h, frame, profile, truth);
  const { M, nSym } = profile;
  const gainW = 46;
  const padT = 14, padB = 16, padL = 30;
  const pw = w - padL - gainW - 10;
  const ph = h - padT - padB;
  const cw = pw / nSym;
  const rh = ph / M;
  const img = ctx.createImageData(Math.max(1, Math.round(nSym)), M);
  for (let s = 0; s < nSym; s++) {
    let mx = 1e-12;
    for (let k = 0; k < M; k++) mx = Math.max(mx, frame.energies[s * M + k]);
    for (let k = 0; k < M; k++) {
      const u = Math.round(Math.pow(frame.energies[s * M + k] / mx, 0.6) * 255);
      const o = ((M - 1 - k) * nSym + s) * 4;
      img.data[o] = LUT[u * 3];
      img.data[o + 1] = LUT[u * 3 + 1];
      img.data[o + 2] = LUT[u * 3 + 2];
      img.data[o + 3] = 255;
    }
  }
  const off = document.createElement('canvas');
  off.width = nSym;
  off.height = M;
  off.getContext('2d').putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(off, padL, padT, pw, ph);

  let errors = 0;
  if (truth) {
    for (let s = 0; s < nSym; s++) {
      const t = truth[s];
      const x = padL + s * cw;
      if (frame.decisions[s] !== t) {
        errors++;
        ctx.fillStyle = COLORS.bad;
        ctx.fillRect(x, padT - 8, Math.max(1, cw), 5);
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, padT + (M - 1 - t) * rh + 0.5, Math.max(1, cw - 1), rh - 1);
      }
    }
  }
  // tone axis labels
  ctx.fillStyle = COLORS.dim;
  ctx.font = '10px ui-monospace, monospace';
  const every = Math.ceil(M / 8);
  for (let k = 0; k < M; k += every) {
    const y = padT + (M - 1 - k) * rh + rh / 2 + 3;
    ctx.fillText(String(profile.tones[k * (profile.hop || 1)]), 0, y);
  }
  ctx.fillText('צליל →', padL, h - 3);
  // per-tone equalizer gains (what the receiver learned about the channel's frequency response)
  const gx = padL + pw + 10;
  ctx.fillText('עוצמה', gx, padT - 4);
  for (let k = 0; k < M; k++) {
    const g = Math.sqrt(frame.gains[k]);
    const y = padT + (M - 1 - k) * rh;
    ctx.fillStyle = 'rgba(76,201,240,0.7)';
    ctx.fillRect(gx, y + 1, g * (gainW - 6), Math.max(1, rh - 2));
  }
  return { errors: truth ? errors : null };
}

/** OFDM frame: constellation of the equalized points + SNR of every carrier. */
function drawConstellation(ctx, w, h, frame, profile, truth) {
  const S = Math.min(h - 24, w * 0.42);
  const cx = 12 + S / 2, cy = 8 + S / 2;
  const sc = S / 2 / 1.6;
  ctx.strokeStyle = 'rgba(255,255,255,0.15)';
  ctx.beginPath();
  ctx.moveTo(cx - S / 2, cy); ctx.lineTo(cx + S / 2, cy);
  ctx.moveTo(cx, cy - S / 2); ctx.lineTo(cx, cy + S / 2);
  ctx.stroke();
  let errors = 0;
  const pts = frame.points || new Float32Array(0);
  const n = pts.length / 2;
  for (let j = 0; j < n; j++) {
    const bad = truth && frame.decisions[j] !== truth[j];
    if (bad) errors++;
    ctx.fillStyle = bad ? 'rgba(255,92,92,0.9)' : 'rgba(76,201,240,0.35)';
    const x = cx + pts[2 * j] * sc, y = cy - pts[2 * j + 1] * sc;
    if (Math.abs(x - cx) < S / 2 && Math.abs(y - cy) < S / 2) ctx.fillRect(x - 1, y - 1, 2, 2);
  }
  ctx.fillStyle = COLORS.dim;
  ctx.font = '11px system-ui';
  ctx.fillText(profile.bps === 4 ? 'קונסטלציה (16-QAM)' : profile.bps === 2 ? 'קונסטלציה (QPSK)' : 'קונסטלציה (BPSK)', 12, h - 4);
  // Per-carrier SNR
  const gx = 24 + S + 30, gw = w - gx - 10, gh = S;
  const snr = frame.carrierSnr || [];
  const mx = 40;
  ctx.strokeStyle = 'rgba(255,255,255,0.12)';
  for (const v of [0, 10, 20, 30]) {
    const y = 8 + gh - (v / mx) * gh;
    ctx.beginPath(); ctx.moveTo(gx, y); ctx.lineTo(gx + gw, y); ctx.stroke();
    ctx.fillText(`${v}`, gx - 20, y + 4);
  }
  ctx.strokeStyle = COLORS.accent || '#4cc9f0';
  ctx.beginPath();
  for (let c = 0; c < snr.length; c++) {
    const x = gx + (c / Math.max(1, snr.length - 1)) * gw;
    const y = 8 + gh - (Math.max(0, Math.min(mx, snr[c])) / mx) * gh;
    if (c) ctx.lineTo(x, y); else ctx.moveTo(x, y);
  }
  ctx.stroke();
  ctx.fillText(`יחס אות לרעש לכל נושא (dB) · ${Math.round(profile.tones[0])}–${Math.round(profile.tones[profile.tones.length - 1])} Hz`, gx, h - 4);
  return { errors: truth ? errors : null };
}

// ---------------------------------------------------------------------------
// Sweep chart
// ---------------------------------------------------------------------------
export function drawSweep(canvas, { xs, series, xLabel, marks = [] }) {
  const { ctx, w, h } = fitCanvas(canvas);
  ctx.clearRect(0, 0, w, h);
  const padL = 40, padB = 28, padT = 12, padR = 12;
  const pw = w - padL - padR;
  const ph = h - padT - padB;
  if (!xs?.length) {
    ctx.fillStyle = COLORS.dim;
    ctx.font = '13px system-ui';
    ctx.fillText('הריצו השוואה כדי לראות את אחוז ההצלחה של כל פרופיל.', padL, padT + 30);
    return;
  }
  const x0 = xs[0], x1 = xs[xs.length - 1];
  const xOf = (x) => padL + ((x - x0) / (x1 - x0 || 1)) * pw;
  const yOf = (p) => padT + ph - p * ph;
  ctx.font = '10px ui-monospace, monospace';
  ctx.strokeStyle = COLORS.grid;
  ctx.fillStyle = COLORS.dim;
  for (let p = 0; p <= 1.0001; p += 0.25) {
    const y = Math.round(yOf(p)) + 0.5;
    ctx.beginPath();
    ctx.moveTo(padL, y);
    ctx.lineTo(padL + pw, y);
    ctx.stroke();
    ctx.fillText(Math.round(p * 100) + '%', 4, y + 3);
  }
  for (const x of xs) {
    const X = Math.round(xOf(x)) + 0.5;
    ctx.fillText(String(x), X - 6, h - 12);
  }
  ctx.textAlign = 'right';
  ctx.fillText(xLabel, padL + pw, h - 1);
  ctx.textAlign = 'left';
  for (const m of marks) {
    const X = Math.round(xOf(m.x)) + 0.5;
    ctx.strokeStyle = 'rgba(255,255,255,0.3)';
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(X, padT);
    ctx.lineTo(X, padT + ph);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillText(m.label, X + 4, padT + 10);
  }
  for (const s of series) {
    ctx.strokeStyle = s.color;
    ctx.fillStyle = s.color;
    ctx.lineWidth = 2;
    ctx.beginPath();
    let started = false;
    s.ys.forEach((y, i) => {
      if (y == null) return;
      const X = xOf(xs[i]);
      const Y = yOf(y);
      if (!started) {
        ctx.moveTo(X, Y);
        started = true;
      } else ctx.lineTo(X, Y);
    });
    ctx.stroke();
    s.ys.forEach((y, i) => {
      if (y == null) return;
      ctx.beginPath();
      ctx.arc(xOf(xs[i]), yOf(y), 3, 0, 2 * Math.PI);
      ctx.fill();
    });
  }
}
