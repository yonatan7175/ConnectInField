// Records everything that happens in the normal app during free experiments, without changing
// the app: the audio it plays, the audio its receiver hears, and what the receiver decoded.
// Loaded only by tests/radio-app.html. tools/radio.py free turns it into a report.
import { SR } from '../../src/modem/profiles.js';
import { lowpass } from '../../src/dsp/filters.js';
import { toRate } from '../../src/dsp/audio-utils.js';

const phone = new URLSearchParams(location.search).get('phone') === 'b' ? 'b' : 'a';
const CHUNK_SEC = 15;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const queue = []; // uploads wait here until the server has them
let lastError = false;

async function send(path, body) {
  const r = await fetch(path, { method: 'POST', body, signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error(r.status);
}
(async () => {
  for (;;) {
    if (!queue.length) { await sleep(200); continue; }
    const q = queue[0];
    try {
      if (q.audio) { await send(`/api/audio?name=${q.name}`, q.audio); q.audio = null; }
      await send('/api/report', JSON.stringify({ role: phone, ...q.report }));
      queue.shift();
      lastError = false;
    } catch { lastError = true; await sleep(2000); }
    paint();
  }
})();
const report = (event, data, name, audio) => { queue.push({ name, audio, report: { event, name, ...data } }); paint(); };
const settings = () => Object.fromEntries(['channel', 'speeds'].map((k) => [k, localStorage.getItem(`sheteh.field.${k}`)]));

// --- What the phone plays ---
const played = new WeakMap();
const copy = AudioBuffer.prototype.copyToChannel;
AudioBuffer.prototype.copyToChannel = function (d, ...r) { played.set(this, toRate(d, this.sampleRate, SR)); return copy.call(this, d, ...r); };
const start = AudioBufferSourceNode.prototype.start;
AudioBufferSourceNode.prototype.start = function (when = 0, ...r) {
  const d = this.buffer && played.get(this.buffer);
  if (d) {
    const t0 = Date.now() + Math.max(0, when - this.context.currentTime) * 1000;
    report('free-tx', { t0, sec: d.length / SR, settings: settings() }, `free-tx-${phone}-${Math.round(t0)}`, d);
  }
  return start.call(this, when, ...r);
};

// --- What the receiver hears: resampled to 8 kHz in chunks that join without a seam ---
const PRE = 4096; // samples kept from before, so the filters are settled at the seam
let rec = null;
function push(d, rate) {
  if (!rec || rec.rate !== rate) rec = { id: Date.now(), rate, t0: Date.now() - (d.length / rate) * 1000, parts: [], have: 0, tail: new Float32Array(0), pos: 0, out: 0, seq: 0 };
  rec.parts.push(Float32Array.from(d));
  rec.have += d.length;
  rec.last = Date.now();
  if (rec.have >= CHUNK_SEC * rate) flush();
}
function flush() {
  if (!rec?.have) return;
  const { rate, tail } = rec;
  const x = new Float32Array(tail.length + rec.have);
  x.set(tail);
  let p = tail.length;
  for (const c of rec.parts) { x.set(c, p); p += c.length; }
  const base = rec.pos - tail.length; // position of x[0] in the whole recording
  rec.tail = x.slice(Math.max(0, x.length - PRE));
  rec.pos += rec.have;
  rec.parts = [];
  rec.have = 0;
  lowpass(x, rate, SR * 0.45);
  lowpass(x, rate, SR * 0.45);
  const y = [];
  const first = rec.out;
  for (;; rec.out++) {
    const at = (rec.out * rate) / SR - base, j = Math.floor(at);
    if (j + 1 >= x.length) break;
    y.push(x[j] + (x[j + 1] - x[j]) * (at - j));
  }
  report('free-rx', { rec: rec.id, seq: rec.seq, first, t0: rec.t0, len: y.length, rate }, `free-rx-${phone}-${rec.id}-${String(rec.seq++).padStart(4, '0')}`, Float32Array.from(y));
}
setInterval(() => { if (rec && Date.now() - rec.last > 1500) { flush(); rec = null; } paint(); }, 1000);

let lastAsk = '';
const NativeWorker = window.Worker;
window.Worker = class extends NativeWorker {
  constructor(...a) {
    super(...a);
    this.addEventListener('message', ({ data: m }) => {
      if (m.type === 'message') report('free-msg', { msgId: m.m.msgId, profile: m.m.profile, ok: !!m.m.content, link: m.m.link, blocks: m.m.blocks, rebuilt: m.m.rebuilt });
      if (m.type === 'status' && m.st.receiving && m.st.idleSec > 2.5) {
        const key = `${m.st.msgId}:${m.st.need}`;
        if (key !== lastAsk) { lastAsk = key; report('free-ask', { msgId: m.st.msgId, need: m.st.need, ask: m.st.ask }); }
      }
    });
  }
  postMessage(m, ...r) {
    if (m?.type === 'push') push(m.d, m.rate);
    return super.postMessage(m, ...r);
  }
};

// --- A small bar: is it being recorded, and a place to say what was changed ---
const bar = document.createElement('div');
bar.style.cssText = 'position:sticky;top:0;z-index:99;display:flex;gap:8px;align-items:center;justify-content:space-between;padding:8px 12px;background:#143a63;color:#fff;font-size:14px';
bar.innerHTML = '<span></span><button class="small">📝 הערה</button>';
document.body.prepend(bar);
bar.querySelector('button').onclick = () => {
  const t = prompt('מה התנאים או מה שיניתם? (ווליום, מרחק, מקום, סקוולץ\')');
  if (t) report('free-note', { text: t, at: Date.now() });
};
function paint() {
  bar.firstChild.textContent = `ניסוי חופשי · טלפון ${phone.toUpperCase()} · ` + (lastError ? `⚠ אין חיבור, ${queue.length} ממתינים. לא לסגור!` : queue.length ? `שולח ${queue.length}…` : rec ? '● מוקלט' : '✔ הכול נשמר');
}
paint();
report('free-open', {});
(async () => {
  for (;;) {
    const info = { enabled: true, state: 'free', queued: queue.length, recording: !!rec, hidden: document.hidden };
    try {
      const cmds = await (await fetch(`/api/poll?role=${phone}&info=${encodeURIComponent(JSON.stringify(info))}`, { signal: AbortSignal.timeout(8000) })).json();
      if (cmds.some((c) => c.cmd === 'reload') && !queue.length) location.href = `/tests/radio.html?phone=${phone}`;
    } catch { /* no network now */ }
    await sleep(2000);
  }
})();
window.addEventListener('beforeunload', (e) => { if (queue.length) e.preventDefault(); });
