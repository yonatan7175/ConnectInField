// Lab app: message -> modem -> simulated 624 channel -> receiver, with all the views.
import { SR, PROFILES, PROFILE_LIST } from '../modem/profiles.js';
import { modulate } from '../modem/modulator.js';
import { demodulate, SYNC_THRESHOLD } from '../modem/demodulator.js';
import { encodeMessage, decodeMessage, toFrames, moreFrames, Assembler, repairCount } from '../modem/message.js';
import { simulate, rangeToCnr, audioSnr, FM_THRESHOLD_DB, SQUELCH_DB } from '../channel/channel.js';
import { encodeWav, toRate } from '../dsp/audio-utils.js';
import {
  Timeline, drawWave, drawSpectrogram, drawTrace, drawSpectrum, drawInspector, drawSweep, COLORS, fitCanvas,
} from './plots.js';
import { buildControls, PRESETS, ALL_ITEMS } from './controls.js';
import { buildEditor, renderContent } from './editor.js';
import { BACKGROUNDS } from '../channel/noise.js';
import { LiveMonitor } from './live.js';
import { warmupSnr, recommend, fadeStats } from '../modem/linkquality.js';
import { initField } from './field.js';


const $ = (id) => document.getElementById(id);
const PROFILE_COLORS = { robust: '#3ddc97', normal: '#6e8bff', fast: '#f8a531', turbo: '#c3a6ff' };

const state = {
  params: { ...PRESETS[1].params },
  preset: 'field',
  profile: PROFILES.normal, // default: Normal measured best over the air (README)
  warmupMs: 400,
  repair: 0.25, // repair frames as a share of data frames (0 = off). 25%: see README findings
  content: null,
  enc: null,
  frames: null,
  msgId: 0,
  asm: null,
  rounds: [],
  run: null, // the last reception shown in the views
  selected: null,
  decoded: null,
  busy: false,
  mode: 'sim', // 'sim' = simulated channel, 'real' = play through the speakers
  real: null, // the message being sent for real
};

// ---------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------
async function encodeContent() {
  state.content = editor.content();
  try {
    state.enc = await encodeMessage(state.content);
    const max = state.profile.maxBytes;
    state.encError = state.enc.bytes.length > max ? `גדול מדי לפרופיל ${state.profile.name}: ${state.enc.bytes.length} B (מקסימום ${max} B)` : null;
  } catch (e) {
    state.enc = null;
    state.encError = e.message;
  }
  renderEncStats();
}

function csvSize(c) {
  if (c.type !== 'sicklist') return null;
  const csv = 'מספר אישי,שם,סטטוס,הערה\n' + c.rows.map((r) => [r.pn, r.name, r.status, r.note].join(',')).join('\n');
  return new TextEncoder().encode(csv).length;
}

function renderEncStats() {
  const el = $('encStats');
  if (!state.enc) {
    el.innerHTML = `<div class="warn">${state.encError || ''}</div>`;
    return;
  }
  const n = state.enc.bytes.length;
  const kOf = (p) => Math.ceil(n / p.payload);
  const framesOf = (p) => kOf(p) + repairCount(kOf(p), state.repair);
  const csv = csvSize(state.content);
  const air = PROFILE_LIST.map((p) => {
    const t = state.warmupMs / 1000 + framesOf(p) * p.frameSec;
    return `<div style="${p.id === state.profile.id ? 'outline:1px solid var(--accent)' : ''}"><span class="mini">${p.name}</span><b>${t.toFixed(1)} שנ׳</b><span class="mini">${kOf(p)}${state.repair ? `+${repairCount(kOf(p), state.repair)}` : ''} × ${p.payload} B</span></div>`;
  }).join('');
  el.innerHTML = `
    ${csv ? `<div class="row"><span>אותו מידע כקובץ אקסל/CSV</span><b>${csv} B</b></div>` : ''}
    <div class="row"><span>קידוד חסכוני${state.enc.compressed ? ' + דחיסה' : ''}</span><b>${n} B</b></div>
    ${state.encError ? `<div class="warn">${state.encError}</div>` : ''}
    <div class="mini" style="margin-top:4px">זמן שידור לפי פרופיל (מסגרות × גודל):</div>
    <div class="air">${air}</div>`;
}

// ---------------------------------------------------------------------------
// Transmission rounds
// ---------------------------------------------------------------------------
function matchTruth(demod, layout, sim, profile) {
  // Pair each received frame with the transmitted frame at the same position.
  const tol = profile.frameLen / 2;
  const txPos = layout.frames.map((f) => (sim.pre + f.chirpStart) * sim.ratio);
  for (const f of demod.frames) {
    let best = -1, bd = Infinity;
    txPos.forEach((p, i) => {
      const d = Math.abs(p - f.pos);
      if (d < bd) {
        bd = d;
        best = i;
      }
    });
    f.truth = bd < tol ? best : -1;
  }
  let symErr = 0, symTot = 0, bitErr = 0;
  for (const f of demod.frames) {
    if (f.truth < 0) continue;
    const t = layout.frames[f.truth].symbols;
    for (let s = 0; s < t.length; s++) {
      symTot++;
      if (f.decisions[s] !== t[s]) {
        symErr++;
        let x = f.decisions[s] ^ t[s];
        while (x) {
          bitErr += x & 1;
          x >>= 1;
        }
      }
    }
  }
  // Transmitted frames with no received counterpart at all (sync never found).
  const found = new Set(demod.frames.filter((f) => f.truth >= 0).map((f) => f.truth));
  const lost = layout.frames.map((_, i) => i).filter((i) => !found.has(i));
  return { symErr, symTot, bitErr, lost };
}

async function transmitNew() {
  if (state.busy) return;
  await encodeContent();
  if (!state.enc || state.encError) {
    setStatus('bad', state.encError || 'אין מה לשלוח');
    return;
  }
  state.msgId = (Math.random() * 0xffff) | 0;
  state.txProfile = state.profile;
  state.txRepair = state.repair;
  state.frames = toFrames(state.enc.bytes, state.msgId, state.profile, state.repair);
  state.txBytes = state.enc.bytes;
  state.nextRow = state.frames.length; // next new repair frame ("send N more")
  state.k = state.frames[0][3];
  state.asm = new Assembler();
  state.rounds = [];
  state.decoded = null;
  if (state.mode === 'real') {
    state.real = { msgId: state.msgId, frames: state.frames, profile: state.profile, rounds: [], bytes: state.enc.bytes, nextRow: state.frames.length };
    realSend(state.frames, 'הודעה חדשה');
    return;
  }
  await sendRound(state.frames);
}

// ---------------------------------------------------------------------------
// Real transmission through the speakers
// ---------------------------------------------------------------------------
const msgCode = (id) => id.toString(16).toUpperCase().padStart(4, '0');
let realTimer = 0;

function realSend(frameList, what) {
  const r = state.real;
  if (!r || !frameList.length) return;
  const { samples } = modulate(r.profile, frameList, { warmupMs: state.warmupMs });
  const dur = samples.length / SR;
  r.rounds.push({ n: frameList.length, sec: dur, what });
  r.playing = true;
  play(samples, { track: false, onEnd: () => realDone() });
  const t0 = performance.now();
  clearInterval(realTimer);
  realTimer = setInterval(() => {
    const t = Math.min(dur, (performance.now() - t0) / 1000);
    setRealStatus('busy', `🔊 משדר ברמקול… ${t.toFixed(1)} / ${dur.toFixed(1)} שנ׳ (${frameList.length} מסגרות)`);
  }, 100);
  renderReal();
}
function realDone() {
  clearInterval(realTimer);
  if (!state.real?.playing) return;
  state.real.playing = false;
  setRealStatus('ok', `✔ השידור הסתיים. בדקו במחשב המקבל שהופיע קוד ${msgCode(state.real.msgId)}.`);
  renderReal();
}
function setRealStatus(kind, text) {
  const el = $('realStatus');
  el.className = 'status ' + kind;
  el.textContent = text;
}
function renderReal() {
  const r = state.real;
  const playing = !!r?.playing;
  $('realResendBtn').disabled = !r || playing;
  $('realResendAll').disabled = !r || playing;
  $('realStop').disabled = !playing;
  if (!r) {
    $('realMetrics').innerHTML = '';
    return;
  }
  const k = r.frames[0][3];
  const air = r.rounds.reduce((a, x) => a + x.sec, 0);
  $('realMetrics').innerHTML = [
    metric('קוד הודעה', `<span class="code">${msgCode(r.msgId)}</span>`, '', '', 'המקבל מציג את אותו קוד, כך שיודעים שזו אותה הודעה.'),
    metric('מסגרות', `${k} + ${r.frames.length - k}`, '', 'נתונים + רזרביות'),
    metric('זמן שידור', air.toFixed(1), '', 'שנ׳', 'כולל שליחות חוזרות'),
    metric('פרופיל', r.profile.name, '', `${r.rounds.length} שידורים`),
  ].join('');
}
$('realResendBtn').onclick = () => {
  const r = state.real;
  if (!r) return;
  const n = parseInt($('realResendList').value, 10);
  if (!(n > 0 && n < 256)) {
    setRealStatus('bad', 'הקלידו כמה מסגרות המקבל ביקש, למשל 2');
    return;
  }
  realMore(n);
};
$('realResendAll').onclick = () => state.real && realSend(state.real.frames, 'שליחה חוזרת של הכול');
function realMore(n) {
  const r = state.real;
  const list = moreFrames(r.bytes, r.msgId, r.profile, r.nextRow, n, r.frames);
  r.nextRow += list.length;
  realSend(list, `עוד ${n} מסגרות`);
}
$('realStop').onclick = () => {
  stopPlayback();
  clearInterval(realTimer);
  if (state.real) state.real.playing = false;
  setRealStatus('bad', '■ השידור נעצר באמצע');
  renderReal();
};

function setMode(mode) {
  state.mode = mode;
  document.body.classList.toggle('mode-real', mode === 'real');
  document.querySelectorAll('#modeSeg button').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  $('transmit').textContent = mode === 'real' ? '🔊 שדר' : '▶ שלח';
  $('sendTransmit').textContent = mode === 'real' ? '🔊 שדר את ההודעה ברמקול' : '▶ שלח הודעה';
  $('auto').disabled = mode === 'real';
  if (mode === 'sim') requestAnimationFrame(redrawVisible);
}
$('modeSeg').onclick = (e) => {
  const b = e.target.closest('button');
  if (b) setMode(b.dataset.mode);
};

async function resendMissing() {
  if (!state.asm || state.busy) return;
  const n = state.asm.askFor(state.txRepair);
  if (n === 0) return;
  let list;
  if (n === null) list = state.frames.slice(0, state.k + repairCount(state.k, state.txRepair));
  else {
    list = moreFrames(state.txBytes, state.msgId, state.txProfile, state.nextRow, n, state.frames);
    state.nextRow += list.length;
    state.frames.push(...list);
  }
  await sendRound(list);
}

async function sendRound(frameList) {
  state.busy = true;
  setStatus('busy', 'משדר…');
  await new Promise((r) => setTimeout(r, 10));
  const t0 = performance.now();
  const profile = state.txProfile; // resends must use the profile the message was framed for
  const roundNo = state.rounds.length;
  const { samples, layout } = modulate(profile, frameList, { warmupMs: state.warmupMs });
  const sim = simulate(samples, { ...state.params, seed: state.params.seed + roundNo * 7919 });
  const demod = demodulate(sim.rx, profile);
  const truth = matchTruth(demod, layout, sim, profile);
  const before = state.asm.received;
  state.asm.add(demod.frames);
  const okHere = demod.frames.filter((f) => f.ok && f.msgId === state.msgId).length;
  state.rounds.push({ sent: frameList.length, ok: okHere, air: samples.length / SR, gained: state.asm.received - before });
  state.run = state.simRun = { mode: 'sim', profile, tx: sim.txAligned, rx: sim.rx, layout, sim, demod, truth, txRaw: samples, ms: performance.now() - t0 };
  state.decoded = null;
  if (state.asm.complete) {
    try {
      state.decoded = await decodeMessage(state.asm.bytes());
    } catch (e) {
      state.decodeError = e.message;
    }
  }
  // Keep the selected frame if it still exists, otherwise pick the first failure.
  const fail = demod.frames.find((f) => !f.ok);
  state.selected = fail ?? demod.frames[0] ?? null;
  state.busy = false;
  renderAll();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function setStatus(kind, text, { sendPage = true } = {}) {
  const ids = sendPage ? ['status', 'sendStatus'] : ['status'];
  for (const id of ids) {
    const el = $(id);
    el.className = 'status ' + kind;
    el.textContent = text;
  }
}

function metric(k, v, cls = '', sub = '', help = '') {
  return `<div class="metric ${cls}"><div class="k"${help ? ` title="${help}"` : ''}>${k}</div><div class="v">${v}${sub ? ` <small>${sub}</small>` : ''}</div></div>`;
}

function renderAll() {
  renderResult();
  renderSend();
  renderPipeline();
  renderDecoded();
  setupTimelineData();
  renderInspector();
  renderSpectrum();
}

function renderResult() {
  const run = state.run;
  if (!run) return;
  const { demod } = run;
  if (run.mode === 'live') {
    const ok = demod.frames.filter((f) => f.ok).length;
    const asm = run.asm;
    const o = { sendPage: false };
    if (asm.complete) setStatus('ok', '✔ ההודעה התקבלה מהקלטה אמיתית', o);
    else if (ok) setStatus('part', `חלקי: חסרות עוד ${asm.need} מסגרות מתוך ${asm.count}`, o);
    else setStatus('bad', demod.peaks.length ? '✖ נמצאה התחלת מסגרת, אבל אף מסגרת לא עברה בדיקה' : '✖ לא נמצא אות', o);
    $('metrics').innerHTML = [
      metric('מסגרות תקינות', `${ok}/${demod.frames.length}`),
      metric('התחלות מסגרת שזוהו', demod.peaks.length),
      metric('משך', (run.rx.length / SR).toFixed(1), '', 'שנ׳'),
      metric('פרופיל', run.profile.name),
    ].join('');
    $('rounds').innerHTML = '';
    $('resend').disabled = true;
    return;
  }
  const asm = state.asm;
  if (!state.rounds.length) return;
  const total = state.frames.length;
  const k = state.k;
  const lastRound = state.rounds[state.rounds.length - 1];
  const rounds = state.rounds.length > 1 ? ` אחרי ${state.rounds.length} סבבים` : '';
  const rebuilt = asm.rebuilt ? ` (${asm.rebuilt === 1 ? 'מסגרת אחת שאבדה שוחזרה' : `${asm.rebuilt} מסגרות שאבדו שוחזרו`} מהרזרביות)` : '';
  if (asm.complete && state.decoded) setStatus('ok', `✔ ההודעה התקבלה${rounds}${rebuilt}`);
  else if (asm.received) setStatus('part', `חסרות עוד ${asm.need} מסגרות מתוך ${k}: צריך שליחה חוזרת`);
  else setStatus('bad', `✖ לא התקבל כלום (0 מתוך ${total} מסגרות)`);

  const air = state.rounds.reduce((a, r) => a + r.air, 0);
  const deliveredBits = asm.complete ? state.enc.bytes.length * 8 : 0;
  const { symErr, symTot, bitErr } = run.truth;
  const ser = symTot ? symErr / symTot : 0;
  const s = run.sim;
  const okFrames = lastRound.ok;
  $('metrics').innerHTML = [
    metric('מסגרות בסבב הזה', `${okFrames}/${lastRound.sent}`, okFrames === lastRound.sent ? 'good' : okFrames ? 'warn' : 'bad'),
    metric('זמן שידור (סה"כ)', air.toFixed(1), '', 'שנ׳'),
    metric('נתונים + רזרביות', state.txRepair ? `${k} + ${total - k}` : `${k} + 0`, '', state.txRepair ? `${Math.round(state.txRepair * 100)}%` : 'כבוי'),
    metric('שוחזרו מרזרביות', asm.rebuilt, asm.rebuilt ? 'good' : ''),
    metric('מהירות בפועל', asm.complete ? Math.round(deliveredBits / air) : '–', '', 'bit/s'),
    metric('עוצמת אות (CNR)', s.cnrMean.toFixed(1), s.cnrMean < FM_THRESHOLD_DB ? 'bad' : s.cnrMean < FM_THRESHOLD_DB + 6 ? 'warn' : 'good', 'dB'),
    metric('יחס אות לרעש בשמע', s.snrAudio.toFixed(1), '', 'dB'),
    metric('צלילים שגויים לפני תיקון', (ser * 100).toFixed(2) + '%', ser > 0.1 ? 'bad' : ser > 0.01 ? 'warn' : 'good'),
    metric('ביטים שתוקנו', bitErr),
    metric('קליקים ב-FM', s.clicks, s.clicks > 20 ? 'warn' : ''),
    metric('נפילות אות', s.dropouts.length, s.dropouts.length ? 'warn' : ''),
    metric('קליפינג שידור / קליטה', `${(s.clippedTx * 100).toFixed(1)}/${(s.clippedRx * 100).toFixed(1)}%`, s.clippedTx + s.clippedRx > 0.01 ? 'warn' : ''),
  ].join('');
  $('rounds').innerHTML = state.rounds
    .map((r, i) => `<span class="r">סבב ${i + 1}: נשלחו ${r.sent}, התקבלו ${r.ok} (${r.gained} חדשות) · ${r.air.toFixed(1)} שנ׳</span>`)
    .join('') + `<span class="r mini">חישוב ${run.ms.toFixed(0)} ms</span>`;
  const ask = asm.askFor(state.txRepair);
  $('resend').disabled = asm.complete;
  $('resend').textContent = asm.complete ? '⟳ שלח עוד מסגרות' : ask === null ? `⟳ שלח שוב הכול (${total})` : `⟳ שלח עוד ${ask} מסגרות`;
}

function renderPipeline() {
  const p = state.params;
  const s = state.run?.mode === 'sim' ? state.run.sim : null;
  const cnr = rangeToCnr(p);
  const lvl = (bad, warn) => (bad ? 'bad' : warn ? 'warn' : '');
  const chips = [
    ['טלפון שולח', `${p.txGainDb >= 0 ? '+' : ''}${p.txGainDb} dB${p.bgType !== 'none' ? ` · ${BACKGROUNDS[p.bgType]} ${p.bgLevel} dB` : ''}`, lvl(false, p.bgType !== 'none' && p.bgLevel > -15)],
    [p.coupling === 'air' ? 'דרך האוויר' : 'כבל שמע', p.coupling === 'air' ? `הד ${p.reverbDb} dB` : 'ישיר', lvl(false, p.coupling === 'air')],
    ['שידור 624', `${p.lowCut}–${p.highCut} Hz${s && s.clippedTx > 0.001 ? ` · קליפינג ${(s.clippedTx * 100).toFixed(1)}%` : ''}${p.pttDelayMs > state.warmupMs ? ' · ה-PTT חותך נתונים!' : ''}`, lvl(p.pttDelayMs > state.warmupMs, s && s.clippedTx > 0.001)],
    ['קישור VHF FM', `${p.rangeKm} ק"מ · CNR ${cnr.toFixed(0)} dB${p.doppler > 0 ? ` · דעיכות ${p.doppler} Hz` : ''}`, lvl(cnr < FM_THRESHOLD_DB, cnr < FM_THRESHOLD_DB + 6 || p.dropoutRate > 0 || p.impulseRate > 0)],
    ['קליטה 624', `${p.squelch ? 'השתקה פועלת' : 'השתקה כבויה'}${s ? ` · ${s.clicks} קליקים` : ''}`, lvl(false, s && s.clicks > 20)],
    ['טלפון מקבל', `${p.rxGainDb >= 0 ? '+' : ''}${p.rxGainDb} dB · ${p.clockPpm} ppm${s && s.clippedRx > 0.001 ? ' · קליפינג' : ''}`, lvl(s && s.clippedRx > 0.01, Math.abs(p.clockPpm) > 200 || (s && s.clippedRx > 0.001))],
  ];
  $('pipeline').innerHTML = chips
    .map(([t, v, c], i) => `${i ? '<div class="pipe-arrow">←</div>' : ''}<div class="pipe ${c}"><div class="t">${t}</div><div class="v">${v}</div></div>`)
    .join('');
}

function renderDecoded() {
  // Send page: the simulated transmission.
  const el = $('decoded');
  const info = $('decInfo');
  if (state.asm) {
    if (state.decoded) {
      const match = JSON.stringify(state.decoded) === JSON.stringify(normalizeForCompare(state.content));
      info.innerHTML = match ? '<span style="color:var(--ok)">זהה בדיוק למה שנשלח ✔</span>' : '<span style="color:var(--bad)">שונה ממה שנשלח!</span>';
      el.innerHTML = renderContent(state.decoded);
    } else {
      info.textContent = '';
      el.innerHTML = incompleteHtml(state.asm);
    }
  }
  // Live page: real audio.
  const run = state.run;
  if (run?.mode === 'live') {
    $('liveStatus').innerHTML = run.decoded ? '<span style="color:var(--ok)">ההודעה פוענחה ✔</span>' : `${run.demod.frames.filter((f) => f.ok).length} מסגרות תקינות`;
    $('liveDecoded').innerHTML = (run.decoded ? renderContent(run.decoded) : incompleteHtml(run.asm))
      + '<a class="more" href="#channel">לצפייה בהקלטה בציר הזמן של מעבדת התווך ←</a>';
  }
}

function incompleteHtml(asm) {
  const miss = asm.missing;
  return `<div class="missing">ההודעה לא שלמה. ${miss ? `צריך עוד <b>${asm.need}</b> מסגרות (כל מסגרת חדשה עוזרת, לא משנה אילו אבדו).` : 'עוד לא פוענחה אף מסגרת.'}</div>
    <div class="hint" style="margin-top:6px">לכל מסגרת יש חותמת בדיקה משלה, כך שהודעה חלקית לעולם לא מוצגת כאילו היא שלמה. לחצו "שלח עוד מסגרות", כמו שהמקבל אומר בקשר "תשלח עוד 2".</div>`;
}

// ---------------------------------------------------------------------------
// Send page summary
// ---------------------------------------------------------------------------
function renderSend() {
  const run = state.simRun;
  if (!run || !state.asm || !state.rounds.length) return; // nothing simulated yet (e.g. a real send)
  const asm = state.asm;
  const s = run.sim;
  const air = state.rounds.reduce((a, r) => a + r.air, 0);
  const last = state.rounds[state.rounds.length - 1];
  const speed = asm.complete ? Math.round((state.enc.bytes.length * 8) / air) : null;
  const sig = s.cnrMean;
  const sigWord = sig < SQUELCH_DB ? 'אין' : sig < FM_THRESHOLD_DB ? 'חלש מאוד' : sig < FM_THRESHOLD_DB + 6 ? 'חלש' : sig < 25 ? 'טוב' : 'חזק';
  $('sendMetrics').innerHTML = [
    metric('מסגרות שהגיעו', `${last.ok}/${last.sent}`, last.ok === last.sent ? 'good' : last.ok ? 'warn' : 'bad', state.rounds.length > 1 ? `סבב ${state.rounds.length}` : '',
      'מסגרות שעברו את בדיקת החותמת בשידור האחרון (נתונים + רזרביות).'),
    metric('זמן שידור', air.toFixed(1), '', 'שנ׳', 'זמן השידור הכולל, כולל שליחות חוזרות.'),
    metric('מהירות אמיתית', speed ?? '–', '', 'bit/s', 'גודל ההודעה חלקי זמן השידור הכולל.'),
    metric('אות הקשר', sigWord, sig < FM_THRESHOLD_DB ? 'bad' : sig < FM_THRESHOLD_DB + 6 ? 'warn' : 'good', `${sig.toFixed(0)} dB`,
      'יחס אות לרעש במקלט (CNR). מתחת ל-10 dB בערך מתחילים קליקים; מתחת ל-4 dB ההשתקה סוגרת.'),
  ].join('');
  // Link quality and the profile to use next (same logic as the real receiver).
  const pk = run.demod.peaks?.[0];
  const wu = pk != null ? warmupSnr(run.rx, pk, run.profile.tones[run.profile.tones.length >> 1]) : null;
  const fade = fadeStats(run.demod.frames.filter((f) => f.ok).sort((a, b) => a.pos - b.pos));
  const rec = recommend({ snr: wu?.snr ?? null, current: run.profile.id, lost: last.sent ? 1 - last.ok / last.sent : 0, fade });
  showRec($('sendRec'), rec, { current: run.profile.id });
  const ask = asm.askFor(state.txRepair);
  $('sendResend').disabled = asm.complete;
  $('sendResend').textContent = asm.complete ? '⟳ שלח עוד מסגרות' : ask === null ? '⟳ שלח שוב הכול' : `⟳ שלח עוד ${ask} מסגרות`;
  drawSendStrip();
}

/**
 * Recommendation box: which profile to use for the next message and why.
 * On the receiver it also gives the sentence to say over the radio; on the Send page a button.
 */
function showRec(el, rec, { current, receiver = false } = {}) {
  el.hidden = !rec;
  if (!rec) return;
  const p = PROFILES[rec.id];
  const cur = PROFILES[current];
  let head;
  let why = rec.reason;
  if (rec.change && cur) {
    const r = p.netBps / cur.netBps;
    head = `💡 להודעה הבאה: <b>${p.name}</b>`;
    why += r > 1 ? ` · פי ${r.toFixed(r < 2 ? 1 : 0)} מהיר מ${cur.name}` : ` · איטי מ${cur.name}, אבל עמיד יותר`;
  } else {
    head = `✔ <b>${p.name}</b> מתאים לקשר הזה`;
  }
  let html = `<div class="rec-head">${head}</div><div class="rec-why">${why}</div>`;
  if (rec.weak) html += '<div class="rec-warn">⚠ הקשר על הקצה, גם לחסין. עוזר: להתקרב, להגביה את האנטנה, לצאת ממבנה, לכבות השתקה (squelch).</div>';
  if (receiver && rec.change) html += `<div class="rec-say">אמרו לשולח בקשר: <b>"תעבור ל${p.name}"</b></div>`;
  if (!receiver && rec.change) html += `<button class="small accent" data-use-profile="${p.id}">עבור ל${p.name}</button>`;
  el.className = 'rec' + (rec.weak ? ' weak' : rec.change ? ' change' : '');
  el.innerHTML = html;
}
$('sendRec').addEventListener('click', (e) => {
  const b = e.target.closest('[data-use-profile]');
  if (b) useProfile(b.dataset.useProfile);
});

function drawSendStrip() {
  const run = state.simRun;
  const canvas = $('sendStrip');
  const { ctx, w, h } = fitCanvas(canvas);
  ctx.clearRect(0, 0, w, h);
  if (!run || !w) return;
  const dur = run.rx.length / SR;
  drawFrames(ctx, w, h, { t0: 0, t1: dur, w, x: (t) => (t / dur) * w, t: (x) => (x / w) * dur }, run);
}

$('sendStrip').addEventListener('click', (e) => {
  const run = state.simRun;
  if (!run) return;
  const r = e.currentTarget.getBoundingClientRect();
  const t = ((e.clientX - r.left) / r.width) * (run.rx.length / SR);
  state.run = run;
  state.selected = frameAt(t) ?? state.selected;
  location.hash = '#channel';
  renderAll();
});

/** Frame label: data frames '#3', repair frames 'R1'. */
const frameLabel = (idx, count) => (idx < count ? '#' + idx : 'R' + (idx - count + 1));

function normalizeForCompare(c) {
  if (c.type === 'sicklist') return { type: 'sicklist', rows: c.rows.map((r) => ({ pn: String(parseInt(r.pn, 10) || 0).padStart(7, '0'), name: r.name, status: r.status, note: r.note })) };
  if (c.type === 'file') return { type: 'file', name: c.name, data: c.data };
  return c;
}

// ---------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------
const timeline = new Timeline($('timeline'));

function frameAt(t) {
  const run = state.run;
  if (!run) return null;
  const pos = t * SR;
  return run.demod.frames.find((f) => pos >= f.pos && pos < f.pos + run.profile.frameLen) ?? null;
}

/** Sent frames (top row) and received frames (bottom row) for a run. */
function drawFrames(ctx, w, h, v, run) {
    if (!run) return;
    const fl = run.profile.frameLen;
    const half = h / 2;
    ctx.font = '10px ui-monospace, monospace';
    if (run.layout) {
      run.layout.frames.forEach((f, i) => {
        const a = v.x((run.sim.pre + f.chirpStart) / SR);
        const c = v.x((run.sim.pre + f.dataStart) / SR);
        const b = v.x((run.sim.pre + f.end) / SR);
        const repair = f.idx >= f.bytes[3];
        ctx.fillStyle = repair ? 'rgba(195,166,255,0.45)' : 'rgba(76,201,240,0.35)';
        ctx.fillRect(a, 3, c - a, half - 5);
        ctx.fillStyle = repair ? 'rgba(195,166,255,0.22)' : 'rgba(76,201,240,0.18)';
        ctx.fillRect(c, 3, b - c, half - 5);
        if (b - a > 18) {
          ctx.fillStyle = repair ? '#e6dcff' : '#cfefff';
          ctx.fillText(frameLabel(f.idx, f.bytes[3]) + (repair && b - a > 60 ? ' רזרבית' : ''), a + 3, half - 6);
        }
        if (run.truth.lost.includes(i)) {
          ctx.fillStyle = 'rgba(255,90,95,0.25)';
          ctx.fillRect(a, half + 2, b - a, half - 5);
          ctx.strokeStyle = COLORS.bad;
          ctx.setLineDash([3, 3]);
          ctx.strokeRect(a + 0.5, half + 2.5, b - a - 1, half - 6);
          ctx.setLineDash([]);
          if (b - a > 40) {
            ctx.fillStyle = COLORS.bad;
            ctx.fillText('לא זוהתה', a + 3, h - 6);
          }
        }
      });
    }
    for (const f of run.demod.frames) {
      const a = v.x(f.pos / SR);
      const b = v.x((f.pos + fl) / SR);
      ctx.fillStyle = !f.ok ? 'rgba(255,90,95,0.6)' : f.idx >= f.count ? 'rgba(195,166,255,0.7)' : 'rgba(61,220,151,0.55)';
      ctx.fillRect(a, half + 2, b - a, half - 5);
      if (f.kind !== 'sync') {
        ctx.strokeStyle = '#fff';
        ctx.setLineDash([2, 3]);
        ctx.strokeRect(a + 0.5, half + 2.5, b - a - 1, half - 6);
        ctx.setLineDash([]);
      }
      if (b - a > 18) {
        ctx.fillStyle = '#081016';
        ctx.fillText(f.ok ? frameLabel(f.idx, f.count) + (f.kind !== 'sync' ? ' (משוער)' : '') : 'פגומה ✖', a + 3, h - 6);
      }
      if (f === state.selected) {
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 2;
        ctx.strokeRect(a + 1, 1, b - a - 2, h - 2);
        ctx.lineWidth = 1;
      }
    }
}

timeline.addTrack({
  id: 'frames', label: 'מסגרות: נשלחו / התקבלו', height: 46,
  draw(ctx, w, h, v) {
    drawFrames(ctx, w, h, v, state.run);
  },
});

timeline.addTrack({
  id: 'txwave', label: 'שמע ששודר (TX)', height: 70,
  draw(ctx, w, h, v) {
    if (state.run?.tx) drawWave(ctx, w, h, state.run.tx, SR, v, COLORS.tx);
    else {
      ctx.fillStyle = COLORS.dim;
      ctx.fillText('(הקלטה אמיתית: אין מקור להשוואה)', 140, h / 2 + 4);
    }
  },
});
timeline.addTrack({
  id: 'txspec', label: 'ספקטרוגרמה ששודרה', height: 90,
  draw(ctx, w, h, v, canvas) {
    if (state.run?.tx) drawSpectrogram(ctx, w, h, state.run.tx, SR, v, canvas);
  },
  hover: specHover,
});
timeline.addTrack({
  id: 'cnr', label: 'קישור הקשר: עוצמת אות (CNR, dB)', height: 70,
  draw(ctx, w, h, v) {
    const s = state.run?.sim;
    const dt = s ? s.blockSize / SR : 0.001;
    for (const [a, b] of s?.dropouts ?? []) {
      ctx.fillStyle = 'rgba(255,90,95,0.25)';
      ctx.fillRect(v.x(a), 0, Math.max(1, v.x(b) - v.x(a)), h);
    }
    drawTrace(ctx, w, h, s?.cnrTrace, dt, v, {
      min: -5, max: 50, color: '#c3a6ff',
      lines: [
        { v: FM_THRESHOLD_DB, color: 'rgba(255,209,102,0.7)', label: 'סף FM' },
        { v: SQUELCH_DB, color: 'rgba(255,90,95,0.7)', label: 'השתקה סוגרת' },
      ],
      fillBelow: SQUELCH_DB,
    });
    if (!s) {
      ctx.fillStyle = COLORS.dim;
      ctx.fillText('(הקלטה אמיתית)', 140, h / 2 + 4);
    }
  },
  hover(ctx, w, h, v, t) {
    const s = state.run?.sim;
    if (!s) return;
    const i = Math.floor((t * SR) / s.blockSize);
    const val = s.cnrTrace[i];
    if (val != null) hoverNote(`CNR ${Number.isNaN(val) ? 'אין נושא' : val.toFixed(1) + ' dB'}`);
  },
});
timeline.addTrack({
  id: 'rxwave', label: 'שמע שנקלט (RX)', height: 70,
  draw(ctx, w, h, v) {
    if (state.run) drawWave(ctx, w, h, state.run.rx, SR, v, COLORS.rx);
  },
});
timeline.addTrack({
  id: 'rxspec', label: 'ספקטרוגרמה שנקלטה', height: 90,
  draw(ctx, w, h, v, canvas) {
    if (state.run) drawSpectrogram(ctx, w, h, state.run.rx, SR, v, canvas);
  },
  hover: specHover,
});
timeline.addTrack({
  id: 'sync', label: 'גלאי התחלת מסגרת (התאמה לשריקה)', height: 54,
  draw(ctx, w, h, v) {
    const d = state.run?.demod;
    drawTrace(ctx, w, h, d?.rho, 1 / SR, v, {
      min: 0, max: 1, color: '#9fe7ff',
      lines: [{ v: SYNC_THRESHOLD, color: 'rgba(255,255,255,0.35)', label: 'סף' }],
    });
    for (const p of d?.peaks ?? []) {
      const x = v.x(p / SR);
      ctx.fillStyle = COLORS.ok;
      ctx.beginPath();
      ctx.moveTo(x, 2);
      ctx.lineTo(x - 4, 9);
      ctx.lineTo(x + 4, 9);
      ctx.fill();
    }
  },
});

function specHover(ctx, w, h, v, t, cy) {
  if (!cy) return;
  const f = (1 - cy.y / cy.h) * (SR / 2);
  hoverNote(`${f.toFixed(0)} Hz`);
  ctx.fillStyle = 'rgba(255,255,255,0.4)';
  ctx.fillRect(0, cy.y, w, 1);
}

let hoverText = '';
function hoverNote(s) {
  hoverText = s;
}
timeline.onCursor = (t, track) => {
  const el = $('hoverInfo');
  if (t == null) {
    el.innerHTML = '&nbsp;';
    return;
  }
  hoverText = '';
  requestAnimationFrame(() => {
    const f = frameAt(t);
    const parts = [`זמן ${t.toFixed(3)} שנ׳`];
    if (hoverText) parts.push(hoverText);
    if (f) parts.push(`מסגרת ${f.ok ? frameLabel(f.idx, f.count) : '(פגומה)'} · ${f.kind === 'sync' ? 'השריקה זוהתה' : 'מיקום משוער'} · תזמון ${f.timing.join('→')} דגימות`);
    el.textContent = parts.join('   ·   ');
  });
  void track;
};
timeline.onClick = (t) => {
  const f = frameAt(t);
  if (f) {
    state.selected = f;
    renderInspector();
    timeline.draw();
  }
};
$('zoomReset').onclick = () => timeline.setView(0, timeline.dur);

function setupTimelineData() {
  if (!state.run) return;
  // Keep the zoom when re-running the same message; reset it when the length changes.
  const d = state.run.rx.length / SR;
  timeline.setDuration(d, Math.abs(timeline.dur - d) < 0.5);
}

function renderInspector() {
  const run = state.run;
  const f = state.selected;
  const truth = run?.layout && f && f.truth >= 0 ? run.layout.frames[f.truth].symbols : null;
  const res = drawInspector($('inspector'), f, run?.profile ?? state.profile, truth);
  const info = $('inspInfo');
  if (!f) {
    info.textContent = '';
    return;
  }
  const errs = res?.errors;
  info.innerHTML = `${f.ok ? `<span style="color:var(--ok)">מסגרת ${frameLabel(f.idx, f.count)} ✔ תקינה</span>` : '<span style="color:var(--bad)">מסגרת פגומה</span>'}
    · ${run.profile.nSym} ${run.profile.kind === 'ofdm' ? 'נקודות' : 'צלילים'}${errs != null ? ` · <b>${errs}</b> שגויים (${((errs / run.profile.nSym) * 100).toFixed(1)}%)` : ''}
    · בהירות ${(f.quality * 100).toFixed(0)}%${f.snrDb != null ? ` · SNR ${f.snrDb.toFixed(1)} dB` : ''}`;
}

function renderSpectrum() {
  const run = state.run;
  if (!run) return;
  const p = run.profile;
  const range = run.sim ? [run.sim.carrier[0], run.sim.carrier[1]] : null;
  drawSpectrum($('spectrum'), { tx: run.tx, rx: run.rx, sr: SR, band: [state.params.lowCut, state.params.highCut], tones: p.tones, range });
}

// ---------------------------------------------------------------------------
// Audio playback, WAV export
// ---------------------------------------------------------------------------
let audioCtx = null;
let player = null;
function ac() {
  if (!audioCtx) audioCtx = new AudioContext();
  return audioCtx;
}
function stopPlayback() {
  if (player) {
    // Detach first: the stopped source's "ended" event arrives later and must not stop
    // (or report as finished) a playback that started after it.
    player.src.onended = null;
    try { player.src.stop(); } catch { /* already stopped */ }
    cancelAnimationFrame(player.raf);
    player = null;
  }
  timeline.playhead = null;
  timeline.drawOverlays();
}
function play(data, { track = true, onEnd = null } = {}) {
  if (!data) return;
  stopPlayback();
  const ctx = ac();
  ctx.resume();
  const buf = ctx.createBuffer(1, data.length, SR);
  buf.copyToChannel(data, 0);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  const start = ctx.currentTime + 0.05;
  src.start(start);
  player = { src, raf: 0 };
  src.onended = () => {
    if (player?.src !== src) return;
    stopPlayback();
    onEnd?.();
  };
  if (track) {
    const tick = () => {
      if (!player) return;
      timeline.playhead = Math.max(0, ctx.currentTime - start);
      timeline.drawOverlays();
      player.raf = requestAnimationFrame(tick);
    };
    tick();
  }
}
function download(data, name) {
  if (!data) return;
  const url = URL.createObjectURL(encodeWav(data, SR));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

$('playTx').onclick = () => play(state.run?.tx);
$('playRx').onclick = () => play(state.run?.rx);
$('stop').onclick = stopPlayback;
$('dlTx').onclick = () => download(state.run?.txRaw ?? state.run?.tx, `sheteh-tx-${state.profile.id}.wav`);
$('dlRx').onclick = () => download(state.run?.rx, `sheteh-rx-${state.profile.id}.wav`);
$('resend').onclick = resendMissing;
$('transmit').onclick = transmitNew;
$('sendTransmit').onclick = transmitNew;
$('sendResend').onclick = resendMissing;
$('sendPlayTx').onclick = () => play(state.simRun?.tx);
$('sendPlayRx').onclick = () => play(state.simRun?.rx);

// ---------------------------------------------------------------------------
// Real audio: microphone and WAV files
// ---------------------------------------------------------------------------
async function decodeReal(x, source, profile = state.profile) {
  const demod = demodulate(x, profile);
  const asm = new Assembler();
  asm.add(demod.frames);
  let decoded = null;
  if (asm.complete) {
    try { decoded = await decodeMessage(asm.bytes()); } catch { /* shown as incomplete */ }
  }
  state.run = { mode: 'live', profile, tx: null, rx: x, demod, asm, decoded, sim: null, layout: null, truth: null };
  state.selected = demod.frames.find((f) => !f.ok) ?? demod.frames[0] ?? null;
  $('liveInfo').textContent = `${source}: ${(x.length / SR).toFixed(1)} שנ׳, ${demod.peaks.length} התחלות מסגרת, ${demod.frames.filter((f) => f.ok).length} מסגרות תקינות`;
  renderAll();
}

let field = null; // field mode (the simple app), set up below
const monitor = new LiveMonitor({
  strip: $('liveStrip'), scope: $('liveScope'), bars: $('liveBars'), waterfall: $('liveWater'), readout: $('liveReadout'),
  onState: () => {
    $('liveListen').textContent = monitor.running ? '■ הפסק האזנה' : '🎙 התחל האזנה';
    $('liveRec').disabled = !monitor.running;
    $('liveFreeze').disabled = !monitor.running;
    $('liveRec').textContent = monitor.recording ? '■ עצור ופענח' : '● הקלט ופענח';
    $('liveFreeze').textContent = monitor.frozen ? '▶ המשך' : '❚❚ הקפא';
    field?.onMonitorState();
  },
});
const setGuides = () => monitor.setGuides([state.params.lowCut, state.params.highCut], state.profile.tones);
setGuides();

// ---------------------------------------------------------------------------
// Automatic receiver: decodes everything the microphone hears
// ---------------------------------------------------------------------------
const received = [];
// The receiver runs in a Web Worker: decoding is slow on a phone and must not
// block the page (a blocked page used to lose microphone audio = lost frames).
const receiver = (() => {
  const w = new Worker(new URL('../modem/rx-worker.js', import.meta.url), { type: 'module' });
  let last = { hearing: false, receiving: false, profile: null, received: 0, missing: [], plan: null, idleSec: 0 };
  const pending = new Map();
  let reqId = 0;
  w.onmessage = (e) => {
    const m = e.data;
    if (m.type === 'status') {
      last = { ...m.st, profile: m.st.profile ? PROFILES[m.st.profile] : null };
      renderRx(last);
    } else if (m.type === 'message') {
      onRxMessage({ ...m.m, profile: PROFILES[m.m.profile] });
    } else if (m.type === 'recent') {
      pending.get(m.id)?.(m.x);
      pending.delete(m.id);
    }
  };
  return {
    push: (d, rate) => w.postMessage({ type: 'push', d, rate }),
    reset: () => w.postMessage({ type: 'reset' }),
    status: () => last,
    recent: (sec) => new Promise((res) => {
      const id = ++reqId;
      pending.set(id, res);
      w.postMessage({ type: 'recent', id, sec });
    }),
  };
})();
monitor.onSamples = (d, rate) => receiver.push(d, rate);

function renderRx(st = receiver.status()) {
  field?.onRxStatus(st);
  const el = $('rxState');
  const ask = $('rxAsk');
  ask.hidden = true;
  let kind = 'idle';
  let text;
  if (!monitor.running) text = 'לחצו "התחל האזנה" כדי לקלוט הודעות';
  else if (st.receiving) {
    const stalled = st.idleSec > 2.5 && !st.hearing;
    kind = stalled ? 'part' : 'busy';
    text = `📥 קולט הודעה <span class="code">${msgCode(st.msgId)}</span> (${st.profile.name}): ${st.received} מתוך ${st.count} מסגרות נדרשות`;
    if (stalled) {
      text = `⚠ השידור נגמר, וחסרות עוד ${st.need} מסגרות להודעה <span class="code">${msgCode(st.msgId)}</span>`;
      ask.hidden = false;
      ask.innerHTML = `בקשו מהשולח בקשר: <b>"קוד ${msgCode(st.msgId)}, תשלח עוד ${st.ask}"</b> <span class="mini">(חסרות ${st.need}, ועוד רזרבה למקרה שגם מהן ילכו לאיבוד)</span>`;
    }
  } else if (st.hearing) {
    kind = 'busy';
    text = '👂 שומע משהו שנראה כמו שידור… מחפש מסגרות';
  } else {
    text = '🎙 מאזין. ממתין לשידור…';
  }
  el.className = 'status ' + kind;
  el.innerHTML = text;
  showRec($('rxLink'), monitor.running ? st.link?.rec : null, { current: st.link?.rec && (st.profile?.base ?? received[0]?.profile.base), receiver: true });
  $('rxProgress').innerHTML = st.receiving ? [
    metric('מסגרות', `${st.received}/${st.count}`, st.need ? 'warn' : 'good'),
    metric('לבקש עוד', st.need ? st.ask : '–'),
    metric('פרופיל שזוהה', st.profile.name),
  ].join('') : '';
}

async function onRxMessage(m) {
  received.unshift(m);
  if (received.length > 20) received.length = 20; // each one keeps its audio
  renderRxList();
  field?.onRxMessage(m);
  // Show the received audio in the Channel lab too. Not in field mode: it decodes the whole
  // recording again on the main thread, which a phone feels.
  if (uiMode === 'dev') await decodeReal(m.audio, `הודעה ${msgCode(m.msgId)}`, m.profile);
}

function renderRxList() {
  $('rxListCard').hidden = !received.length;
  $('rxList').innerHTML = received.map((m, i) => `
    <div class="rx-msg ${i === 0 ? 'new' : ''}">
      <div class="rx-head">
        <b>${m.content ? '✔ התקבלה' : '✖ פענוח נכשל'}</b>
        <span>קוד <span class="code">${msgCode(m.msgId)}</span></span>
        <span>${m.at.toLocaleTimeString('he-IL')}</span>
        <span>${m.profile.name}</span>
        <span>${m.frames} מסגרות נתונים${m.rebuilt ? `, ${m.rebuilt} שוחזרו מרזרביות` : ''}</span>
        <span>${m.airSec.toFixed(1)} שנ׳</span>
        ${m.link?.snr != null ? `<span title="יחס אות לרעש של צליל הפתיחה (ברוחב 3 kHz)">אות <bdi dir="ltr">${Math.round(m.link.snr)} dB</bdi></span>` : ''}
        ${m.link?.rec && m.link.rec.id !== m.profile.base ? `<span>הבא: <b style="color:var(--ok)">${PROFILES[m.link.rec.id].name}</b></span>` : ''}
        <a class="more" href="#channel" data-rx="${i}">פתח במעבדת התווך ←</a>
      </div>
      ${m.content ? renderContent(m.content) : `<div class="missing">${m.error}</div>`}
    </div>`).join('');
}
$('rxList').addEventListener('click', async (e) => {
  const a = e.target.closest('a[data-rx]');
  if (!a) return;
  const m = received[+a.dataset.rx];
  await decodeReal(m.audio, `הודעה ${msgCode(m.msgId)}`, m.profile);
});
$('rxClear').onclick = () => {
  received.length = 0;
  renderRxList();
};
setInterval(() => monitor.running && renderRx(), 500);

field = initField({
  play, stopPlayback, ac, monitor, receiver, showRec, msgCode, micErrorHtml,
  settings: () => ({ repair: state.repair, warmupMs: state.warmupMs }),
});

/** Plain-language explanation of why the microphone could not start. */
function micErrorHtml(e) {
  const name = e?.name || '';
  const page = uiMode === 'dev' ? '#live' : '#rx';
  const open = `<br><span class="mini">פתחו את האתר בדפדפן Chrome רגיל בכתובת <span class="code">http://localhost:${location.port || 80}/${page}</span> ואשרו מיקרופון.</span>`;
  if (!window.isSecureContext || !navigator.mediaDevices) {
    return `✖ הדפדפן לא מאפשר מיקרופון בכתובת הזאת (${location.host}). מיקרופון עובד רק ב-localhost או ב-https.` + open
      + '<br><span class="mini">מחשב שמתחבר מרחוק יכול רק <b>לשדר</b>. את הקליטה עושים במחשב שמריץ את השרת.</span>';
  }
  const installed = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  if (installed && (name === 'NotAllowedError' || name === 'SecurityError')) {
    return '✖ הגישה למיקרופון נחסמה.'
      + '<br><span class="mini">באייפון: הגדרות ← Safari ← מיקרופון ← "שאל" או "אפשר", ואז סגרו את האפליקציה ופתחו שוב.'
      + ' באנדרואיד: לחיצה ארוכה על סמל האפליקציה ← פרטי אפליקציה ← הרשאות ← מיקרופון.</span>';
  }
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return '✖ הגישה למיקרופון נחסמה. אם זה בתוך חלון הדפדפן של Claude: הוא חוסם מיקרופון, צריך דפדפן רגיל.'
      + open + '<br><span class="mini">אם חסמתם בעבר: לחצו על סמל המנעול ליד הכתובת ← מיקרופון ← אפשר, ורעננו את הדף.</span>';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return '✖ לא נמצא מיקרופון. בדקו שהוא מחובר ומופעל בהגדרות המערכת.';
  if (name === 'NotReadableError') return '✖ המיקרופון תפוס על ידי תוכנה אחרת (זום, Teams…) או חסום ברמת מערכת ההפעלה. סגרו אותה ונסו שוב.';
  return '✖ אין גישה למיקרופון: ' + (e?.message || name);
}

$('liveListen').onclick = async () => {
  if (monitor.running) {
    monitor.stop();
    $('liveInfo').textContent = '';
    renderRx();
    return;
  }
  receiver.reset();
  try {
    await monitor.start(ac());
    $('liveInfo').textContent = `מאזין ב-${monitor.rate} Hz. ביטול הד, הסרת רעשים והגבר אוטומטי כבויים.`;
  } catch (e) {
    $('liveInfo').textContent = '';
    const el = $('rxState');
    el.className = 'status bad';
    el.innerHTML = micErrorHtml(e);
  }
};
$('liveFreeze').onclick = () => {
  monitor.frozen = !monitor.frozen;
  monitor.onState();
};
$('liveRec').onclick = async () => {
  if (!monitor.recording) {
    monitor.startRecording();
    $('liveInfo').textContent = `מקליט בפרופיל ${state.profile.name}… לחצו "עצור ופענח" כשהשידור נגמר.`;
    return;
  }
  const { data, rate } = monitor.stopRecording();
  $('liveInfo').textContent = 'מפענח…';
  await decodeReal(toRate(data, rate, SR), 'מיקרופון');
};
$('livePlay').onclick = async () => {
  if (!state.frames) await transmitNew();
  if (!state.frames) return;
  const { samples } = modulate(state.profile, state.frames, { warmupMs: state.warmupMs });
  play(samples, { track: false });
  $('liveInfo').textContent = `משמיע ${state.frames.length} מסגרות, ${(samples.length / SR).toFixed(1)} שנ׳ (${state.profile.name})`;
};
$('wavIn').onchange = async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const buf = await ac().decodeAudioData(await f.arrayBuffer());
  await decodeReal(toRate(buf.getChannelData(0), buf.sampleRate, SR), f.name);
  e.target.value = '';
};

// ---------------------------------------------------------------------------
// Sweep
// ---------------------------------------------------------------------------
const sweepItems = ALL_ITEMS.filter((it) => it.sweep);
$('sweepParam').innerHTML = sweepItems.map((it) => `<option value="${it.key}">${it.label}</option>`).join('');
let sweepRun = null;
let sweepData = null;

function sweepValues(it) {
  if (it.key === 'rangeKm') {
    const max = state.params.amplifier ? 30 : 16;
    return state.params.amplifier ? [2, 5, 8, 11, 14, 17, 20, 23, 26, 30] : [1, 2, 4, 6, 7, 8, 9, 10, 11, 12, 14, 16].filter((x) => x <= max);
  }
  const n = 9;
  return Array.from({ length: n }, (_, i) => {
    const v = it.min + ((it.max - it.min) * i) / (n - 1);
    return Math.round(v / it.step) * it.step;
  }).map((v) => +v.toFixed(2));
}

async function runSweep() {
  if (sweepRun) {
    sweepRun.cancel = true;
    return;
  }
  await encodeContent();
  if (!state.enc) return;
  const it = sweepItems.find((x) => x.key === $('sweepParam').value);
  const xs = sweepValues(it);
  const trials = Math.max(1, Math.min(20, parseInt($('sweepTrials').value, 10) || 3));
  // Same amount of data for every profile (192 B), whatever its frame size.
  const sample = state.enc.bytes.slice(0, 192);
  const me = { cancel: false };
  sweepRun = me;
  $('sweepRun').textContent = 'ביטול';
  sweepData = {
    xs, xLabel: `${it.label} (${it.unit})`,
    series: PROFILE_LIST.map((p) => ({ id: p.id, color: PROFILE_COLORS[p.id], ys: xs.map(() => null) })),
    marks: it.key === 'rangeKm' ? [{ x: state.params.amplifier ? 20 : 8, label: 'טווח רשמי' }] : [{ x: state.params[it.key], label: 'עכשיו' }],
  };
  const totalSteps = PROFILE_LIST.length * xs.length * trials;
  let step = 0;
  for (const [pi, p] of PROFILE_LIST.entries()) {
    const frames = toFrames(sample, 0x4242, p, state.repair);
    const { samples } = modulate(p, frames, { warmupMs: state.warmupMs });
    for (const [xi, x] of xs.entries()) {
      let ok = 0;
      for (let t = 0; t < trials; t++) {
        if (me.cancel) break;
        const sim = simulate(samples, { ...state.params, [it.key]: x, seed: state.params.seed + t * 101 + xi * 13 });
        const d = demodulate(sim.rx, p);
        // Success = the whole message arrived in one transmission (no resend).
        const asm = new Assembler();
        asm.add(d.frames.filter((f) => f.msgId === 0x4242));
        ok += asm.complete ? 1 : 0;
        step++;
        $('sweepProg').textContent = `${Math.round((step / totalSteps) * 100)}%`;
        await new Promise((r) => setTimeout(r, 0));
      }
      if (me.cancel) break;
      sweepData.series[pi].ys[xi] = ok / trials;
      drawSweep($('sweep'), sweepData);
    }
    if (me.cancel) break;
  }
  $('sweepProg').textContent = me.cancel ? 'בוטל' : 'הסתיים';
  $('sweepRun').textContent = 'הרץ השוואה';
  sweepRun = null;
  drawSweep($('sweep'), sweepData);
  renderSweepLegend();
}
function renderSweepLegend() {
  $('sweepProg').innerHTML += ' · ' + PROFILE_LIST.map((p) => `<span style="color:${PROFILE_COLORS[p.id]}">● ${p.name}</span>`).join(' ');
}
$('sweepRun').onclick = runSweep;

// ---------------------------------------------------------------------------
// Sidebar wiring
// ---------------------------------------------------------------------------
let autoTimer = 0;
function scheduleAuto() {
  if (!$('auto').checked || state.mode === 'real') return;
  clearTimeout(autoTimer);
  autoTimer = setTimeout(() => (state.busy ? scheduleAuto() : transmitNew()), 350);
}

const editor = buildEditor($('editor'), async () => {
  await encodeContent();
  scheduleAuto();
});

function derivedText(p) {
  const cnr = rangeToCnr(p);
  const snr = audioSnr(cnr);
  const cls = cnr < FM_THRESHOLD_DB ? 'var(--bad)' : cnr < FM_THRESHOLD_DB + 6 ? 'var(--warn)' : 'var(--ok)';
  const note = cnr < SQUELCH_DB ? 'ההשתקה סגורה: שום דבר לא עובר' : cnr < FM_THRESHOLD_DB ? 'מתחת לסף FM: קליקים' : cnr < FM_THRESHOLD_DB + 6 ? 'קרוב לקצה' : 'קישור יציב';
  return `CNR <b style="color:${cls}">${cnr.toFixed(1)} dB</b> ← SNR בשמע ${snr.toFixed(1)} dB<br><span style="color:${cls}">${note}</span>`;
}

const controls = buildControls($('controls'), state.params, (k, v) => {
  state.params[k] = v;
  state.preset = null;
  renderPresets();
  controls.updateDerived(state.params);
  renderPipeline();
  syncSendChannel();
  scheduleAuto();
}, derivedText);

function renderPresets() {
  const html = PRESETS.map((p) => `<button data-id="${p.id}" class="${p.id === state.preset ? 'active' : ''}">${p.name}</button>`).join('');
  $('presets').innerHTML = html;
  $('sendPresets').innerHTML = html;
}
/** Signal quality at this distance, in plain words (the Channel lab shows the numbers). */
function plainSignal(p) {
  const cnr = rangeToCnr(p);
  const [cls, word, note] = cnr < SQUELCH_DB ? ['bad', 'אין אות', 'ההשתקה של המכשיר מוחקת הכול. שום דבר לא עובר.']
    : cnr < FM_THRESHOLD_DB ? ['bad', 'חלש מאוד', 'רעש חזק וקליקים. צפו למסגרות שאובדות.']
    : cnr < FM_THRESHOLD_DB + 6 ? ['warn', 'חלש', 'קרוב לקצה הטווח. דעיכות יעלו במסגרות; מסגרות רזרביות עוזרות.']
    : cnr < 25 ? ['good', 'טוב', 'אמור לעבוד באמינות.'] : ['good', 'חזק', 'אמור לעבוד באמינות.'];
  return `אות צפוי: <b style="color:var(--${cls === 'good' ? 'ok' : cls})">${word}</b> <span class="mini">(${cnr.toFixed(0)} dB)</span><br><span class="mini">${note}</span>`;
}
function syncSendChannel() {
  $('sendRange').value = state.params.rangeKm;
  $('sendRangeOut').textContent = `${state.params.rangeKm} ק"מ${state.params.amplifier ? ' (מגבר 15 וואט)' : ''}`;
  $('sendDerived').innerHTML = plainSignal(state.params);
  setGuides();
}
$('sendRange').oninput = () => {
  state.params.rangeKm = parseFloat($('sendRange').value);
  state.preset = null;
  controls.set(state.params);
  renderPresets();
  renderPipeline();
  syncSendChannel();
  scheduleAuto();
};
$('sendPresets').onclick = (e) => $('presets').onclick(e);
$('presets').onclick = (e) => {
  const id = e.target.dataset?.id;
  const pr = PRESETS.find((p) => p.id === id);
  if (!pr) return;
  state.params = { ...pr.params, seed: state.params.seed };
  state.preset = id;
  controls.set(state.params);
  renderPresets();
  renderPipeline();
  syncSendChannel();
  scheduleAuto();
};

$('seed').value = state.params.seed;
$('seed').oninput = () => {
  state.params.seed = parseInt($('seed').value, 10) || 1;
  scheduleAuto();
};
$('reseed').onclick = () => {
  state.params.seed = 1 + Math.floor(Math.random() * 99999);
  $('seed').value = state.params.seed;
  scheduleAuto();
};

function renderProfiles() {
  $('profiles').innerHTML = PROFILE_LIST.map((p) => `
    <div class="profile ${p.id === state.profile.id ? 'active' : ''}" data-id="${p.id}"
      title="${p.kind === 'ofdm' ? `OFDM · ${p.nc} נושאים (${p.ndc} נתונים, ${p.pilots.length} פיילוטים) · ${p.bps === 4 ? '16-QAM' : p.bps === 2 ? 'QPSK' : 'BPSK'} · מרווח שמירה ${Math.round((p.cp / SR) * 1000)} ms` : `${p.M}-FSK × ${p.hop} קבוצות · ${p.baud} צלילים בשנייה`} · תדרים ${Math.round(p.tones[0])}–${Math.round(p.tones[p.tones.length - 1])} Hz · ${p.frameSec.toFixed(2)} שנ׳ למסגרת">
      <input type="radio" name="prof" ${p.id === state.profile.id ? 'checked' : ''}>
      <div><div class="nm">${p.name} <span class="he">${p.he}</span></div>
        <div class="hint">${p.note}</div></div>
      <div class="bps"><b>${Math.round(p.netBps)}</b>bit/s נטו</div>
    </div>`).join('');
}
$('profiles').onclick = (e) => {
  const el = e.target.closest('.profile');
  if (!el) return;
  useProfile(el.dataset.id);
};
function useProfile(id) {
  state.profile = PROFILES[id];
  setGuides();
  renderProfiles();
  renderEncStats();
  scheduleAuto();
}

$('warmup').value = state.warmupMs;
$('warmupOut').textContent = state.warmupMs + ' ms';
$('warmup').oninput = () => {
  state.warmupMs = parseInt($('warmup').value, 10);
  $('warmupOut').textContent = state.warmupMs + ' ms';
  renderEncStats();
  renderPipeline();
  scheduleAuto();
};

const repairText = () => (state.repair ? `${Math.round(state.repair * 100)}% ממסגרות הנתונים` : 'כבוי');
$('repair').value = state.repair;
$('repairOut').textContent = repairText();
$('repair').oninput = () => {
  state.repair = parseFloat($('repair').value);
  $('repairOut').textContent = repairText();
  renderEncStats();
  scheduleAuto();
};

// keyboard: space = transmit
document.addEventListener('keydown', (e) => {
  if (uiMode === 'dev' && e.code === 'Space' && !['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(document.activeElement.tagName)) {
    e.preventDefault();
    transmitNew();
  }
});

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------
// Field mode (default) is the simple app; development mode is the lab. The choice is kept
// on the device; ?dev opens development mode once without changing it.
const MODE_KEY = 'sheteh.mode';
let uiMode = new URLSearchParams(location.search).has('dev') || localStorage.getItem(MODE_KEY) === 'dev' ? 'dev' : 'field';
const PAGES = { field: ['tx', 'rx', 'guide'], dev: ['send', 'channel', 'compare', 'live', 'guide'] };
function setUiMode(mode, { persist = false } = {}) {
  uiMode = mode;
  if (persist) {
    try { localStorage.setItem(MODE_KEY, mode); } catch { /* not kept */ }
  }
  document.body.classList.toggle('field', mode === 'field');
  $('devToggle').checked = mode === 'dev';
  monitor.visual = mode === 'dev';
  // The lab starts with one simulated send so its pages are not empty (never in real mode:
  // that would play through the speaker). Field mode skips it: a phone starts faster.
  if (mode === 'dev' && !state.frames && state.mode !== 'real') transmitNew();
}
$('devToggle').onchange = () => {
  setUiMode($('devToggle').checked ? 'dev' : 'field', { persist: true });
  const home = '#' + PAGES[uiMode][0];
  if (location.hash === home) showPage();
  else location.hash = home;
  scrollTo(0, 0);
};
function redrawVisible() {
  timeline.draw();
  renderInspector();
  renderSpectrum();
  drawSendStrip();
  drawSweep($('sweep'), sweepData ?? {});
}
document.querySelector('.guide').addEventListener('click', (e) => {
  const a = e.target.closest('a[href^="#g-"]');
  if (!a) return;
  e.preventDefault();
  document.querySelector(a.getAttribute('href')).scrollIntoView({ block: 'start' });
});
function showPage() {
  const list = PAGES[uiMode];
  const id = list.includes(location.hash.slice(1)) ? location.hash.slice(1) : list[0];
  document.querySelectorAll('.page').forEach((p) => (p.hidden = p.dataset.page !== id));
  document.querySelectorAll('#nav a, #fnav a').forEach((a) => a.classList.toggle('active', a.dataset.page === id));
  // Canvases on hidden pages have no size; draw them once they are visible.
  if (uiMode === 'dev') requestAnimationFrame(redrawVisible);
}
window.addEventListener('hashchange', showPage);
window.addEventListener('resize', () => uiMode === 'dev' && redrawVisible());

renderProfiles();
renderPresets();
syncSendChannel();
setUiMode(uiMode);
showPage();
renderPipeline();
drawSweep($('sweep'), {});
drawInspector($('inspector'), null, state.profile, null);
