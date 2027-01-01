// Always-on receiver: feed it live sound, and it finds and decodes messages by itself, at any
// speed. No DOM code here: it runs in a worker (rx-worker.js).
import { SR, SPEEDS } from './profiles.js';
import { warmupTone } from './modulator.js';
import { demodulate, ofdmFrames, syncCorrelation, findPeaks, SYNC_THRESHOLD } from './demodulator.js';
import { Assembler, decodeMessage } from './message.js';
import { toRate } from '../dsp/audio-utils.js';
import { NEEDS, warmupSnr, typicalSnr, recommend } from './linkquality.js';

const STEP_SEC = 0.5; // look for OFDM frames this often...
const FSK_EVERY = 3; // ...and for FSK frames every third time: they are long, and take more work
const KEEP_SEC = 90; // raw audio kept (for the Channel lab view of the last message)
const FSK = SPEEDS.filter((p) => p.kind === 'fsk');
// The window must hold the longest frame plus a margin, so that every frame is whole in some window.
const FSK_SEC = Math.max(...FSK.map((p) => p.frameSec)) + FSK_EVERY * STEP_SEC + 0.6;
const PAUSE_SEC = 2.5; // silence that separates two transmissions

export class StreamReceiver {
  /**
   * onUpdate(state) is called after every decode pass.
   * onMessage(msg) is called once per completed message.
   */
  constructor({ onUpdate, onMessage } = {}) {
    this.onUpdate = onUpdate;
    this.onMessage = onMessage;
    this.rate = null;
    this.reset();
  }

  reset() {
    this.open = new Map(); // messages not complete yet: msgId -> { asm, profile, first, last, top }
    this.current = null; // the one heard last
    this.done = new Set(); // msgIds already completed: their frames may show up again
    this.runs = 0;
    this.ofdmFrom = 0; // audio time up to which OFDM frames were dealt with
    this.heard = []; // OFDM frames of the latest transmission: { t, snr, ok }
    this.tone = null; // the last warm-up tone of an FSK transmission: { t, snr }
    this.link = null; // quality of the latest transmission, and the speed to recommend
    this.signalUntil = 0; // a transmission is considered "in progress" until this time
    this.busy = false;
  }

  /** Feed raw microphone samples at the device rate. */
  push(d, rate) {
    if (this.rate !== rate) {
      this.rate = rate;
      this.buf = new Float32Array(Math.round(KEEP_SEC * rate));
      this.pos = 0; // total samples written
      this.nextRun = Math.round(STEP_SEC * rate);
      this.ofdmFrom = 0;
    }
    const B = this.buf.length;
    for (let i = 0; i < d.length; i++) this.buf[(this.pos + i) % B] = d[i];
    this.pos += d.length;
    if (this.pos >= this.nextRun && !this.busy) {
      this.nextRun = this.pos + Math.round(STEP_SEC * rate);
      this._run();
    }
  }

  /** The current audio time in seconds since listening started. */
  get now() {
    return this.rate ? this.pos / this.rate : 0;
  }

  /** The last `sec` seconds of audio, resampled to the modem rate. */
  recent(sec) {
    const n = Math.min(this.pos, this.buf.length, Math.round(sec * this.rate));
    const out = new Float32Array(n);
    const B = this.buf.length;
    const start = this.pos - n;
    for (let i = 0; i < n; i++) out[i] = this.buf[(start + i) % B];
    return toRate(out, this.rate, SR);
  }

  async _run() {
    this.busy = true;
    try {
      const frames = [...(this.runs++ % FSK_EVERY ? [] : this._fsk()), ...this._ofdm()];
      for (const f of frames) if (f.ok && !this.done.has(f.msgId)) this._take(f);
      if (this.current?.asm.complete) await this._finish(this.current);
      this.onUpdate?.(this.status());
    } finally {
      this.busy = false;
    }
  }

  /** New OFDM frames. Each is decoded once, as soon as all of it is in. */
  _ofdm() {
    const x = this.recent(this.now - this.ofdmFrom);
    const t0 = this.now - x.length / SR; // audio time of x[0]
    const { frames, next } = ofdmFrames(x);
    this.ofdmFrom = t0 + next / SR;
    const out = [];
    for (const f of frames) {
      const t = t0 + f.pos / SR, last = this.heard[this.heard.length - 1]?.t ?? -Infinity;
      if (t < last + 0.1) continue; // already seen, at the edge of the previous window
      if (t > last + f.profile.frameSec + PAUSE_SEC) this.heard = []; // a new transmission
      this.heard.push({ t, snr: f.snr, ok: f.ok });
      this.signalUntil = this.now + 1;
      out.push({ ...f, t });
    }
    // Noise can look like a frame, a very weak one, a few times an hour. So one that did not
    // decode and is too weak for any speed does not count until another one follows.
    if (out.length && (this.heard.length > 1 || out[0].ok || out[0].snr > NEEDS[0])) {
      const lost = this.heard.filter((f) => !f.ok).length / this.heard.length;
      this._measured(typicalSnr(this.heard.map((f) => f.snr)), out[out.length - 1].profile.step, lost);
    }
    return out;
  }

  /** FSK frames in the last seconds. The same frame shows up in several windows. */
  _fsk() {
    const x = this.recent(FSK_SEC);
    const t0 = this.now - x.length / SR;
    if (!x.some((v) => Math.abs(v) > 0.002)) return [];
    // Speeds with the same chirp share its correlation, and are tried only while some chirp is
    // not explained by a decoded frame. The speed heard last goes first.
    const rhos = new Map();
    const spans = [];
    const out = [];
    for (const p of [...FSK].sort((a, b) => (b === this.current?.profile) - (a === this.current?.profile))) {
      if (!rhos.has(p.chirpLen)) rhos.set(p.chirpLen, syncCorrelation(x, p));
      const rho = rhos.get(p.chirpLen);
      const known = (pk) => spans.some(([a, b]) => pk > a - 400 && pk < b - 400);
      if (findPeaks(rho, SYNC_THRESHOLD, Math.round(p.frameLen * 0.6)).every(known)) continue;
      const { frames, peaks } = demodulate(x, p, { rho });
      if (peaks.length) this.signalUntil = this.now + 1;
      const good = frames.filter((f) => f.ok);
      for (const f of good) {
        spans.push([f.pos, f.pos + p.frameLen]);
        out.push({ ...f, t: t0 + f.pos / SR });
      }
      for (const pk of good.length ? peaks : []) {
        const snr = warmupSnr(x, pk, warmupTone(p));
        if (snr != null) this.tone = { t: t0 + pk / SR, snr };
      }
      if (good.length) {
        const m = this.open.get(good[good.length - 1].msgId);
        const lost = m ? 1 - m.asm.received / (m.top + 1) : 0; // blocks are sent in order: count the gaps
        this._measured(this.tone && this.now - this.tone.t < 120 ? this.tone.snr : null, p.step, lost);
      }
    }
    return out;
  }

  _measured(snr, step, lost) {
    this.link = { snr, step, lost, rec: recommend({ snr, step, lost }) };
  }

  /** Adds a good frame to its message. */
  _take(f) {
    if (!this.open.has(f.msgId)) this.open.set(f.msgId, { asm: new Assembler(), first: f.t, top: -1 });
    const m = this.current = this.open.get(f.msgId);
    m.asm.add([f]);
    m.profile = f.profile;
    m.last = f.t + f.profile.frameSec;
    m.top = Math.max(m.top, f.idx + f.profile.blocks - 1);
  }

  async _finish({ asm, profile, first, last }) {
    this.open.delete(asm.msgId);
    this.done.add(asm.msgId);
    this.current = null;
    let content = null;
    let error = null;
    try {
      content = await decodeMessage(asm.bytes());
    } catch (e) {
      error = e.message;
    }
    // Sound from just before the first frame until now, for the Channel lab.
    const audio = this.recent(this.now - Math.max(0, first - profile.frameSec - 0.5));
    this.onMessage?.({
      msgId: asm.msgId, profile, content, error, blocks: asm.count, rebuilt: asm.rebuilt,
      airSec: last - first, audio, at: new Date(), link: this.link,
    });
  }

  /** Progress of the message being received, for the UI. */
  status() {
    const m = this.current;
    return {
      hearing: this.now < this.signalUntil,
      receiving: !!m,
      profile: m?.profile ?? null,
      msgId: m?.asm.msgId ?? null,
      count: m?.asm.count ?? null,
      received: m?.asm.received ?? 0,
      need: m?.asm.need ?? null,
      ask: m?.asm.askFor() ?? null,
      idleSec: m ? this.now - m.last : 0,
      link: this.link,
    };
  }
}
