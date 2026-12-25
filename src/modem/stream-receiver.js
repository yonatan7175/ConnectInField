// Always-on receiver: feed it live audio, it finds and decodes messages by itself.
// It tries every speed profile, so the sender's profile does not have to be chosen
// on the receiving side. No DOM code here, so it can run on a phone later too.
import { SR, PROFILES, RX_PROFILES } from './profiles.js';
import { demodulate, syncCorrelation, findPeaks, SYNC_THRESHOLD } from './demodulator.js';
import { Assembler, decodeMessage } from './message.js';
import { toRate } from '../dsp/audio-utils.js';
import { warmupSnr, recommend, lostShare, fadeStats } from './linkquality.js';

const STEP_SEC = 1.5; // decode this often
const KEEP_SEC = 90; // raw audio kept (for the Channel lab view of the last message)

export class StreamReceiver {
  /**
   * onUpdate(state) is called after every decode pass.
   * onMessage(msg) is called once per completed message.
   */
  constructor({ onUpdate, onMessage, profiles = RX_PROFILES } = {}) {
    this.onUpdate = onUpdate;
    this.onMessage = onMessage;
    this.profiles = profiles;
    // A window must hold the longest frame plus margin, so every frame is whole in some window.
    this.overlapSec = Math.max(...profiles.map((p) => p.frameSec)) + 0.6;
    this.rate = null;
    this.reset();
  }

  reset() {
    this.asm = null; // the message being received
    this.profile = null; // its profile
    this.firstHeard = 0; // audio time (s) of its first good frame
    this.lastHeard = 0;
    this.done = new Set(); // msgIds already completed (ignore their repeats in overlapping windows)
    this.dropped = new Set(); // msgIds abandoned for a newer message
    this.signalUntil = 0; // time until which a transmission is considered "in progress"
    this.warm = null; // last warm-up measured: { t, snr, profile }
    this.maxRow = -1; // highest frame row heard for the current message
    this.lastLink = null; // link() of the last completed message
    this.flinks = []; // { t, pos, link } of the current message's decoded frames
    this.busy = false;
  }

  /** Feed raw microphone samples at the device rate. */
  push(d, rate) {
    if (this.rate !== rate) {
      this.rate = rate;
      this.buf = new Float32Array(Math.round(KEEP_SEC * rate));
      this.pos = 0; // total samples written
      this.nextRun = Math.round(STEP_SEC * rate);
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
      const winSec = STEP_SEC + this.overlapSec;
      const x = this.recent(winSec);
      const t0 = this.now - x.length / SR; // audio time of x[0]
      let peak = 0;
      for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
      const results = [];
      if (peak > 0.002) {
        // Profiles with the same chirp share its correlation. A variant (another number of
        // FSK frequencies) is tried only when some chirp is not explained by a decoded frame,
        // and the profile heard last goes first, so the variants cost little on a phone.
        const rhos = new Map();
        const spans = [];
        const order = [...this.profiles].sort((a, b) => (b === this.profile) - (a === this.profile));
        for (const p of order) {
          if (!rhos.has(p.chirpLen)) rhos.set(p.chirpLen, syncCorrelation(x, p));
          const rho = rhos.get(p.chirpLen);
          if (p.id !== p.base && !findPeaks(rho, SYNC_THRESHOLD, Math.round(p.frameLen * 0.6))
            .some((pk) => !spans.some(([a, b]) => pk > a - 400 && pk < b - 400))) continue;
          const demod = demodulate(x, p, { rho });
          for (const f of demod.frames) if (f.ok) spans.push([f.pos, f.pos + p.frameLen]);
          const good = demod.frames.filter((f) => f.ok && !this.done.has(f.msgId) && !this.dropped.has(f.msgId));
          if (demod.peaks.length) this.signalUntil = this.now + 1;
          // Link quality from the warm-up tone before a chirp (only the first frame of a
          // transmission has one; elsewhere warmupSnr returns null).
          for (const pk of demod.peaks) {
            const t = t0 + pk / SR;
            if (this.warm && Math.abs(this.warm.t - t) < 0.2) continue; // same chirp, overlapping window
            const w = warmupSnr(x, pk, p.tones[p.tones.length >> 1]);
            if (w) this.warm = { t, snr: w.snr, profile: p.base };
          }
          if (good.length) results.push({ p, good, t0, n: x.length });
        }
      }
      for (const { p, good, n } of results) {
        for (const f of good) {
          if (this.asm && this.asm.msgId !== f.msgId) {
            // A different message started: the sender gave up on the old one.
            this.dropped.add(this.asm.msgId);
            this.asm = null;
          }
          if (!this.asm) {
            this.asm = new Assembler();
            this.profile = p;
            this.firstHeard = t0 + f.pos / SR;
            this.maxRow = -1;
            this.flinks = [];
          }
          this.asm.add([f]);
          this.maxRow = Math.max(this.maxRow, f.idx);
          // Link estimate only from a frame that is whole in this window: the error correction
          // can decode a frame whose end has not arrived yet, and that missing end would look
          // like a fade. Overlapping windows see the frame again, complete.
          const tf = t0 + f.pos / SR;
          if (f.pos + p.frameLen <= n && !this.flinks.some((g) => Math.abs(g.t - tf) < 0.1)) this.flinks.push({ t: tf, link: f.link });
          this.lastHeard = t0 + (f.pos + p.frameLen) / SR;
        }
      }
      if (this.asm?.complete) await this._finish();
      this.onUpdate?.(this.status());
    } finally {
      this.busy = false;
    }
  }

  async _finish() {
    const asm = this.asm;
    const profile = this.profile;
    const link = this.link();
    this.lastLink = link;
    this.done.add(asm.msgId);
    this.asm = null;
    let content = null;
    let error = null;
    try {
      content = await decodeMessage(asm.bytes());
    } catch (e) {
      error = e.message;
    }
    // Audio from just before the first frame to now, for the Channel lab.
    const from = Math.max(0, this.firstHeard - profile.frameSec - 0.5);
    const audio = this.recent(this.now - from);
    this.onMessage?.({
      msgId: asm.msgId, profile, content, error, frames: asm.count, received: asm.received,
      rebuilt: asm.rebuilt, airSec: this.lastHeard - this.firstHeard, audio, at: new Date(), link,
    });
  }

  /**
   * Link quality and recommended profile for the next message: the warm-up SNR of the
   * latest transmission and the share of frames lost so far in the current message.
   */
  link() {
    if (!this.asm && this.lastLink && (!this.warm || this.warm.t < this.lastHeard)) return this.lastLink;
    const snr = this.warm && this.now - this.warm.t < 120 ? this.warm.snr : null;
    const current = this.profile?.base ?? this.warm?.profile ?? null;
    const lost = this.asm ? lostShare(this.asm, this.maxRow) : 0;
    // Fading in the latest transmission: its frames after the warm-up.
    const since = this.warm ? this.warm.t - 0.5 : -Infinity;
    const fade = fadeStats(this.flinks.filter((g) => g.t >= since).sort((a, b) => a.t - b.t));
    return { snr, lost, fade, rec: recommend({ snr, current, lost, fade, extraTones: this.profile ? this.profile.M > PROFILES[this.profile.base]?.M : false }) };
  }

  /** Progress of the message being received, for the UI. */
  status() {
    const a = this.asm;
    return {
      hearing: this.now < this.signalUntil,
      receiving: !!a,
      profile: this.profile,
      msgId: a?.msgId ?? null,
      count: a?.count ?? null,
      received: a?.received ?? 0,
      need: a?.need ?? null,
      missing: a?.missing ?? [],
      plan: a ? a.resendPlan(0) : null,
      ask: a ? a.askFor(0.25) : null,
      idleSec: a ? this.now - this.lastHeard : 0,
      link: this.link(),
    };
  }
}
